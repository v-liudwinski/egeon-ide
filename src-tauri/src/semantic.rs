//! Semantic layer over a workspace: chunked full-text index (BM25) + optional embedding vectors
//! (Ollama cloud, else local Ollama) merged with reciprocal rank fusion, symbol outlines, and
//! per-project memory notes.

use crate::{doc_text, err, ok, SKIP_DIRS};
use serde_json::{Value, json};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime};

const MAX_FILES: usize = 5000;
const MAX_TEXT_FILE: u64 = 512 * 1024;
const MAX_DOC_FILE: u64 = 20 * 1024 * 1024;
// ponytail: cap on embedded chunks per workspace bounds API usage; raise if big repos need full coverage
const MAX_VECTORS: usize = 4000;
const EXTRA_SKIP: [&str; 8] = ["build", "out", "bin", "obj", "coverage", ".next", ".idea", ".vs"];
const BINARY_EXT: [&str; 22] = [
    "png", "jpg", "jpeg", "gif", "webp", "ico", "bmp", "svg", "exe", "dll", "so", "dylib", "zip", "gz", "7z", "rar", "mp3", "mp4",
    "woff", "woff2", "ttf", "lock",
];
const STOP: [&str; 24] = [
    "the", "and", "for", "with", "this", "that", "from", "are", "was", "you", "not", "but", "have", "has", "its", "into", "can",
    "will", "all", "any", "how", "what", "where", "does",
];

pub struct Chunk {
    pub path: String,
    pub start: usize,
    pub end: usize,
    pub text: String,
    tf: HashMap<String, u32>,
    len: u32,
    hash: u64,
}

pub struct Symbol {
    pub kind: &'static str,
    pub name: String,
    pub line: usize,
}

struct FileEntry {
    mtime: SystemTime,
    chunks: Vec<Chunk>,
    symbols: Vec<Symbol>,
}

#[derive(Clone)]
pub struct Embedder {
    base: String,
    key: Option<String>,
    model: String,
    label: String,
}

#[derive(Default)]
pub struct Index {
    files: HashMap<String, FileEntry>,
    df: HashMap<String, u32>,
    total_len: u64,
    n_chunks: usize,
    vectors: HashMap<u64, Vec<f32>>,
    embedder: Option<Embedder>,
    note: String,
    embedding: bool,
    scanned: Option<Instant>,
}

pub static INDEXES: LazyLock<Mutex<HashMap<String, Index>>> = LazyLock::new(Default::default);

/// Stable 64-bit FNV-1a, used for chunk ids that persist across runs.
pub fn fnv(s: &str) -> u64 {
    s.bytes().fold(0xcbf29ce484222325, |h, b| (h ^ b as u64).wrapping_mul(0x100000001b3))
}

// ---------- tokenizing & chunking ----------

/// Lowercased words, camelCase parts split out, crude plural stripping. Unicode-aware.
pub fn tokens(s: &str) -> Vec<String> {
    // light stemming: one common English suffix off, keeping at least 4 chars ("transcribed" ~ "transcribe")
    let norm = |w: String| -> String {
        for suf in ["ings", "ing", "ed", "es", "s", "e"] {
            if let Some(stem) = w.strip_suffix(suf)
                && stem.chars().count() >= 4
                && !(suf == "s" && stem.ends_with('s'))
            {
                return stem.to_string();
            }
        }
        w
    };
    let mut out = Vec::new();
    for word in s.split(|c: char| !c.is_alphanumeric()) {
        if word.chars().count() < 2 {
            continue;
        }
        let lower = word.to_lowercase();
        if STOP.contains(&lower.as_str()) {
            continue;
        }
        let mut parts = vec![String::new()];
        let mut prev_lower = false;
        for c in word.chars() {
            if c.is_uppercase() && prev_lower {
                parts.push(String::new());
            }
            prev_lower = c.is_lowercase() || c.is_numeric();
            parts.last_mut().unwrap().extend(c.to_lowercase());
        }
        if parts.len() > 1 {
            out.extend(parts.into_iter().filter(|p| p.chars().count() >= 2).map(norm));
        }
        out.push(norm(lower));
    }
    out
}

