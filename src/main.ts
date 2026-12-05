import { invoke, Channel } from "@tauri-apps/api/core";
import { open, ask } from "@tauri-apps/plugin-dialog";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { md } from "./md.ts";
import { icon, LOGO, paintIcons, fileBadge } from "./icons.ts";
import { initPanel, openFile, refreshIfOpen, resetPanel } from "./panel.ts";

type ToolCall = { function: { name: string; arguments: Record<string, string> } };
type Msg = {
  role: string;
  content: string;
  thinking?: string;
  tool_calls?: ToolCall[];
  tool_name?: string;
  images?: string[]; // base64, sent to vision models
  text?: string; // display only: what the user typed (content also holds inlined files)
  files?: string[]; // display only: attached file names
};
type Chat = { id: string; root: string; title: string; updated: number; messages: Msg[] };
type Attachment = { name: string; kind: "image" | "doc" | "text"; size: number; data?: string; text?: string; loading?: boolean };
type IndexStatus = { files: number; chunks: number; symbols: number; vectors: number; embedder: string | null; embedding: boolean; note: string } | null;
type Touched = Map<string, "Created" | "Edited">;

paintIcons();
if (navigator.userAgent.includes("Mac")) document.body.classList.add("mac");

// ---------- state ----------

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const log = $("log");
const emptyEl = $("empty");
const input = $<HTMLTextAreaElement>("input");
const modelSel = $<HTMLSelectElement>("model");
const sendBtn = $<HTMLButtonElement>("send");
const micBtn = $<HTMLButtonElement>("mic");
const fileInput = $<HTMLInputElement>("fileInput");
const auto = $<HTMLInputElement>("auto");
const composer = $<HTMLFormElement>("composer");
const settingsDlg = $<HTMLDialogElement>("settingsDlg");
const win = navigator.userAgent.includes("Windows");

let root: string = localStorage.root ?? "";
const blank = (): Chat => ({ id: crypto.randomUUID(), root, title: "", updated: 0, messages: [] });
let chat = blank();
let pending: Attachment[] = [];
let keys = { ollama: false, groq: false };
let indexReady = false;
let running: Promise<void> | null = null;
let stopped = false;
let cancelApproval: (() => void) | null = null;
const embedModel = (): string => localStorage.embedModel ?? "embeddinggemma";

// ---------- tools ----------

const tool = (name: string, description: string, props: Record<string, string>, required = Object.keys(props)) => ({
  type: "function",
  function: {
    name,
    description,
    parameters: {
      type: "object",
      properties: Object.fromEntries(Object.entries(props).map(([k, d]) => [k, { type: "string", description: d }])),
      required,
    },
  },
});
const PATH = "Path relative to the workspace root";
const TOOLS = [
  tool("semantic_search", "Find code and document passages by meaning across the workspace (hybrid keyword + vector index). Use it first to locate where things are.", { query: "What you are looking for, in natural language or identifiers" }),
  tool("outline", "List symbols (functions, classes, types) or headings of a file, or of every file under a folder. Empty path for the whole project.", { path: `${PATH}; empty for the project` }, []),
  tool("search", "Find lines containing exact literal text (skips .git, node_modules, target, dist).", { query: "Literal text to find", path: "Directory to search; empty for the root" }, ["query"]),
  tool("list_dir", "List a directory. Directories end with /.", { path: `${PATH}; empty for the root` }, []),
  tool("read_file", "Read a file (PDF and DOCX come back as text).", { path: PATH }),
  tool("write_file", "Create or overwrite a file with the full content.", { path: PATH, content: "Full file content" }),
  tool("edit_file", "Replace one exact occurrence of `old` with `new`. `old` must appear exactly once.", { path: PATH, old: "Exact text to replace", new: "Replacement text" }),
  tool("run_command", `Run a ${win ? "PowerShell" : "sh"} command in the workspace root. 120 s timeout, no stdin.`, { command: "The command" }),
  tool("update_plan", "Show your step-by-step plan to the user and keep it current as you work.", { steps: "One step per line, each starting with [x] done, [>] in progress, or [ ] pending" }),
  tool("remember", "Save a durable fact about this project or the user's preferences to project memory (shown to you in every future chat here).", { note: "One concise fact" }),
];
const TOOL_UI: Record<string, [label: string, icon: string, ask: string]> = {
  semantic_search: ["Semantic search", "sparkSearch", ""],
  outline: ["Outline", "outline", ""],
  search: ["Search", "search", ""],
  list_dir: ["List", "folder", ""],
  read_file: ["Read", "file", ""],
  write_file: ["Write", "filePlus", "write this file"],
  edit_file: ["Edit", "pencil", "edit this file"],
  run_command: ["Run", "terminal", "run this command"],
  remember: ["Remember", "brain", ""],
};
const FILE_TOOLS = new Set(["read_file", "write_file", "edit_file"]);

