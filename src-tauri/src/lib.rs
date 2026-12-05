use serde_json::Value;
use std::path::{Component, Path, PathBuf};
use std::process::Stdio;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Manager, ipc::Channel, ipc::InvokeBody};

const API: &str = "https://ollama.com/api";
const MAX_OUT: usize = 30_000;
pub(crate) const SKIP_DIRS: [&str; 6] = [".git", "node_modules", "target", "dist", ".venv", "__pycache__"];
// ponytail: one global stop flag, fine while only one chat streams at a time
static STOP: AtomicBool = AtomicBool::new(false);

mod semantic;

pub(crate) fn err(e: impl ToString) -> String {
    e.to_string()
}

/// Provider -> (env var, file in the app config dir).
fn key_source(provider: &str) -> Result<(&'static str, &'static str), String> {
    match provider {
        "ollama" => Ok(("OLLAMA_API_KEY", "api_key")),
        "groq" => Ok(("GROQ_API_KEY", "groq_key")),
        _ => Err(format!("unknown provider {provider}")),
    }
}

/// Env var wins, else the key saved from Settings. Keys never reach the webview.
fn api_key(app: &AppHandle, provider: &str) -> Result<String, String> {
    let (var, file) = key_source(provider)?;
    let from_env = std::env::var(var).ok();
    let from_file = || std::fs::read_to_string(app.path().app_config_dir().ok()?.join(file)).ok();
    from_env
        .or_else(from_file)
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
        .ok_or_else(|| format!("No {provider} API key: add it in Settings or set {var}"))
}

#[tauri::command]
fn key_status(app: AppHandle) -> Value {
    serde_json::json!({ "ollama": api_key(&app, "ollama").is_ok(), "groq": api_key(&app, "groq").is_ok() })
}

#[tauri::command]
fn set_api_key(app: AppHandle, provider: String, key: String) -> Result<(), String> {
    let dir = app.path().app_config_dir().map_err(err)?;
    std::fs::create_dir_all(&dir).map_err(err)?;
    std::fs::write(dir.join(key_source(&provider)?.1), key.trim()).map_err(err)
}

pub(crate) async fn ok(r: reqwest::Response) -> Result<reqwest::Response, String> {
    if r.status().is_success() {
        return Ok(r);
    }
    Err(format!("{}: {}", r.status(), r.text().await.unwrap_or_default()))
}

#[tauri::command]
async fn list_models(app: AppHandle) -> Result<Value, String> {
    let r = reqwest::Client::new()
        .get(format!("{API}/tags"))
        .bearer_auth(api_key(&app, "ollama")?)
        .send()
        .await
        .map_err(err)?;
    ok(r).await?.json().await.map_err(err)
}

/// POST /api/chat with `body` as-is and forward each NDJSON line to the webview.
/// Always ends with a `{"done":true}` line so the UI knows the stream is over.
#[tauri::command]
async fn chat(app: AppHandle, body: Value, on_chunk: Channel<String>) -> Result<(), String> {
    STOP.store(false, Ordering::SeqCst);
    let r = reqwest::Client::new()
        .post(format!("{API}/chat"))
        .bearer_auth(api_key(&app, "ollama")?)
        .json(&body)
        .send()
        .await
        .map_err(err)?;
    let mut r = ok(r).await?;
    let mut buf = Vec::new();
    while let Some(bytes) = r.chunk().await.map_err(err)? {
        if STOP.load(Ordering::SeqCst) {
            break;
        }
        buf.extend_from_slice(&bytes);
        while let Some(i) = buf.iter().position(|&b| b == b'\n') {
            let line: Vec<u8> = buf.drain(..=i).collect();
            let line = String::from_utf8_lossy(&line).trim().to_string();
            if !line.is_empty() {
                on_chunk.send(line).map_err(err)?;
            }
        }
    }
    on_chunk.send(r#"{"done":true}"#.into()).map_err(err)
}

#[tauri::command]
fn stop() {
    STOP.store(true, Ordering::SeqCst);
}

/// Join `p` onto the workspace `root`, refusing anything outside it.
fn resolve(root: &str, p: &str) -> Result<PathBuf, String> {
    let root = Path::new(root);
    let rel = Path::new(p);
    let rel = if rel.is_absolute() {
        rel.strip_prefix(root).map_err(|_| format!("{p} is outside the workspace"))?
    } else {
        rel
    };
    let mut out = root.to_path_buf();
    for c in rel.components() {
        match c {
            Component::Normal(s) => out.push(s),
            Component::CurDir => {}
            Component::ParentDir if out.pop() && out.starts_with(root) => {}
            _ => return Err(format!("{p} is outside the workspace")),
        }
    }
    Ok(out)
}

fn list_dir(p: &Path) -> Result<String, String> {
    let mut v: Vec<String> = std::fs::read_dir(p)
        .map_err(err)?
        .flatten()
        .map(|e| {
            let n = e.file_name().to_string_lossy().into_owned();
            if e.path().is_dir() { n + "/" } else { n }
        })
        .collect();
    v.sort();
    Ok(v.join("\n"))
}

// ponytail: literal substring + naive walk, swap for the `ignore` + `regex` crates if repos get big
fn search(dir: &Path, root: &Path, q: &str, hits: &mut Vec<String>) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    for e in rd.flatten() {
        if hits.len() >= 200 {
            return;
        }
        let p = e.path();
        if p.is_dir() {
            if !SKIP_DIRS.contains(&e.file_name().to_string_lossy().as_ref()) {
                search(&p, root, q, hits);
            }
        } else if let Ok(text) = std::fs::read_to_string(&p) {
            // non-UTF-8 (binary) files fail to read and are skipped
            let rel = p.strip_prefix(root).unwrap_or(&p).display().to_string();
            for (i, l) in text.lines().enumerate().filter(|(_, l)| l.contains(q)) {
                let l: String = l.trim().chars().take(200).collect();
                hits.push(format!("{rel}:{}: {l}", i + 1));
            }
        }
    }
}