fn make_chunk(path: &str, start: usize, end: usize, text: String) -> Chunk {
    let mut tf = HashMap::new();
    let toks = tokens(&format!("{path} {text}"));
    for t in &toks {
        *tf.entry(t.clone()).or_insert(0) += 1;
    }
    Chunk { path: path.into(), start, end, hash: fnv(&format!("{path}\n{text}")), len: toks.len() as u32, tf, text }
}

/// ~60-line / ~2000-char windows with a 5-line overlap.
pub fn chunk_text(path: &str, text: &str) -> Vec<Chunk> {
    let lines: Vec<&str> = text.lines().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let (mut j, mut chars) = (i, 0);
        while j < lines.len() && j - i < 60 && chars < 2000 {
            chars += lines[j].len() + 1;
            j += 1;
        }
        let mut body = lines[i..j].join("\n");
        if body.len() > 4000 {
            body.truncate(body.floor_char_boundary(4000));
        }
        if !body.trim().is_empty() {
            out.push(make_chunk(path, i + 1, j, body));
        }
        if j >= lines.len() {
            break;
        }
        i = if j - i > 10 { j - 5 } else { j };
    }
    out
}

/// Definitions by line prefix: good enough for an outline across common languages and markdown.
pub fn symbols(ext: &str, text: &str) -> Vec<Symbol> {
    const MODS: [&str; 10] = ["export ", "default ", "pub ", "pub(crate) ", "async ", "public ", "private ", "protected ", "static ", "abstract "];
    const KINDS: [(&str, &str); 13] = [
        ("fn ", "fn"), ("function ", "fn"), ("def ", "fn"), ("func ", "fn"), ("class ", "class"), ("struct ", "struct"),
        ("enum ", "enum"), ("trait ", "trait"), ("interface ", "interface"), ("impl ", "impl"), ("type ", "type"), ("mod ", "mod"),
        ("const ", "const"),
    ];
    let mut out = Vec::new();
    for (i, raw) in text.lines().enumerate() {
        if matches!(ext, "md" | "markdown" | "pdf" | "docx") {
            let t = raw.trim_start();
            if let Some(h) = t.strip_prefix('#') {
                let name = h.trim_start_matches('#').trim();
                if !name.is_empty() {
                    out.push(Symbol { kind: "heading", name: name.into(), line: i + 1 });
                }
            }
            continue;
        }
        if raw.starts_with(char::is_whitespace) && !matches!(ext, "py" | "java" | "cs" | "kt") {
            continue; // top-level only, except languages where methods live inside classes
        }
        let mut t = raw.trim_start();
        while let Some(m) = MODS.iter().find(|m| t.starts_with(**m)) {
            t = &t[m.len()..];
        }
        for (kw, kind) in KINDS {
            if let Some(rest) = t.strip_prefix(kw) {
                let name: String = rest.trim_start().chars().take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '<').collect();
                let is_fn_const = kind != "const" || rest.contains("=>") || rest.contains("function");
                if !name.is_empty() && is_fn_const {
                    out.push(Symbol { kind, name: name.trim_end_matches('<').into(), line: i + 1 });
                }
                break;
            }
        }
    }
    out
}

// ---------- indexing ----------

fn walk(dir: &Path, root: &Path, out: &mut Vec<(String, PathBuf, std::fs::Metadata)>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        if out.len() >= MAX_FILES {
            return;
        }
        let name = e.file_name().to_string_lossy().into_owned();
        let p = e.path();
        let Ok(meta) = e.metadata() else { continue };
        if meta.is_dir() {
            if !SKIP_DIRS.contains(&name.as_str()) && !EXTRA_SKIP.contains(&name.as_str()) {
                walk(&p, root, out);
            }
        } else if meta.is_file() {
            let rel = p.strip_prefix(root).unwrap_or(&p).to_string_lossy().replace('\\', "/");
            out.push((rel, p, meta));
        }
    }
}