async function buildSystem(query: string): Promise<string> {
  if (!root) {
    return (
      "You are Egeon, a helpful assistant. No folder is open, so you have no file or shell tools; if the user wants " +
      "code or documents changed, suggest opening the folder. Attached files arrive inside <file> tags. " +
      "Reply in the user's language, concise, using markdown."
    );
  }
  const [memory, context] = await Promise.all([
    invoke<string>("memory_get", { root }).catch(() => ""),
    indexReady && query ? invoke<string>("auto_context", { root, query }).catch(() => "") : Promise.resolve(""),
  ]);
  let s =
    `You are Egeon, a coding and document agent working in the folder ${root} on ${win ? "Windows" : "a Unix-like OS"}.\n` +
    "Tools: semantic_search finds code and documents by meaning (use it first to locate things); outline shows the " +
    "structure of a file or folder; search finds exact text; read_file and list_dir read; write_file and edit_file change " +
    "files (prefer edit_file for small changes); run_command runs builds, tests and git.\n" +
    "Work like a careful senior engineer: for multi-step tasks call update_plan first and keep it current; read before " +
    "you edit; check your work by running builds or tests when possible; ground claims about the code in what you read.\n" +
    "When you learn a durable fact about this project or the user's preferences, save it with remember.\n" +
    "When you create or substantially change a file, mention its path in backticks so the user can open it.\n" +
    "Paths are relative to the workspace root. Attached files arrive inside <file> tags. Reply in the user's language, concise, using markdown.";
  if (memory.trim()) s += `\n\n## Project memory\n${memory.trim()}`;
  if (context && context !== "no matches" && !context.startsWith("index not built")) {
    s += `\n\n## Retrieved context (from the semantic index, may be partial or stale; read files before editing)\n${context.slice(0, 8000)}`;
  }
  return s;
}

// fields Ollama understands; text/files stay local
const wire = ({ role, content, thinking, tool_calls, tool_name, images }: Msg) => ({ role, content, thinking, tool_calls, tool_name, images });

// ---------- small DOM helpers ----------

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = "") {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}
const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 140;
const toBottom = () => (log.scrollTop = log.scrollHeight);
function push<T extends HTMLElement>(node: T): T {
  emptyEl.hidden = true;
  log.append(node);
  toBottom();
  return node;
}
function clearLog() {
  log.replaceChildren(emptyEl);
  emptyEl.hidden = false;
}
function errorCard(text: string) {
  const e = el("div", "error");
  e.innerHTML = icon("alert");
  e.append(el("span", "", text));
  push(e);
}
let toastTimer = 0;
function toast(text: string) {
  const t = $("toast");
  t.textContent = text;
  t.classList.add("show");
  clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => t.classList.remove("show"), 3500);
}
const basename = (p: string) => p.split(/[\\/]/).filter(Boolean).pop() ?? p;
const dirname = (p: string) => p.split(/[\\/]/).slice(0, -1).join("/");
const fmtSize = (n: number) => (n > 1e6 ? `${(n / 1e6).toFixed(1)} MB` : `${Math.max(1, Math.round(n / 1e3))} KB`);
const kfmt = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : `${n}`);

function updateTitle() {
  const t = $("tbTitle");
  t.replaceChildren();
  if (root) t.append(el("b", "", basename(root)), " › ");
  t.append(chat.title || "New chat");
}

// ---------- message rendering ----------

function fileCard(name: string) {
  const c = el("span", "file-card");
  c.innerHTML = icon("file");
  c.append(name);
  return c;
}

function renderUser(m: Msg) {
  const wrap = el("div", "msg-user");
  if (m.files?.length || m.images?.length) {
    const atts = el("div", "atts");
    for (const img of m.images ?? []) {
      const i = el("img");
      i.src = `data:image/png;base64,${img}`; // browsers sniff the real type
      atts.append(i);
    }
    for (const f of m.files ?? []) atts.append(fileCard(f));
    wrap.append(atts);
  }
  if (m.text) wrap.append(el("div", "bubble", m.text));
  push(wrap);
}

function aiBlock() {
  const wrap = el("div", "msg-ai");
  wrap.innerHTML = `<span class="logo">${LOGO}</span>`;
  const body = el("div", "body");
  wrap.append(body);
  push(wrap);
  return body;
}

const PATHISH = /^[\w.\-/\\@]+\.[A-Za-z0-9]{1,8}$/;
function renderText(t: HTMLElement, content: string) {
  t.innerHTML = md(content);
  // inline `file.ext` mentions become clickable when a folder is open
  if (root) t.querySelectorAll("code").forEach((c) => !c.closest(".code") && PATHISH.test(c.textContent ?? "") && c.classList.add("path"));
}
function textBlock(parent: HTMLElement, content: string) {
  const t = parent.appendChild(el("div", "text"));
  renderText(t, content);
  return t;
}