fn edit_file(p: &Path, old: &str, new: &str) -> Result<String, String> {
    let text = std::fs::read_to_string(p).map_err(err)?;
    let (mut old, mut new) = (old.to_string(), new.to_string());
    // models write \n; match CRLF files too
    if !text.contains(&old) && text.contains("\r\n") {
        old = old.replace("\r\n", "\n").replace('\n', "\r\n");
        new = new.replace("\r\n", "\n").replace('\n', "\r\n");
    }
    match text.matches(&old).count() {
        1 => std::fs::write(p, text.replacen(&old, &new, 1)).map_err(err).map(|_| "edited".into()),
        0 => Err("old text not found in file".into()),
        n => Err(format!("old text found {n} times; include more context to make it unique")),
    }
}

async fn run_command(root: &str, cmd: &str) -> Result<String, String> {
    #[cfg(windows)]
    let mut c = {
        let mut c = tokio::process::Command::new("powershell");
        c.args(["-NoProfile", "-NonInteractive", "-Command", cmd]);
        c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
        c
    };
    #[cfg(not(windows))]
    let mut c = {
        let mut c = tokio::process::Command::new("sh");
        c.args(["-c", cmd]);
        c
    };
    c.current_dir(root).stdin(Stdio::null()).kill_on_drop(true);
    let o = tokio::time::timeout(Duration::from_secs(120), c.output())
        .await
        .map_err(|_| "timed out after 120s")?
        .map_err(err)?;
    Ok(format!(
        "exit code: {}\n{}{}",
        o.status.code().unwrap_or(-1),
        String::from_utf8_lossy(&o.stdout),
        String::from_utf8_lossy(&o.stderr)
    ))
}

/// Run one agent tool inside workspace `root`. Approval happens in the UI before this is called.
#[tauri::command]
async fn tool(app: AppHandle, root: String, name: String, args: Value) -> Result<String, String> {
    if root.is_empty() {
        return Err("no workspace folder open".into());
    }
    let s = |k: &str| args[k].as_str().unwrap_or("").to_string();
    let path = || resolve(&root, &s("path"));
    let mut out = match name.as_str() {
        "list_dir" => list_dir(&path()?)?,
        "read_file" => std::fs::read_to_string(path()?).map_err(err)?,
        "search" => {
            let mut hits = Vec::new();
            search(&path()?, Path::new(&root), &s("query"), &mut hits);
            if hits.is_empty() { "no matches".into() } else { hits.join("\n") }
        }
        "write_file" => {
            let p = path()?;
            if let Some(d) = p.parent() {
                std::fs::create_dir_all(d).map_err(err)?;
            }
            std::fs::write(&p, s("content")).map_err(err)?;
            format!("wrote {}", p.display())
        }
        "edit_file" => edit_file(&path()?, &s("old"), &s("new"))?,
        "run_command" => run_command(&root, &s("command")).await?,
        "semantic_search" => semantic_search(&app, &root, &s("query"), 8, 40).await?,
        "outline" => {
            let r = root.clone();
            tauri::async_runtime::spawn_blocking(move || semantic::refresh(&r, false)).await.map_err(err)?;
            semantic::outline(&root, &s("path"))
        }
        "remember" => {
            let old = memory_get(app.clone(), root.clone())?;
            let note = s("note").replace('\n', " ");
            memory_set(app, root.clone(), format!("{old}\n- {}", note.trim()))?;
            "saved to project memory".into()
        }
        _ => return Err(format!("unknown tool {name}")),
    };
    if out.len() > MAX_OUT {
        out.truncate(out.floor_char_boundary(MAX_OUT));
        out.push_str("\n...[truncated]");
    }
    Ok(out)
}