fn build_entry(rel: &str, abs: &Path, meta: &std::fs::Metadata) -> Option<FileEntry> {
    let ext = rel.rsplit('.').next().unwrap_or("").to_lowercase();
    if BINARY_EXT.contains(&ext.as_str()) || rel.ends_with("package-lock.json") {
        return None;
    }
    let text = if ext == "pdf" || ext == "docx" {
        if meta.len() > MAX_DOC_FILE {
            return None;
        }
        let bytes = std::fs::read(abs).ok()?;
        // pdf parsing can panic on malformed files: skip those instead of losing the whole index
        std::panic::catch_unwind(|| doc_text(&bytes, &ext)).ok()?.ok()?
    } else {
        if meta.len() > MAX_TEXT_FILE {
            return None;
        }
        std::fs::read_to_string(abs).ok()? // non-UTF-8 means binary: skipped
    };
    Some(FileEntry { mtime: meta.modified().ok()?, symbols: symbols(&ext, &text), chunks: chunk_text(rel, &text) })
}

/// Re-read new/changed files, drop deleted ones. Throttled to once per 3 s unless forced.
pub fn refresh(root: &str, force: bool) {
    let known: HashMap<String, SystemTime> = {
        let idx = INDEXES.lock().unwrap();
        match idx.get(root) {
            Some(i) if !force && i.scanned.is_some_and(|t| t.elapsed() < Duration::from_secs(3)) => return,
            Some(i) => i.files.iter().map(|(p, f)| (p.clone(), f.mtime)).collect(),
            None => HashMap::new(),
        }
    };
    let mut found = Vec::new();
    walk(Path::new(root), Path::new(root), &mut found);
    let seen: HashSet<String> = found.iter().map(|f| f.0.clone()).collect();
    let changed: Vec<(String, Option<FileEntry>)> = found
        .iter()
        .filter(|(rel, _, meta)| known.get(rel) != meta.modified().ok().as_ref())
        .map(|(rel, abs, meta)| (rel.clone(), build_entry(rel, abs, meta)))
        .collect();

    let mut all = INDEXES.lock().unwrap();
    let idx = all.entry(root.to_string()).or_default();
    idx.files.retain(|p, _| seen.contains(p));
    for (rel, entry) in changed {
        match entry {
            Some(e) => idx.files.insert(rel, e),
            None => idx.files.remove(&rel),
        };
    }
    idx.df.clear();
    idx.total_len = 0;
    idx.n_chunks = 0;
    for c in idx.files.values().flat_map(|f| &f.chunks) {
        for t in c.tf.keys() {
            *idx.df.entry(t.clone()).or_insert(0) += 1;
        }
        idx.total_len += c.len as u64;
        idx.n_chunks += 1;
    }
    idx.scanned = Some(Instant::now());
}

// ---------- embeddings ----------

async fn embed(e: &Embedder, inputs: &[String]) -> Result<Vec<Vec<f32>>, String> {
    let mut req = reqwest::Client::new()
        .post(format!("{}/embed", e.base))
        .timeout(Duration::from_secs(90))
        .json(&json!({ "model": e.model, "input": inputs, "truncate": true }));
    if let Some(k) = &e.key {
        req = req.bearer_auth(k);
    }
    let v: Value = ok(req.send().await.map_err(err)?).await?.json().await.map_err(err)?;
    let vecs: Vec<Vec<f32>> = v["embeddings"]
        .as_array()
        .ok_or("no embeddings in response")?
        .iter()
        .map(|row| {
            let mut x: Vec<f32> = row.as_array().into_iter().flatten().filter_map(|n| n.as_f64()).map(|n| n as f32).collect();
            let norm = x.iter().map(|a| a * a).sum::<f32>().sqrt().max(1e-9);
            x.iter_mut().for_each(|a| *a /= norm);
            x
        })
        .collect();
    if vecs.len() != inputs.len() || vecs.iter().any(|v| v.is_empty()) {
        return Err("embedding response does not match the input".into());
    }
    Ok(vecs)
}

/// Find a working embedding endpoint: Ollama cloud with the API key, else a local Ollama.
pub async fn probe(cloud_key: Option<String>, model: &str) -> Result<Embedder, String> {
    let cloud = Embedder { base: "https://ollama.com/api".into(), key: cloud_key, model: model.into(), label: format!("Ollama cloud · {model}") };
    let local = Embedder { base: "http://127.0.0.1:11434/api".into(), key: None, model: model.into(), label: format!("Local Ollama · {model}") };
    let probe_input = ["probe".to_string()];
    let cloud_err = match cloud.key.is_some() {
        true => match embed(&cloud, &probe_input).await {
            Ok(_) => return Ok(cloud),
            Err(e) => e,
        },
        false => "no API key".into(),
    };
    match embed(&local, &probe_input).await {
        Ok(_) => Ok(local),
        Err(e) => Err(format!(
            "No embedding model reachable, using keyword search. Cloud: {}. Local: {} (install Ollama and run `ollama pull {model}`).",
            cloud_err.chars().take(120).collect::<String>(),
            e.chars().take(120).collect::<String>()
        )),
    }
}