function thinkBox(parent: HTMLElement, text: string, label: string) {
  const d = el("details", "think");
  const s = el("summary");
  const lab = el("span", "", label);
  s.append(lab);
  s.insertAdjacentHTML("beforeend", icon("chev", "i chev"));
  const body = el("div", "", text);
  d.append(s, body);
  parent.append(d);
  return { d, lab, body };
}

const failed = (name: string, r: string) =>
  r.startsWith("Error:") || r.startsWith("The user denied") || r.startsWith("Cancelled") || (name === "run_command" && !r.startsWith("exit code: 0"));

function toolBox(parent: HTMLElement, { function: { name, arguments: args } }: ToolCall) {
  const [label, ico] = TOOL_UI[name] ?? [name, "terminal"];
  const d = el("details", "tool");
  const s = el("summary");
  const status = el("span", "status");
  const arg =
    name === "run_command"
      ? (args.command ?? "").split("\n")[0]
      : name === "search"
        ? `"${args.query ?? ""}" in ${args.path || "."}`
        : name === "semantic_search"
          ? args.query ?? ""
          : name === "remember"
            ? args.note ?? ""
            : args.path || ".";
  s.innerHTML = `<span class="ico">${icon(ico)}</span>`;
  s.append(el("span", "kind", label), el("span", "arg", arg));
  if (FILE_TOOLS.has(name) && args.path) {
    const o = el("button", "open");
    o.type = "button";
    o.title = "Open in panel";
    o.innerHTML = icon("external");
    o.onclick = (e) => {
      e.preventDefault();
      openFile(args.path);
    };
    s.append(o);
  }
  s.append(status);
  const detail = el("div", "detail");
  const section = (title: string, body: string, cls = "") => detail.append(el("div", "label", title), el("pre", cls, body));
  if (name === "edit_file") {
    section("Replace", args.old ?? "", "del");
    section("With", args.new ?? "", "add");
  } else if (name === "write_file") section("Content", args.content ?? "");
  else if (name === "run_command") section("Command", args.command ?? "");
  d.append(s, detail);
  parent.append(d);
  const setStatus = (st: "run" | "ok" | "bad") => {
    status.innerHTML = st === "run" ? '<span class="spin"></span>' : icon(st === "ok" ? "check" : "x");
    status.className = `status ${st}`;
  };
  setStatus("run");
  const finish = (r: string) => {
    section("Output", r);
    setStatus(failed(name, r) ? "bad" : "ok");
    return !failed(name, r);
  };
  return { d, finish };
}

/** One plan card per assistant turn, updated in place. */
function planCard(body: HTMLElement, steps: string) {
  const items = steps
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => {
      const m = l.match(/^[-*]?\s*\[(x|X|>|~| )\]\s*(.*)$/);
      const state = !m ? "todo" : m[1].toLowerCase() === "x" ? "done" : m[1] === " " ? "todo" : "now";
      return { state, text: m ? m[2] : l.replace(/^[-*\d.)\s]+/, "") };
    });
  let card = body.querySelector<HTMLElement>(":scope > .plan");
  if (!card) card = body.appendChild(el("div", "plan"));
  const done = items.filter((i) => i.state === "done").length;
  card.innerHTML = `<div class="plan-head">${icon("list")}Plan<small></small></div><div class="plan-bar"><i></i></div>`;
  card.querySelector("small")!.textContent = `${done}/${items.length}`;
  card.querySelector<HTMLElement>(".plan-bar i")!.style.width = `${items.length ? (100 * done) / items.length : 0}%`;
  for (const it of items) {
    const row = el("div", `step ${it.state}`);
    row.append(el("span", "mk"), el("span", "", it.text));
    card.append(row);
  }
}

function artifactsRow(body: HTMLElement, touched: Touched) {
  const row = el("div", "artifacts");
  for (const [path, how] of touched) {
    const b = el("button", "artifact");
    b.type = "button";
    b.title = `Open ${path}`;
    const meta = el("span", "meta");
    meta.append(el("b", "", basename(path)), el("small", "", `${how}${dirname(path) ? ` · ${dirname(path)}` : ""}`));
    b.append(el("span", "ficon", fileBadge(path)), meta);
    b.onclick = () => openFile(path);
    row.append(b);
  }
  body.append(row);
}