// ---- binary uploads from the webview: raw bytes, file extension in the x-ext header ----

fn raw_upload(request: &tauri::ipc::Request<'_>) -> Result<(Vec<u8>, String), String> {
    let InvokeBody::Raw(bytes) = request.body() else {
        return Err("expected raw bytes".into());
    };
    let ext = request.headers().get("x-ext").and_then(|v| v.to_str().ok()).unwrap_or("").to_lowercase();
    Ok((bytes.clone(), ext))
}

/// Speech-to-text with Groq's hosted whisper-large-v3-turbo (multilingual).
#[tauri::command]
async fn transcribe(app: AppHandle, request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let (audio, ext) = raw_upload(&request)?;
    let form = reqwest::multipart::Form::new()
        .text("model", "whisper-large-v3-turbo")
        .text("response_format", "json")
        .part("file", reqwest::multipart::Part::bytes(audio).file_name(format!("audio.{ext}")));
    let r = reqwest::Client::new()
        .post("https://api.groq.com/openai/v1/audio/transcriptions")
        .bearer_auth(api_key(&app, "groq")?)
        .multipart(form)
        .send()
        .await
        .map_err(err)?;
    let v: Value = ok(r).await?.json().await.map_err(err)?;
    Ok(v["text"].as_str().unwrap_or("").trim().to_string())
}

/// Plain text from a PDF or DOCX attachment.
#[tauri::command]
async fn extract_text(request: tauri::ipc::Request<'_>) -> Result<String, String> {
    let (bytes, ext) = raw_upload(&request)?;
    // spawn_blocking also turns a parser panic on a malformed file into an error
    let text = tauri::async_runtime::spawn_blocking(move || doc_text(&bytes, &ext))
    .await
    .map_err(|_| "could not parse this document".to_string())??;
    let text = text.trim();
    if text.is_empty() {
        return Err("no text found (scanned PDF?)".into());
    }
    Ok(text.to_string())
}

/// PDF or DOCX bytes to text.
pub(crate) fn doc_text(bytes: &[u8], ext: &str) -> Result<String, String> {
    match ext {
        "pdf" => pdf_extract::extract_text_from_mem(bytes).map_err(err),
        "docx" => docx_text(bytes),
        _ => Err(format!("can't read .{ext} files")),
    }
}

fn docx_text(bytes: &[u8]) -> Result<String, String> {
    use std::io::Read;
    let mut zip = zip::ZipArchive::new(std::io::Cursor::new(bytes)).map_err(err)?;
    let mut xml = String::new();
    zip.by_name("word/document.xml").map_err(err)?.read_to_string(&mut xml).map_err(err)?;
    Ok(xml_text(&xml))
}

/// WordprocessingML to text: paragraphs and breaks become newlines, tags dropped, entities decoded.
fn xml_text(xml: &str) -> String {
    let xml = xml.replace("</w:p>", "\n").replace("<w:br/>", "\n").replace("<w:tab/>", "\t");
    let mut out = String::with_capacity(xml.len() / 4);
    let mut in_tag = false;
    for c in xml.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if !in_tag => out.push(c),
            _ => {}
        }
    }
    out.replace("&lt;", "<").replace("&gt;", ">").replace("&quot;", "\"").replace("&apos;", "'").replace("&amp;", "&")
}

// ---- semantic layer commands ----

fn app_dir(app: &AppHandle, sub: &str) -> Result<PathBuf, String> {
    Ok(app.path().app_data_dir().map_err(err)?.join(sub))
}

/// (Re)index a workspace, connect an embedding model, start embedding in the background.
#[tauri::command]
async fn index_workspace(app: AppHandle, root: String, embed_model: String) -> Result<Value, String> {
    let r = root.clone();
    tauri::async_runtime::spawn_blocking(move || semantic::refresh(&r, true)).await.map_err(err)?;
    let model = embed_model.trim();
    if !model.is_empty() && semantic::embedder_model(&root).as_deref() != Some(model) {
        semantic::set_embedder(&root, semantic::probe(api_key(&app, "ollama").ok(), model).await);
    } else if model.is_empty() {
        semantic::set_embedder(&root, Err("Embeddings off, using keyword search.".into()));
    }
    let cache = app_dir(&app, "semantic")?;
    semantic::load_vectors(&cache, &root);
    tauri::async_runtime::spawn(semantic::embed_missing(cache, root.clone()));
    Ok(semantic::status(&root))
}