pub fn set_embedder(root: &str, result: Result<Embedder, String>) {
    let mut all = INDEXES.lock().unwrap();
    let idx = all.entry(root.to_string()).or_default();
    match result {
        Ok(e) => {
            idx.note.clear();
            if idx.embedder.as_ref().is_some_and(|old| old.model != e.model) {
                idx.vectors.clear();
            }
            idx.embedder = Some(e);
        }
        Err(n) => {
            idx.embedder = None;
            idx.note = n;
        }
    }
}

pub fn embedder_model(root: &str) -> Option<String> {
    INDEXES.lock().unwrap().get(root)?.embedder.as_ref().map(|e| e.model.clone())
}

fn vectors_file(cache: &Path, root: &str, model: &str) -> PathBuf {
    let model: String = model.chars().map(|c| if c.is_alphanumeric() { c } else { '_' }).collect();
    cache.join(format!("{:016x}-{model}.json", fnv(root)))
}

pub fn load_vectors(cache: &Path, root: &str) {
    let mut all = INDEXES.lock().unwrap();
    let Some(idx) = all.get_mut(root) else { return };
    let Some(e) = &idx.embedder else { return };
    if !idx.vectors.is_empty() {
        return;
    }
    // ponytail: JSON vector cache (~10 MB per 1k chunks of 768 dims); binary format if it gets slow
    if let Ok(bytes) = std::fs::read(vectors_file(cache, root, &e.model))
        && let Ok(map) = serde_json::from_slice::<HashMap<String, Vec<f32>>>(&bytes)
    {
        idx.vectors = map.into_iter().filter_map(|(k, v)| Some((k.parse().ok()?, v))).collect();
    }
}

/// Embed chunks that have no vector yet, 32 at a time, then persist the cache.
pub async fn embed_missing(cache: PathBuf, root: String) {
    {
        let mut all = INDEXES.lock().unwrap();
        let Some(idx) = all.get_mut(&root) else { return };
        if idx.embedding || idx.embedder.is_none() {
            return;
        }
        idx.embedding = true;
    }
    let mut added = 0;
    loop {
        let (emb, batch): (Embedder, Vec<(u64, String)>) = {
            let all = INDEXES.lock().unwrap();
            let idx = &all[&root];
            let room = MAX_VECTORS.saturating_sub(idx.vectors.len());
            let batch = idx
                .files
                .values()
                .flat_map(|f| &f.chunks)
                .filter(|c| !idx.vectors.contains_key(&c.hash))
                .take(room.min(32))
                .map(|c| (c.hash, format!("{}\n{}", c.path, c.text)))
                .collect();
            (idx.embedder.clone().unwrap(), batch)
        };
        if batch.is_empty() {
            break;
        }
        let texts: Vec<String> = batch.iter().map(|b| b.1.clone()).collect();
        match embed(&emb, &texts).await {
            Ok(vecs) => {
                let mut all = INDEXES.lock().unwrap();
                let idx = all.get_mut(&root).unwrap();
                for ((h, _), v) in batch.into_iter().zip(vecs) {
                    idx.vectors.insert(h, v);
                }
                added += texts.len();
            }
            Err(e) => {
                INDEXES.lock().unwrap().get_mut(&root).unwrap().note = format!("Embedding stopped: {}", e.chars().take(160).collect::<String>());
                break;
            }
        }
    }
    let mut all = INDEXES.lock().unwrap();
    let idx = all.get_mut(&root).unwrap();
    idx.embedding = false;
    if added > 0 {
        let live: HashSet<u64> = idx.files.values().flat_map(|f| &f.chunks).map(|c| c.hash).collect();
        idx.vectors.retain(|h, _| live.contains(h));
        let map: HashMap<String, &Vec<f32>> = idx.vectors.iter().map(|(k, v)| (k.to_string(), v)).collect();
        let model = idx.embedder.as_ref().map(|e| e.model.clone()).unwrap_or_default();
        let _ = std::fs::create_dir_all(&cache);
        let _ = std::fs::write(vectors_file(&cache, &root, &model), serde_json::to_vec(&map).unwrap_or_default());
    }
}