function replay() {
  clearLog();
  let body: HTMLElement | null = null;
  let touched: Touched = new Map();
  const endTurn = () => body && touched.size && artifactsRow(body, touched);
  chat.messages.forEach((m, i) => {
    if (m.role === "user") {
      endTurn();
      renderUser(m);
      body = null;
      touched = new Map();
    }
    if (m.role !== "assistant") return;
    const b = (body ??= aiBlock());
    if (m.thinking) thinkBox(b, m.thinking, "Thought process");
    if (m.content) textBlock(b, m.content);
    m.tool_calls?.forEach((c, k) => {
      const r = chat.messages[i + 1 + k];
      const result = r?.role === "tool" ? r.content : "Cancelled.";
      if (c.function.name === "update_plan") return planCard(b, c.function.arguments.steps ?? "");
      const ok = toolBox(b, c).finish(result);
      const p = c.function.arguments.path;
      if (ok && p && (c.function.name === "write_file" || c.function.name === "edit_file")) touched.set(p, touched.get(p) ?? (c.function.name === "write_file" ? "Created" : "Edited"));
    });
  });
  endTurn();
  toBottom();
}

// ---------- agent loop ----------

async function streamChat(c: Chat, body: HTMLElement, system: string): Promise<Msg> {
  const msg: Msg = { role: "assistant", content: "" };
  const calls: ToolCall[] = [];
  const dots = body.appendChild(el("div", "dots"));
  dots.innerHTML = "<i></i><i></i><i></i>";
  toBottom();
  const t0 = Date.now();
  let think: ReturnType<typeof thinkBox> | undefined;
  let text: HTMLElement | undefined;
  let err = "";
  let finish!: () => void;
  const done = new Promise<void>((r) => (finish = r));
  const ch = new Channel<string>();
  ch.onmessage = (line) => {
    const stick = nearBottom();
    const d = JSON.parse(line);
    if (d.error) err = d.error;
    const m = d.message ?? {};
    if (m.thinking) {
      dots.remove();
      if (!think) {
        think = thinkBox(body, "", "Thinking…");
        think.d.classList.add("live");
      }
      think.body.textContent = msg.thinking = (msg.thinking ?? "") + m.thinking;
    }
    if (m.content) {
      dots.remove();
      msg.content += m.content;
      renderText((text ??= body.appendChild(el("div", "text"))), msg.content);
    }
    if (m.tool_calls) calls.push(...m.tool_calls);
    if (stick) toBottom();
    if (d.done) finish();
  };
  const req = {
    model: modelSel.value,
    messages: [{ role: "system", content: system }, ...c.messages.map(wire)],
    tools: root ? TOOLS : undefined,
    stream: true,
  };
  try {
    await Promise.all([invoke("chat", { body: req, onChunk: ch }), done]);
  } finally {
    dots.remove();
    if (think) {
      think.d.classList.remove("live");
      think.lab.textContent = `Thought for ${Math.max(1, Math.round((Date.now() - t0) / 1000))}s`;
    }
  }
  if (err) throw new Error(err);
  if (calls.length) msg.tool_calls = calls;
  return msg;
}

function approve(d: HTMLDetailsElement, what: string): Promise<boolean> {
  d.classList.add("ask");
  d.open = true;
  return new Promise((resolve) => {
    const bar = el("div", "ask-bar");
    bar.append(el("b", "", `Allow Egeon to ${what}?`));
    const decide = (ok: boolean) => {
      bar.remove();
      d.classList.remove("ask");
      d.open = false;
      cancelApproval = null;
      resolve(ok);
    };
    const btn = (label: string, cls: string, fn: () => void) => {
      const b = el("button", `btn sm ${cls}`, label);
      b.type = "button";
      b.onclick = fn;
      bar.append(b);
      return b;
    };
    btn("Deny", "", () => decide(false));
    btn("Always allow", "", () => {
      auto.checked = true;
      decide(true);
    });
    btn("Allow", "primary", () => decide(true)).focus();
    cancelApproval = () => decide(false);
    d.append(bar);
    toBottom();
  });
}

async function runTool(body: HTMLElement, call: ToolCall, touched: Touched): Promise<string> {
  const { name, arguments: args } = call.function;
  if (name === "update_plan") {
    planCard(body, args.steps ?? "");
    toBottom();
    return "Plan shown to the user.";
  }
  const t = toolBox(body, call);
  toBottom();
  const what = TOOL_UI[name]?.[2];
  let r: string;
  if (what && !auto.checked && !(await approve(t.d, what))) {
    r = "The user denied this action. Ask them how to proceed.";
  } else {
    try {
      r = await invoke<string>("tool", { root, name, args });
    } catch (e) {
      r = `Error: ${e}`;
    }
  }
  if (t.finish(r) && args.path) {
    if (name === "write_file") {
      touched.set(args.path, touched.get(args.path) ?? "Created");
      openFile(args.path); // show new documents as they are made, like an artifact
    } else if (name === "edit_file") {
      touched.set(args.path, touched.get(args.path) ?? "Edited");
      refreshIfOpen(args.path);
    }
  }
  return r;
}