#[tauri::command]
fn index_status(root: String) -> Value {
    semantic::status(&root)
}

async fn semantic_search(app: &AppHandle, root: &str, query: &str, k: usize, lines: usize) -> Result<String, String> {
    let r = root.to_string();
    tauri::async_runtime::spawn_blocking(move || semantic::refresh(&r, false)).await.map_err(err)?;
    if let Ok(cache) = app_dir(app, "semantic") {
        tauri::async_runtime::spawn(semantic::embed_missing(cache, root.to_string()));
    }
    let qv = semantic::embed_query(root, query).await;
    Ok(semantic::search_text(root, query, qv.as_deref(), k, lines))
}

/// Compact retrieval for the start of a turn.
#[tauri::command]
async fn auto_context(app: AppHandle, root: String, query: String) -> Result<String, String> {
    semantic_search(&app, &root, &query, 5, 25).await
}

#[tauri::command]
fn memory_get(app: AppHandle, root: String) -> Result<String, String> {
    Ok(std::fs::read_to_string(semantic::memory_file(&app_dir(&app, "memory")?, &root)).unwrap_or_default())
}

#[tauri::command]
fn memory_set(app: AppHandle, root: String, text: String) -> Result<(), String> {
    let dir = app_dir(&app, "memory")?;
    std::fs::create_dir_all(&dir).map_err(err)?;
    std::fs::write(semantic::memory_file(&dir, &root), text.trim()).map_err(err)
}

// ---- file preview and system handoff ----

/// File contents for the preview panel: text (code, markdown, extracted PDF/DOCX) or an image data URL.
#[tauri::command]
async fn read_preview(root: String, path: String) -> Result<Value, String> {
    let p = resolve(&root, &path)?;
    let ext = p.extension().and_then(|e| e.to_str()).unwrap_or("").to_lowercase();
    let size = std::fs::metadata(&p).map_err(|_| format!("{path} not found"))?.len();
    let abs = p.display().to_string();
    let image = match ext.as_str() {
        "png" | "jpg" | "jpeg" | "gif" | "webp" | "bmp" | "ico" => Some(format!("image/{}", if ext == "jpg" { "jpeg" } else { &ext })),
        "svg" => Some("image/svg+xml".into()),
        _ => None,
    };
    if let Some(mime) = image {
        if size > 20_000_000 {
            return Err("image too large to preview".into());
        }
        use base64::Engine;
        let b64 = base64::engine::general_purpose::STANDARD.encode(std::fs::read(&p).map_err(err)?);
        return Ok(serde_json::json!({ "kind": "image", "data": format!("data:{mime};base64,{b64}"), "size": size, "abs": abs }));
    }
    let text = if ext == "pdf" || ext == "docx" {
        let bytes = std::fs::read(&p).map_err(err)?;
        tauri::async_runtime::spawn_blocking(move || doc_text(&bytes, &ext)).await.map_err(|_| "could not parse this document".to_string())??
    } else {
        if size > 5_000_000 {
            return Err("file too large to preview".into());
        }
        std::fs::read_to_string(&p).map_err(|_| "binary file, can't preview".to_string())?
    };
    Ok(serde_json::json!({ "kind": "text", "text": text, "size": size, "abs": abs }))
}

/// Open a workspace file with its default app, or reveal it in the file manager.
#[tauri::command]
fn open_path(root: String, path: String, reveal: bool) -> Result<(), String> {
    let p = resolve(&root, &path)?;
    if !p.exists() {
        return Err(format!("{path} not found"));
    }
    let mut c;
    if cfg!(windows) {
        c = std::process::Command::new("explorer");
        if reveal { c.arg(format!("/select,{}", p.display())) } else { c.arg(&p) };
    } else if cfg!(target_os = "macos") {
        c = std::process::Command::new("open");
        if reveal { c.args(["-R".as_ref(), p.as_os_str()]) } else { c.arg(&p) };
    } else {
        c = std::process::Command::new("xdg-open");
        c.arg(if reveal { p.parent().unwrap_or(&p) } else { &p });
    }
    c.spawn().map(|_| ()).map_err(err)
}

