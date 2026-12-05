// Right-hand file panel: tabs of opened files, rendered preview or line-numbered code.
import { invoke } from "@tauri-apps/api/core";
import { icon, fileBadge } from "./icons.ts";
import { md } from "./md.ts";

type Preview = { kind: "text" | "image"; text?: string; data?: string; size: number; abs: string };

const $ = (id: string) => document.getElementById(id)!;
const panel = $("panel");
const pBody = $("pBody");
const toggleBtn = $("panelToggle");

let tabs: string[] = [];
let active = "";
let current: Preview | null = null;
let mode: "preview" | "code" = "preview";
let root = () => "";
let toast = (_: string) => {};

const norm = (p: string) => p.trim().replace(/\\/g, "/").replace(/^\.\//, "");
const base = (p: string) => p.split("/").pop() ?? p;
const ext = (p: string) => (p.includes(".") ? p.split(".").pop()!.toLowerCase() : "");
const hasPreview = (p: string) => ["md", "markdown", "html", "htm"].includes(ext(p));

function show(on: boolean) {
  panel.hidden = !on;
  toggleBtn.classList.toggle("on", on);
}

function empty(iconName: string, text: string) {
  pBody.innerHTML = `<div class="pempty">${icon(iconName)}<span></span></div>`;
  pBody.querySelector("span")!.textContent = text;
}

function drawTabs() {
  $("tabs").replaceChildren(
    ...tabs.map((t) => {
      const b = document.createElement("button");
      b.className = t === active ? "tab on" : "tab";
      b.title = t;
      const name = document.createElement("span");
      name.textContent = base(t);
      const x = document.createElement("span");
      x.className = "x";
      x.innerHTML = icon("x");
      x.onclick = (e) => {
        e.stopPropagation();
        closeTab(t);
      };
      b.append(name, x);
      b.onclick = () => select(t);
      return b;
    }),
  );
}

function draw() {
  drawTabs();
  const head = panel.querySelector<HTMLElement>(".panel-head")!;
  head.hidden = !active;
  if (!active || !current) return empty("file", "Files Egeon creates or edits, and file names you click in the chat, open here.");
  $("pName").textContent = base(active);
  $("pPath").textContent = current.abs;
  $("pIcon").textContent = fileBadge(active);
  $("pIcon").className = "ficon";
  const seg = $("pMode");
  seg.hidden = !hasPreview(active) || current.kind !== "text";
  seg.querySelectorAll<HTMLButtonElement>("button").forEach((b) => b.classList.toggle("on", b.dataset.mode === mode));
  $("pCopy").hidden = current.kind !== "text";

  if (current.kind === "image") {
    pBody.innerHTML = '<img class="full" alt="">';
    pBody.querySelector("img")!.src = current.data!;
    return;
  }
  const text = current.text ?? "";
  const e = ext(active);
  if (mode === "preview" && (e === "md" || e === "markdown")) {
    pBody.innerHTML = `<div class="doc">${md(text)}</div>`;
  } else if (mode === "preview" && (e === "html" || e === "htm")) {
    const f = document.createElement("iframe");
    f.sandbox.value = ""; // no scripts, no navigation: static rendering only
    f.srcdoc = text;
    pBody.replaceChildren(f);
  } else if (e === "pdf" || e === "docx") {
    pBody.innerHTML = '<div class="doc plain"></div>';
    pBody.firstElementChild!.textContent = text;
  } else {
    const pre = document.createElement("pre");
    pre.className = "codeview";
    const frag = document.createDocumentFragment();
    for (const line of text.split("\n")) {
      const s = document.createElement("span");
      s.textContent = line || " ";
      frag.append(s);
    }
    pre.append(frag);
    pBody.replaceChildren(pre);
  }
  pBody.scrollTop = 0;
}

async function load(path: string) {
  return invoke<Preview>("read_preview", { root: root(), path });
}

async function select(path: string) {
  active = path;
  mode = "preview";
  try {
    current = await load(path);
  } catch (e) {
    current = null;
    toast(String(e));
  }
  draw();
}

function closeTab(path: string) {
  tabs = tabs.filter((t) => t !== path);
  if (active === path) {
    active = tabs[tabs.length - 1] ?? "";
    if (active) return void select(active);
    current = null;
  }
  draw();
}

/** Open a workspace file in the panel. Returns false (and toasts) when it can't be read. */
export async function openFile(path: string): Promise<boolean> {
  if (!root()) return toast("Open a folder to preview files"), false;
  const p = norm(path);
  let data: Preview;
  try {
    data = await load(p);
  } catch (e) {
    toast(String(e));
    return false;
  }
  if (!tabs.includes(p)) tabs.push(p);
  active = p;
  current = data;
  mode = "preview";
  show(true);
  draw();
  return true;
}

/** Re-read the file if it is the one on screen (after the agent edits it). */
export async function refreshIfOpen(path: string) {
  if (!panel.hidden && active === norm(path)) await select(active);
}

/** Forget open files (new or different chat). */
export function resetPanel() {
  tabs = [];
  active = "";
  current = null;
  draw();
}

export function initPanel(opts: { root: () => string; toast: (s: string) => void }) {
  root = opts.root;
  toast = opts.toast;
  const w = Number(localStorage.panelW);
  if (w) panel.style.setProperty("--panel-w", `${w}px`);
  toggleBtn.onclick = () => show(!!panel.hidden);
  $("pClose").onclick = () => show(false);
  $("pMode").onclick = (e) => {
    const m = (e.target as HTMLElement).closest<HTMLButtonElement>("button")?.dataset.mode;
    if (m === "preview" || m === "code") {
      mode = m;
      draw();
    }
  };
  $("pCopy").onclick = () => {
    navigator.clipboard.writeText(current?.text ?? "");
    toast("Copied");
  };
  $("pOpen").onclick = () => invoke("open_path", { root: root(), path: active, reveal: false }).catch((e) => toast(String(e)));
  $("pReveal").onclick = () => invoke("open_path", { root: root(), path: active, reveal: true }).catch((e) => toast(String(e)));

  // drag the left edge to resize
  $("resizer").onpointerdown = (e) => {
    const handle = e.currentTarget as HTMLElement;
    handle.setPointerCapture(e.pointerId);
    document.body.classList.add("resizing");
    handle.onpointermove = (m) => {
      const width = Math.min(Math.max(window.innerWidth - m.clientX, 320), window.innerWidth - 560);
      panel.style.setProperty("--panel-w", `${width}px`);
      localStorage.panelW = width;
    };
    handle.onpointerup = () => {
      handle.onpointermove = null;
      document.body.classList.remove("resizing");
    };
  };
  draw();
}