async function persist(c: Chat) {
  if (!c.messages.length) return;
  c.title ||= (c.messages.find((m) => m.role === "user")?.text || c.messages[0].files?.[0] || "Untitled").slice(0, 60);
  c.updated = Date.now();
  await invoke("save_chat", { chat: c }).catch((e) => toast(`Could not save chat: ${e}`));
  if (c === chat) updateTitle();
  refreshHistory();
}

async function turn(c: Chat, query: string) {
  const body = aiBlock();
  const touched: Touched = new Map();
  try {
    const system = await buildSystem(query);
    while (!stopped) {
      const msg = await streamChat(c, body, system);
      c.messages.push(msg);
      if (!msg.tool_calls) break;
      for (const call of msg.tool_calls) {
        // every tool call needs a reply, even when stopped
        const content = stopped ? "Cancelled by the user." : await runTool(body, call, touched);
        c.messages.push({ role: "tool", tool_name: call.function.name, content });
      }
      await persist(c);
    }
  } catch (e) {
    errorCard(String(e).replace(/^Error: /, ""));
  }
  if (touched.size) artifactsRow(body, touched);
  if (!body.childElementCount) body.parentElement!.remove();
  toBottom();
  await persist(c);
  if (root) pollIndex(0);
}

function setRunning(on: boolean) {
  sendBtn.classList.toggle("stop", on);
  sendBtn.innerHTML = icon(on ? "stop" : "up");
  sendBtn.title = on ? "Stop (Esc)" : "Send (Enter)";
  updateSend();
}
const updateSend = () => (sendBtn.disabled = !running && !voice && !input.value.trim() && !pending.length);

function send() {
  if (voice && !running) return void voice.stop().then(send); // finish the transcript first
  const text = input.value.trim();
  if (running || (!text && !pending.length)) return;
  if (pending.some((a) => a.loading)) return toast("Still reading attachments…");
  if (!modelSel.value) return toast("Add your Ollama API key in Settings first");
  const files = pending.filter((a) => a.kind !== "image");
  const images = pending.flatMap((a) => (a.kind === "image" ? [a.data!] : []));
  const m: Msg = {
    role: "user",
    content: text + files.map((f) => `\n\n<file name="${f.name}">\n${f.text}\n</file>`).join(""),
    text,
    files: files.map((f) => f.name),
    images: images.length ? images : undefined,
  };
  input.value = "";
  autosize();
  pending = [];
  renderChips();
  renderUser(m);
  chat.messages.push(m);
  stopped = false;
  running = turn(chat, text).finally(() => {
    running = null;
    setRunning(false);
  });
  setRunning(true);
}

async function stop() {
  stopped = true;
  invoke("stop");
  cancelApproval?.();
  await running;
}

// ---------- history & folders ----------

async function refreshHistory() {
  const chats = await invoke<Chat[]>("list_chats").catch(() => []);
  const groups = new Map<string, Chat[]>(root ? [[root, []]] : []);
  for (const c of chats.sort((a, b) => b.updated - a.updated)) groups.set(c.root, [...(groups.get(c.root) ?? []), c]);
  $("history").replaceChildren(
    ...[...groups].map(([dir, list]) => {
      const g = el("div", dir === root ? "group current" : "group");
      const head = el("button", "group-head");
      head.innerHTML = icon("folder");
      head.append(el("span", "", dir ? basename(dir) : "No folder"));
      head.title = dir ? `${dir}\nStart a new chat in this folder` : "Chats without a folder";
      head.onclick = () => switchFolder(dir);
      g.append(head);
      for (const c of list) {
        const item = el("div", c.id === chat.id ? "item active" : "item");
        const del = el("button", "del");
        del.innerHTML = icon("trash");
        del.title = "Delete chat";
        del.onclick = async (e) => {
          e.stopPropagation();
          if (!(await ask(`Delete "${c.title}"? This cannot be undone.`, { title: "Delete chat", kind: "warning" }))) return;
          await invoke("delete_chat", { id: c.id });
          if (c.id === chat.id) await newChat();
          else refreshHistory();
        };
        item.append(el("span", "", c.title), del);
        item.title = c.title;
        item.onclick = () => openChat(c.id);
        g.append(item);
      }
      return g;
    }),
  );
}

async function openChat(id: string) {
  await stop();
  const next = await invoke<Chat>("load_chat", { id });
  const folderChanged = next.root !== root;
  chat = next;
  setRoot(chat.root);
  if (folderChanged) indexWorkspace();
  resetPanel();
  replay();
  updateTitle();
  refreshHistory();
}

async function newChat() {
  await stop();
  chat = blank();
  clearLog();
  resetPanel();
  updateTitle();
  refreshHistory();
  input.focus();
}