/// Open an http(s) link from a rendered message in the system browser.
#[tauri::command]
fn open_url(url: String) -> Result<(), String> {
    if !(url.starts_with("https://") || url.starts_with("http://")) || url.contains(['"', '\n', ' ']) {
        return Err("only http(s) links can be opened".into());
    }
    let mut c = if cfg!(windows) {
        let mut c = std::process::Command::new("explorer");
        c.arg(&url);
        c
    } else {
        let mut c = std::process::Command::new(if cfg!(target_os = "macos") { "open" } else { "xdg-open" });
        c.arg(&url);
        c
    };
    c.spawn().map(|_| ()).map_err(err)
}

// ---- chat history: one JSON file per chat in the app data dir ----

fn chat_path(app: &AppHandle, id: &str) -> Result<PathBuf, String> {
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-') {
        return Err("bad chat id".into());
    }
    let dir = app.path().app_data_dir().map_err(err)?.join("chats");
    std::fs::create_dir_all(&dir).map_err(err)?;
    Ok(dir.join(format!("{id}.json")))
}

#[tauri::command]
fn save_chat(app: AppHandle, chat: Value) -> Result<(), String> {
    let p = chat_path(&app, chat["id"].as_str().unwrap_or(""))?;
    std::fs::write(p, chat.to_string()).map_err(err)
}

#[tauri::command]
fn load_chat(app: AppHandle, id: String) -> Result<Value, String> {
    serde_json::from_slice(&std::fs::read(chat_path(&app, &id)?).map_err(err)?).map_err(err)
}

#[tauri::command]
fn delete_chat(app: AppHandle, id: String) -> Result<(), String> {
    std::fs::remove_file(chat_path(&app, &id)?).map_err(err)
}

/// Headers of all saved chats: id, root, title, updated.
// ponytail: parses every chat file on each call, keep an index file if history gets large
#[tauri::command]
fn list_chats(app: AppHandle) -> Result<Vec<Value>, String> {
    let dir = chat_path(&app, "x")?.with_file_name("");
    Ok(std::fs::read_dir(dir)
        .map_err(err)?
        .flatten()
        .filter_map(|e| serde_json::from_slice::<Value>(&std::fs::read(e.path()).ok()?).ok())
        .map(|c| serde_json::json!({"id": c["id"], "root": c["root"], "title": c["title"], "updated": c["updated"]}))
        .collect())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            key_status,
            set_api_key,
            list_models,
            chat,
            stop,
            tool,
            transcribe,
            extract_text,
            save_chat,
            load_chat,
            delete_chat,
            list_chats,
            index_workspace,
            index_status,
            auto_context,
            memory_get,
            memory_set,
            read_preview,
            open_path,
            open_url
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolve_stays_in_workspace() {
        let root = if cfg!(windows) { "C:\\ws" } else { "/ws" };
        assert_eq!(resolve(root, "a/./b.txt").unwrap(), Path::new(root).join("a").join("b.txt"));
        assert_eq!(resolve(root, "a/../b").unwrap(), Path::new(root).join("b"));
        assert_eq!(resolve(root, "").unwrap(), Path::new(root));
        assert!(resolve(root, "../x").is_err());
        assert!(resolve(root, "a/../../x").is_err());
        let abs_in = Path::new(root).join("src").display().to_string();
        assert_eq!(resolve(root, &abs_in).unwrap(), Path::new(root).join("src"));
        assert!(resolve(root, if cfg!(windows) { "C:\\other" } else { "/other" }).is_err());
    }

    #[test]
    fn edit_requires_unique_match_and_handles_crlf() {
        let p = std::env::temp_dir().join("egeon_edit_test.txt");
        std::fs::write(&p, "a\r\nb\r\nb\r\n").unwrap();
        assert!(edit_file(&p, "b", "c").is_err()); // twice
        assert!(edit_file(&p, "zzz", "c").is_err()); // missing
        edit_file(&p, "a\nb", "x\ny").unwrap(); // LF old text matches CRLF file
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "x\r\ny\r\nb\r\n");
        std::fs::remove_file(p).ok();
    }

    #[test]
    fn docx_xml_to_text() {
        let xml = r#"<w:body><w:p><w:r><w:t>Tom &amp; Jerry</w:t></w:r><w:r><w:tab/><w:t>&lt;CV&gt;</w:t></w:r></w:p><w:p><w:r><w:t>Line 2</w:t></w:r></w:p></w:body>"#;
        assert_eq!(xml_text(xml), "Tom & Jerry	<CV>
Line 2
");
    }
}
