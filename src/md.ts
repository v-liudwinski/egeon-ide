const esc = (s: string) => s.replace(/[&<>"]/g, (c) => `&${{ "&": "amp", "<": "lt", ">": "gt", '"': "quot" }[c]};`);

/** Inline markup on one block of text. Code spans are cut out first so nothing formats inside them. */
function inline(s: string): string {
  return s
    .split(/(`[^`\n]+`)/)
    .map((part, i) =>
      i % 2
        ? `<code>${esc(part.slice(1, -1))}</code>`
        : esc(part)
            .replace(/\[([^\]\n]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a class="ext" data-href="$2">$1</a>')
            .replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>")
            .replace(/(^|[^*])\*([^*\n]+)\*(?!\*)/g, "$1<i>$2</i>")
            .replace(/~~([^~\n]+)~~/g, "<s>$1</s>")
            .replace(/\n/g, "<br>"),
    )
    .join("");
}

const LIST = /^(\s*)([-*+]|\d+[.)])\s+(.*)$/;
const cells = (row: string) => row.trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim());

function blocks(text: string): string {
  const lines = text.split("\n");
  const html: string[] = [];
  let para: string[] = [];
  const flush = () => {
    if (para.length) html.push(`<p>${inline(para.join("\n"))}</p>`);
    para = [];
  };
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    let m: RegExpMatchArray | null;
    if (!l.trim()) {
      flush();
    } else if ((m = l.match(/^(#{1,6})\s+(.*)$/))) {
      flush();
      const n = Math.min(m[1].length, 4);
      html.push(`<h${n}>${inline(m[2])}</h${n}>`);
    } else if (/^ {0,3}(-{3,}|\*{3,}|_{3,})\s*$/.test(l)) {
      flush();
      html.push("<hr>");
    } else if (l.startsWith(">")) {
      flush();
      const quote: string[] = [];
      for (; i < lines.length && lines[i].startsWith(">"); i++) quote.push(lines[i].replace(/^>\s?/, ""));
      i--;
      html.push(`<blockquote>${blocks(quote.join("\n"))}</blockquote>`);
    } else if (l.includes("|") && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] ?? "")) {
      flush();
      const head = cells(l);
      const rows: string[][] = [];
      for (i += 2; i < lines.length && lines[i].includes("|"); i++) rows.push(cells(lines[i]));
      i--;
      const tr = (r: string[], tag: string) => `<tr>${r.map((c) => `<${tag}>${inline(c)}</${tag}>`).join("")}</tr>`;
      html.push(`<table><thead>${tr(head, "th")}</thead><tbody>${rows.map((r) => tr(r, "td")).join("")}</tbody></table>`);
    } else if ((m = l.match(LIST))) {
      flush();
      const ordered = /\d/.test(m[2]);
      const items: string[] = [];
      for (; i < lines.length && (m = lines[i].match(LIST)); i++) {
        const depth = Math.min(Math.floor(m[1].replace(/\t/g, "  ").length / 2), 4);
        const task = m[3].match(/^\[( |x|X)\]\s+(.*)$/);
        const body = task ? `<span class="task${task[1] === " " ? "" : " done"}"></span>${inline(task[2])}` : inline(m[3]);
        items.push(`<li class="d${depth}">${body}</li>`);
      }
      i--;
      html.push(ordered ? `<ol>${items.join("")}</ol>` : `<ul>${items.join("")}</ul>`);
    } else {
      para.push(l);
    }
  }
  flush();
  return html.join("");
}

/**
 * Markdown to HTML. Escapes everything first and only inserts fixed tags,
 * so model output can never inject HTML (the webview can reach the tool IPC).
 */
export function md(src: string): string {
  return src
    .split(/(```[^\n]*\n[\s\S]*?(?:```\n?|$))/)
    .map((part, i) => {
      if (i % 2) {
        const lang = part.match(/^```([^\n]*)/)![1].trim() || "text";
        const code = part.replace(/^```[^\n]*\n/, "").replace(/```\n?$/, "");
        return `<div class="code"><div class="code-head"><span>${esc(lang)}</span><button class="copy" type="button">Copy</button></div><pre><code>${esc(code)}</code></pre></div>`;
      }
      return blocks(part);
    })
    .join("");
}