function setRoot(dir: string) {
  root = localStorage.root = dir;
  $("folderName").textContent = dir ? basename(dir) : "Open folder";
  $("open").title = dir ? `${dir}\nClick to change folder` : "Open a folder";
  $("emptyHint").textContent = dir
    ? `Working in ${basename(dir)}. Ask for a change, a review, a document or an explanation.`
    : "Open a folder to let Egeon read and change your code and documents, or just chat.";
}

async function switchFolder(dir: string) {
  const changed = dir !== root;
  setRoot(dir);
  await newChat();
  if (changed) indexWorkspace();
}

async function openFolder() {
  const dir = await open({ directory: true });
  if (dir) await switchFolder(dir);
  return !!dir;
}

// ---------- semantic index ----------

function showIndex(s: IndexStatus, busy = false) {
  const box = $("index");
  box.hidden = !root;
  if (!root) return;
  box.className = `index${busy || s?.embedding ? " busy" : s?.vectors ? " vec" : ""}`;
  if (!s) {
    $("idxLine1").textContent = busy ? "Indexing…" : "Not indexed";
    $("idxLine2").textContent = "";
    return;
  }
  $("idxLine1").textContent = `${kfmt(s.files)} files · ${kfmt(s.chunks)} chunks · ${kfmt(s.symbols)} symbols`;
  $("idxLine2").textContent = s.embedding
    ? `Embedding… ${kfmt(s.vectors)} vectors`
    : s.embedder
      ? `${kfmt(s.vectors)} vectors · ${s.embedder}`
      : "Keyword + symbol search";
  box.title = s.note || (s.embedder ? `Hybrid search: keywords + ${s.embedder}` : "");
}

async function indexWorkspace() {
  indexReady = false;
  if (!root) return showIndex(null);
  const r = root;
  showIndex(null, true);
  try {
    const s = await invoke<IndexStatus>("index_workspace", { root: r, embedModel: embedModel() });
    if (r !== root) return;
    indexReady = true;
    showIndex(s);
    pollIndex();
  } catch (e) {
    showIndex(null);
    toast(`Indexing failed: ${e}`);
  }
}

let pollTimer = 0;
function pollIndex(delay = 2000) {
  clearTimeout(pollTimer);
  pollTimer = window.setTimeout(async () => {
    if (!root) return;
    const s = await invoke<IndexStatus>("index_status", { root }).catch(() => null);
    showIndex(s);
    if (s?.embedding) pollIndex();
  }, delay);
}

// ---------- attachments ----------

const toBase64 = (f: Blob) =>
  new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve((r.result as string).split(",")[1]);
    r.onerror = () => reject(r.error);
    r.readAsDataURL(f);
  });

async function attach(files: Iterable<File>) {
  for (const f of files) {
    const name = f.name || "pasted-image.png";
    const ext = name.split(".").pop()!.toLowerCase();
    const a: Attachment = { name, kind: "text", size: f.size };
    try {
      if (f.type.startsWith("image/")) {
        if (f.size > 10e6) throw "images up to 10 MB";
        Object.assign(a, { kind: "image", data: await toBase64(f) });
        pending.push(a);
      } else if (ext === "pdf" || ext === "docx") {
        if (f.size > 25e6) throw "documents up to 25 MB";
        Object.assign(a, { kind: "doc", loading: true });
        pending.push(a);
        renderChips();
        const bytes = new Uint8Array(await f.arrayBuffer());
        const text = await invoke<string>("extract_text", bytes, { headers: { "x-ext": ext } });
        // ponytail: hard cap keeps huge documents from blowing the context window; chunking if needed
        a.text = text.length > 150_000 ? `${text.slice(0, 150_000)}\n…[truncated]` : text;
        a.loading = false;
      } else {
        if (f.size > 1e6) throw "text files up to 1 MB";
        const text = await f.text();
        if (text.includes("\0")) throw "unsupported file type (attach PDF, DOCX, text or images)";
        a.text = text;
        pending.push(a);
      }
    } catch (e) {
      pending = pending.filter((p) => p !== a);
      toast(`${name}: ${e}`);
    }
    renderChips();
  }
}

function renderChips() {
  $("chips").replaceChildren(
    ...pending.map((a) => {
      const chip = el("span", a.loading ? "chip loading" : "chip");
      if (a.kind === "image") {
        const img = el("img");
        img.src = `data:image/png;base64,${a.data}`;
        chip.append(img);
      } else chip.append(el("span", "ficon", fileBadge(a.name)));
      const meta = el("span", "meta");
      meta.append(el("b", "", a.name), el("small", "", a.loading ? "Reading…" : `${fileBadge(a.name)} · ${fmtSize(a.size)}`));
      const x = el("button");
      x.type = "button";
      x.title = `Remove ${a.name}`;
      x.innerHTML = icon("x");
      x.onclick = () => {
        pending = pending.filter((p) => p !== a);
        renderChips();
      };
      chip.append(meta, x);
      return chip;
    }),
  );
  updateSend();
}

