// Run: npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { md } from "./md.ts";

const block = (lang: string, code: string) =>
  `<div class="code"><div class="code-head"><span>${lang}</span><button class="copy" type="button">Copy</button></div><pre><code>${code}</code></pre></div>`;

test("escapes html everywhere", () => {
  assert.equal(md("<img src=x onerror=alert(1)>"), "<p>&lt;img src=x onerror=alert(1)&gt;</p>");
  assert.equal(md("```\n<b>\n```"), block("text", "&lt;b&gt;\n"));
  assert.equal(md('```"><img>\nx\n```'), block("&quot;&gt;&lt;img&gt;", "x\n"));
  assert.equal(md("`<i>` **`**x**`**"), "<p><code>&lt;i&gt;</code> **<code>**x**</code>**</p>");
  assert.equal(md('[x](https://a.b/"onmouseover=1)'), '<p><a class="ext" data-href="https://a.b/&quot;onmouseover=1">x</a></p>');
  assert.equal(md("[x](javascript:alert(1))"), "<p>[x](javascript:alert(1))</p>");
});

test("blocks", () => {
  assert.equal(md("## Title\ntext *it* **b**\nmore"), "<h2>Title</h2><p>text <i>it</i> <b>b</b><br>more</p>");
  assert.equal(md("- a\n  - b\n- [x] done"), '<ul><li class="d0">a</li><li class="d1">b</li><li class="d0"><span class="task done"></span>done</li></ul>');
  assert.equal(md("1. one\n2. two"), '<ol><li class="d0">one</li><li class="d0">two</li></ol>');
  assert.equal(md("| a | b |\n|---|---|\n| 1 | 2 |"), "<table><thead><tr><th>a</th><th>b</th></tr></thead><tbody><tr><td>1</td><td>2</td></tr></tbody></table>");
  assert.equal(md("> quote\n\n---"), "<blockquote><p>quote</p></blockquote><hr>");
  assert.equal(md("a\n```ts\nlet x\n```\nb"), `<p>a</p>${block("ts", "let x\n")}<p>b</p>`);
  assert.equal(md("```js\nstreaming"), block("js", "streaming")); // unclosed fence mid-stream
});