pub async fn embed_query(root: &str, q: &str) -> Option<Vec<f32>> {
    let emb = INDEXES.lock().unwrap().get(root)?.embedder.clone()?;
    embed(&emb, &[q.to_string()]).await.ok()?.pop()
}

// ---------- queries ----------

pub struct Hit<'a> {
    pub chunk: &'a Chunk,
    pub score: f32,
}

impl Index {
    fn bm25(&self, q: &[String]) -> Vec<(f32, &Chunk)> {
        let (k1, b) = (1.2f32, 0.75f32);
        let n = self.n_chunks.max(1) as f32;
        let avg = (self.total_len as f32 / n).max(1.0);
        let terms: HashSet<&String> = q.iter().collect();
        let idf: Vec<(&String, f32)> = terms
            .into_iter()
            .map(|t| {
                let df = *self.df.get(t).unwrap_or(&0) as f32;
                (t, (1.0 + (n - df + 0.5) / (df + 0.5)).ln())
            })
            .collect();
        let mut out: Vec<(f32, &Chunk)> = self
            .files
            .values()
            .flat_map(|f| &f.chunks)
            .filter_map(|c| {
                let s: f32 = idf
                    .iter()
                    .filter_map(|(t, w)| {
                        let tf = *c.tf.get(*t)? as f32;
                        Some(w * tf * (k1 + 1.0) / (tf + k1 * (1.0 - b + b * c.len as f32 / avg)))
                    })
                    .sum();
                (s > 0.0).then_some((s, c))
            })
            .collect();
        out.sort_by(|a, b| b.0.total_cmp(&a.0));
        out.truncate(50);
        out
    }

    fn dense(&self, qv: &[f32]) -> Vec<(f32, &Chunk)> {
        let mut out: Vec<(f32, &Chunk)> = self
            .files
            .values()
            .flat_map(|f| &f.chunks)
            .filter_map(|c| {
                let v = self.vectors.get(&c.hash)?;
                (v.len() == qv.len()).then(|| (v.iter().zip(qv).map(|(a, b)| a * b).sum::<f32>(), c))
            })
            .collect();
        out.sort_by(|a, b| b.0.total_cmp(&a.0));
        out.truncate(50);
        out
    }

    /// Reciprocal rank fusion of keyword and vector rankings.
    pub fn search(&self, q: &str, qv: Option<&[f32]>, k: usize) -> Vec<Hit<'_>> {
        let mut fused: HashMap<u64, (f32, &Chunk)> = HashMap::new();
        let lists = [self.bm25(&tokens(q)), qv.map(|v| self.dense(v)).unwrap_or_default()];
        for list in &lists {
            for (rank, (_, c)) in list.iter().enumerate() {
                fused.entry(c.hash ^ fnv(&c.path)).or_insert((0.0, c)).0 += 1.0 / (60.0 + rank as f32);
            }
        }
        let mut hits: Vec<Hit> = fused.into_values().map(|(score, chunk)| Hit { chunk, score }).collect();
        hits.sort_by(|a, b| b.score.total_cmp(&a.score));
        hits.truncate(k);
        hits
    }

    pub fn outline(&self, path: &str) -> String {
        let fmt = |p: &str, f: &FileEntry, limit: usize| {
            let syms: Vec<String> = f.symbols.iter().take(limit).map(|s| format!("  {}:{} {} {}", p, s.line, s.kind, s.name)).collect();
            format!("{p} ({} symbols)\n{}", f.symbols.len(), syms.join("\n"))
        };
        let path = path.trim_start_matches("./").replace('\\', "/");
        if let Some(f) = self.files.get(&path) {
            return fmt(&path, f, 400);
        }
        // directory (or whole project): files under it with their top symbols
        let mut files: Vec<(&String, &FileEntry)> = self.files.iter().filter(|(p, _)| path.is_empty() || p.starts_with(&format!("{path}/"))).collect();
        if files.is_empty() {
            return format!("{path}: not indexed (missing, binary or too large)");
        }
        files.sort_by_key(|(p, _)| *p);
        files.iter().map(|(p, f)| fmt(p, f, 12)).collect::<Vec<_>>().join("\n")
    }

    pub fn status(&self) -> Value {
        json!({
            "files": self.files.len(),
            "chunks": self.n_chunks,
            "symbols": self.files.values().map(|f| f.symbols.len()).sum::<usize>(),
            "vectors": self.vectors.len(),
            "embedder": self.embedder.as_ref().map(|e| e.label.clone()),
            "embedding": self.embedding,
            "note": self.note,
        })
    }
}