// ---------- voice (Groq whisper, transcribed phrase by phrase while you speak) ----------

let voice: { stop: () => Promise<void> } | null = null;
// ponytail: fixed RMS threshold for "speech"; make it adaptive (noise floor) if quiet mics miss pauses
const SPEECH_RMS = 0.015;

function transcribe(chunks: Blob[], mime: string) {
  const ext = mime.includes("mp4") ? "mp4" : mime.includes("ogg") ? "ogg" : "webm";
  return new Blob(chunks, { type: mime }).arrayBuffer().then((b) => invoke<string>("transcribe", new Uint8Array(b), { headers: { "x-ext": ext } }));
}

async function toggleMic() {
  if (voice) return void voice.stop();
  if (!keys.groq) {
    toast("Add a Groq API key in Settings to use voice input");
    return openSettings();
  }
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (e) {
    return toast(`Microphone unavailable: ${e}`);
  }
  const base = input.value.trimEnd();
  const parts: string[] = []; // one per phrase, in speaking order
  const jobs: Promise<void>[] = [];
  let interim = ""; // best guess for the phrase being spoken
  const show = () => {
    input.value = [base, ...parts, interim].filter(Boolean).join(" ");
    autosize();
    input.scrollTop = input.scrollHeight;
  };

  const ctx = new AudioContext();
  const analyser = ctx.createAnalyser();
  analyser.fftSize = 1024;
  ctx.createMediaStreamSource(stream).connect(analyser);
  const buf = new Float32Array(analyser.fftSize);

  // one MediaRecorder per phrase, so every piece is a complete audio file
  let rec!: MediaRecorder;
  let chunks: Blob[] = [];
  let started = 0, lastSpeech = 0, lastInterim = 0, spoke = false, guessing = false, done = false;
  const begin = () => {
    const c: Blob[] = [];
    rec = new MediaRecorder(stream);
    rec.ondataavailable = (e) => c.push(e.data);
    rec.start(250); // timeslices let us transcribe the phrase so far
    chunks = c;
    started = lastInterim = Date.now();
    spoke = false;
  };
  const cut = () =>
    new Promise<void>((resolve) => {
      const r = rec, c = chunks, slot = parts.length;
      if (spoke) {
        parts.push(interim); // keep the guess on screen until the final text lands
        interim = "";
      }
      r.onstop = () => {
        if (slot < parts.length)
          jobs.push(
            transcribe(c, r.mimeType)
              .then((t) => void ((parts[slot] = t.trim()), show()))
              .catch((e) => toast(`Voice input failed: ${e}`)),
          );
        resolve();
      };
      r.stop();
    });

  const timer = window.setInterval(() => {
    analyser.getFloatTimeDomainData(buf);
    const rms = Math.sqrt(buf.reduce((s, v) => s + v * v, 0) / buf.length);
    const now = Date.now();
    if (rms > SPEECH_RMS) {
      spoke = true;
      lastSpeech = now;
    }
    // a pause (or a very long phrase) closes the phrase and starts the next one
    if (spoke && ((now - lastSpeech > 700 && now - started > 1200) || now - started > 25_000)) {
      cut();
      begin();
    } else if (spoke && !guessing && now - lastInterim > 3000) {
      guessing = true;
      lastInterim = now;
      const r = rec;
      transcribe(chunks, r.mimeType)
        .then((t) => void (!done && rec === r && ((interim = t.trim()), show())))
        .catch(() => {}) // ponytail: live guesses are best effort (Groq rate limits); the final pass reports errors
        .finally(() => (guessing = false));
    }
  }, 100);

  let stopping: Promise<void> | null = null;
  const finish = async () => {
    clearInterval(timer);
    done = true;
    micBtn.classList.remove("rec");
    micBtn.classList.add("busy");
    micBtn.innerHTML = '<span class="spin"></span>';
    await cut();
    stream.getTracks().forEach((t) => t.stop());
    ctx.close();
    await Promise.all(jobs);
    interim = "";
    show();
    micBtn.classList.remove("busy");
    micBtn.innerHTML = icon("mic");
    micBtn.title = "Voice input";
    input.readOnly = false;
    voice = null;
    updateSend();
    input.focus();
  };
  voice = { stop: () => (stopping ??= finish()) };
  begin();
  input.readOnly = true; // the transcript owns the box while recording
  micBtn.classList.add("rec");
  micBtn.title = "Stop recording";
  updateSend();
}

// ---------- settings ----------

async function loadKeys() {
  keys = await invoke<typeof keys>("key_status");
}

