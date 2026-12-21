// Scientific notation and equations coexist with Markdown, code, and untrusted input.
// node test/markdown-math.mjs
import assert from "node:assert/strict";
import { build } from "esbuild";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dir = mkdtempSync(join(tmpdir(), "ar-math-"));
try {
  await build({ entryPoints: ["packages/client/src/render/markdown.ts"], outfile: join(dir, "markdown.mjs"), format: "esm", bundle: true, logLevel: "silent" });
  const { formatText, loadMathRenderer } = await import(join(dir, "markdown.mjs"));
  const cold = formatText(String.raw`Display \(<img onerror=alert(1)>\) while loading.`);
  assert.match(cold, /class="math-fallback">&lt;img onerror=alert\(1\)&gt;</);
  assert.ok(!cold.includes("<img"));
  await loadMathRenderer();
  const notation = formatText(String.raw`Only **\(7\times10^{-8}\) eV/atom** differs.`);
  assert.match(notation, /<strong><span class="math-inline">/);
  assert.match(notation, /<msup>/);
  assert.match(notation, /<mo>×<\/mo>/);
  assert.ok(!notation.includes("\\("));
  for (const formula of [String.raw`\[\frac{a_1}{b_2}\]`, String.raw`$$\frac{a_1}{b_2}$$`, "\\[\n\\frac{a_1}{b_2}\n\\]"] ) {
    const html = formatText(formula);
    assert.match(html, /class="math-display"/);
    assert.match(html, /<mfrac>/);
    assert.ok(!html.includes("<em>"), "TeX subscripts are protected from emphasis");
  }
  assert.match(formatText("$x^2$"), /<msup>/);
  assert.equal(formatText("Costs $5 and $10."), "<p>Costs $5 and $10.</p>");
  assert.equal(formatText("`\\(x^2\\)`"), "<p><code>\\(x^2\\)</code></p>");
  assert.ok(!formatText("```tex\n\\(x^2\\)\n```").includes("<math"));
  assert.equal(formatText("still streaming \\(x^"), "<p>still streaming \\(x^</p>");
  assert.match(formatText(String.raw`\(\invalid{<img onerror=alert(1)>}\)`), /&lt;img/);
  for (const source of [String.raw`\(\href{javascript:alert(1)}{click}\)`, String.raw`\(\includegraphics{https://example.org/probe}\)`]) {
    const html = formatText(source);
    assert.ok(!/<(?:a|img)\b/.test(html), "TeX cannot create links or fetch images");
  }
  const linked = formatText(String.raw`[\(x^2\)](https://example.org)`);
  assert.match(linked, /<a [^>]*><span class="math-inline">/);
  assert.ok(!linked.includes("\u0000"), "math in a link label does not leak placeholder tokens");
  assert.ok(!formatText("\\(x\n+y\\)").includes("<br>"), "line breaks do not inject HTML into MathML");
  assert.match(formatText("First line\nsecond line"), /First line<br>second/);
  console.log("PASS math rendering, Markdown composition, code preservation, and untrusted TeX");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