pub fn status(root: &str) -> Value {
    INDEXES.lock().unwrap().get(root).map(Index::status).unwrap_or(json!(null))
}

/// Ranked chunks as text for the model: `[n] path:start-end` then up to `lines` lines of the chunk.
pub fn search_text(root: &str, q: &str, qv: Option<&[f32]>, k: usize, lines: usize) -> String {
    let all = INDEXES.lock().unwrap();
    let Some(idx) = all.get(root) else { return "index not built yet".into() };
    let hits = idx.search(q, qv, k);
    if hits.is_empty() {
        return "no matches".into();
    }
    hits.iter()
        .enumerate()
        .map(|(i, h)| {
            let c = h.chunk;
            let body: Vec<&str> = c.text.lines().take(lines).collect();
            let more = if c.text.lines().count() > lines { "\n  …" } else { "" };
            format!("[{}] {}:{}-{}\n{}{more}", i + 1, c.path, c.start, c.end, body.join("\n"))
        })
        .collect::<Vec<_>>()
        .join("\n\n")
}

pub fn outline(root: &str, path: &str) -> String {
    INDEXES.lock().unwrap().get(root).map(|i| i.outline(path)).unwrap_or_else(|| "index not built yet".into())
}

// ---------- memory ----------

pub fn memory_file(dir: &Path, root: &str) -> PathBuf {
    dir.join(format!("{:016x}.md", fnv(root)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_split_code_and_unicode() {
        let t = tokens("parseHTTPRequest user_id Привіт tests");
        for want in ["parsehttprequest", "pars", "user", "id", "привіт", "test"] {
            assert!(t.contains(&want.to_string()), "{want} missing from {t:?}");
        }
    }

    #[test]
    fn chunks_overlap_and_cover() {
        let text: String = (1..=130).map(|i| format!("line {i}\n")).collect();
        let c = chunk_text("a.txt", &text);
        assert_eq!((c[0].start, c[0].end), (1, 60));
        assert_eq!(c[1].start, 56); // 5-line overlap
        assert_eq!(c.last().unwrap().end, 130);
    }

    #[test]
    fn symbols_by_language() {
        let names = |ext: &str, src: &str| symbols(ext, src).into_iter().map(|s| format!("{} {}", s.kind, s.name)).collect::<Vec<_>>();
        assert_eq!(names("rs", "pub fn run() {}\nstruct Foo;\n    fn inner() {}"), ["fn run", "struct Foo"]);
        assert_eq!(names("ts", "export const go = () => 1\nconst X = 3\nexport class App {}"), ["const go", "class App"]);
        assert_eq!(names("py", "class A:\n    def m(self): pass"), ["class A", "fn m"]);
        assert_eq!(names("md", "# Title\ntext\n## Part"), ["heading Title", "heading Part"]);
    }

    #[test]
    fn bm25_ranks_relevant_chunk_first() {
        let mut idx = Index::default();
        for (p, t) in [("auth.rs", "fn login(user) { check password hash }"), ("ui.ts", "render button color"), ("db.rs", "connect database pool")] {
            let chunks = chunk_text(p, t);
            idx.files.insert(p.into(), FileEntry { mtime: SystemTime::UNIX_EPOCH, chunks, symbols: vec![] });
        }
        for c in idx.files.values().flat_map(|f| &f.chunks) {
            c.tf.keys().for_each(|t| *idx.df.entry(t.clone()).or_insert(0) += 1);
            idx.total_len += c.len as u64;
            idx.n_chunks += 1;
        }
        assert_eq!(idx.search("where is the password login", None, 3)[0].chunk.path, "auth.rs");
    }
}