async function openSettings() {
  for (const p of ["ollama", "groq"] as const) {
    const s = $(`${p}State`);
    s.textContent = keys[p] ? "● saved" : "● not set";
    s.className = keys[p] ? "on" : "off";
  }
  $<HTMLInputElement>("embedModel").value = localStorage.embedModel ?? "embeddinggemma";
  $("memoryField").hidden = !root;
  $("memoryFolder").textContent = root ? `for ${basename(root)}` : "";
  $<HTMLTextAreaElement>("memoryText").value = root ? await invoke<string>("memory_get", { root }).catch(() => "") : "";
  settingsDlg.showModal();
}

async function loadModels() {
  if (!keys.ollama) {
    modelSel.replaceChildren(new Option("Add API key in Settings", ""));
    return;
  }
  try {
    const { models } = await invoke<{ models: { name: string }[] }>("list_models");
    modelSel.replaceChildren(...models.map((m) => new Option(m.name, m.name)));
    if (models.some((m) => m.name === localStorage.model)) modelSel.value = localStorage.model;
  } catch (e) {
    modelSel.replaceChildren(new Option("Models unavailable", ""));
    toast(`Could not list models: ${e}`);
  }
}

settingsDlg.onclose = async () => {
  const save = settingsDlg.returnValue === "save";
  for (const p of ["ollama", "groq"] as const) {
    const field = $<HTMLInputElement>(`${p}Key`);
    if (save && field.value.trim()) await invoke("set_api_key", { provider: p, key: field.value });
    field.value = "";
  }
  if (save) {
    const model = $<HTMLInputElement>("embedModel").value.trim();
    if (model !== embedModel()) {
      localStorage.embedModel = model;
      indexWorkspace();
    }
    if (root) await invoke("memory_set", { root, text: $<HTMLTextAreaElement>("memoryText").value }).catch((e) => toast(String(e)));
  }
  await loadKeys();
  loadModels();
};

// ---------- wiring ----------

function autosize() {
  input.style.height = "auto";
  input.style.height = `${Math.min(input.scrollHeight, 220)}px`;
  updateSend();
}

composer.onsubmit = (e) => {
  e.preventDefault();
  running ? stop() : send();
};
input.oninput = autosize;
input.onkeydown = (e) => {
  if (e.key === "Enter" && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    send();
  }
};
input.onpaste = (e) => {
  if (e.clipboardData?.files.length) {
    e.preventDefault();
    attach(e.clipboardData.files);
  }
};
document.onkeydown = (e) => {
  if (e.key === "Escape" && running) stop();
};
window.ondragover = (e) => e.preventDefault();
window.ondragenter = () => composer.classList.add("drag");
window.ondragleave = (e) => {
  if (!e.relatedTarget) composer.classList.remove("drag");
};
window.ondrop = (e) => {
  e.preventDefault();
  composer.classList.remove("drag");
  if (e.dataTransfer?.files.length) attach(e.dataTransfer.files);
};
document.addEventListener("click", (e) => {
  const t = e.target as HTMLElement;
  const copy = t.closest<HTMLButtonElement>(".copy");
  if (copy) {
    navigator.clipboard.writeText(copy.closest(".code")!.querySelector("code")!.textContent ?? "");
    copy.textContent = "Copied";
    setTimeout(() => (copy.textContent = "Copy"), 1500);
  }
  const path = t.closest("code.path");
  if (path) openFile(path.textContent ?? "");
  const link = t.closest<HTMLElement>("a.ext");
  if (link) invoke("open_url", { url: link.dataset.href }).catch((err) => toast(String(err)));
});
document.querySelectorAll<HTMLButtonElement>("[data-prompt]").forEach(
  (b) =>
    (b.onclick = async () => {
      if (!root && !(await openFolder())) return;
      input.value = b.dataset.prompt!;
      autosize();
      input.focus();
    }),
);
$("attach").onclick = () => fileInput.click();
fileInput.onchange = () => {
  attach(Array.from(fileInput.files ?? []));
  fileInput.value = "";
};
micBtn.onclick = toggleMic;
$("open").onclick = openFolder;
$("new").onclick = newChat;
$("settings").onclick = openSettings;
$("reindex").onclick = indexWorkspace;
modelSel.onchange = () => (localStorage.model = modelSel.value);
$("winMin").onclick = () => getCurrentWindow().minimize();
$("winMax").onclick = () => getCurrentWindow().toggleMaximize();
$("winClose").onclick = () => getCurrentWindow().close();

initPanel({ root: () => root, toast });
setRoot(root);
updateTitle();
setRunning(false);
refreshHistory();
indexWorkspace();
loadKeys().then(() => (keys.ollama ? loadModels() : (loadModels(), openSettings())));
input.focus();
