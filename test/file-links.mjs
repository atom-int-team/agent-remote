// docs/files.md, part 1 — what the renderer does with a path.
//
// The bug this pins down shipped and was read as the app being broken: a bare
// path has no scheme, `safeUrl` only rejected schemes it disliked, so
// `/home/common/…/report.md` was returned verbatim and landed in an `href`.
// The browser resolved it against the hub's origin and the tap produced
// `https://<hub>:8443/home/common/…` — a 404, because the hub serves the app
// shell and two routes and neither is a file. The client was fabricating links
// to itself, and on a phone there is no second window to fall back to.
//
// So the checks here are mostly negative: what must NOT become an href. The
// positive half is the shape the opener keys off — a `.file-link` for a path,
// a `.file-figure` for an image, and the path itself in a data attribute so
// nothing has to be parsed back out of the markup.
//
//   node test/file-links.mjs        (no hub, no browser)
import { build } from "esbuild";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The client is TypeScript bundled by vite; there is no per-module dist to
// import. esbuild is already a dependency of that build, so borrow it.
const dir = mkdtempSync(join(tmpdir(), "ar-file-links-"));
await build({
  entryPoints: ["packages/client/src/render/markdown.ts"],
  outfile: join(dir, "markdown.mjs"),
  format: "esm",
  bundle: true,
  logLevel: "silent",
});
await build({
  entryPoints: ["packages/client/src/files.ts"],
  outfile: join(dir, "files.mjs"),
  format: "esm",
  bundle: true,
  logLevel: "silent",
});
const { formatText, isImagePath } = await import(join(dir, "markdown.mjs"));
const { resolveRelativeLinks } = await import(join(dir, "files.mjs"));

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const REPORT = "/home/common/alice/diamond/error_report_20260908/README.md";
const PLOT = "/home/common/alice/diamond/CNH/hydrogen_fall_main_w188_20260909/hydrogen_falls_CNH_w188.png";

// ── the lie ────────────────────────────────────────────────────────────────
console.log("\nno path ever becomes an href");
{
  const html = formatText(`Combined summary [README.md](${REPORT})`);
  check("a cluster path is not an href", !html.includes("href"), html);
  check("and it is not silently dropped either", html.includes("data-path="), html);
  check("the path is carried whole", html.includes(REPORT), html);
}
for (const target of ["/etc/hostname", "~/reports/a.md", "~"]) {
  const html = formatText(`see [it](${target})`);
  check(`${target} produces no href`, !html.includes("href"), html);
}
{
  // A relative target is relative to nothing the hub knows: the session's cwd
  // is where the AGENT started, not where it stood when it wrote the message.
  const html = formatText("see [it](reports/a.md)");
  check("a relative target stays as plain text", !html.includes("href") && !html.includes("data-path"), html);
}

// ── what still works ───────────────────────────────────────────────────────
console.log("\nHTML is an explicit file link, never executable transcript markup");
for (const name of ["explore.html", "explore.HTM"]) {
  const html = formatText(`[Explore](/home/alice/results/${name})`);
  check(`${name} is a file link`, html.includes('class="file-link"') && html.includes(`data-path="/home/alice/results/${name}"`), html);
  check(`${name} does not embed a preview automatically`, !html.includes("<iframe") && !html.includes("file-figure"), html);
}
{
  const html = formatText('<script>window.previewExecuted = true</script>\n\n```html\n<button onclick="alert(1)">Run</button>\n```');
  check("HTML in prose and fences remains inert", !html.includes("<script") && !html.includes("<button"), html);
}

console.log("\nordinary links are untouched");
{
  const html = formatText("see [docs](https://example.org/a?b=1&c=2)");
  check("https is still linked", html.includes('href="https://example.org/a?b=1&amp;c=2"'), html);
}
{
  const html = formatText("mail [me](mailto:someone@example.org)");
  check("mailto is still linked", html.includes('href="mailto:'), html);
}
{
  const html = formatText("tap [here](javascript:alert(1))");
  check("javascript: is still refused", !html.includes("href") && !html.includes("data-path"), html);
}
{
  const html = formatText("a bare https://example.org/x link");
  check("a bare URL is still linked", html.includes('href="https://example.org/x"'), html);
}

// ── figures ────────────────────────────────────────────────────────────────
console.log("\nan image is the message, not a link to one");
{
  const html = formatText(`![CNH predictions for both hydrogen falls](${PLOT})`);
  check("an image path becomes a figure", html.includes('class="file-figure"'), html);
  check("with the path on it", html.includes(`data-path="${PLOT}"`), html);
  // The leading `!` used to survive into the transcript, because the renderer
  // knew nothing about image syntax: "!CNH predictions for both hydrogen falls".
  check("and the bang is consumed", !html.includes(">!") && !html.includes("<p>!"), html);
  check("the alt text becomes the caption", html.includes("CNH predictions for both hydrogen falls"), html);
}
{
  // Decided by the target, not by the bang: "an image link renders as a
  // thumbnail in the flow rather than as a link".
  const html = formatText(`[the plot](${PLOT})`);
  check("a plain link to an image is a figure too", html.includes('class="file-figure"'), html);
}
{
  const html = formatText(`report at [README](${REPORT})`);
  check("a markdown path is a link, not a figure", html.includes('class="file-link"') && !html.includes("file-figure"), html);
}
check("png is an image", isImagePath("/a/b.png"));
check("svg is not — it is a scriptable document", !isImagePath("/a/b.svg"));

// ── escaping ───────────────────────────────────────────────────────────────
console.log("\nnothing escapes the attribute");
{
  const html = formatText('see [x](/tmp/a"onerror="alert(1)/b.png)');
  check("a quote in a path cannot close the attribute", !html.includes('"onerror='), html);
}
{
  const html = formatText("see [x](/tmp/<script>alert(1)</script>/b.md)");
  check("a tag in a path is escaped", !html.includes("<script>"), html);
}
{
  const html = formatText("a path in `code`: `/home/x/report.md`");
  check("a path inside a code span is quoted, not offered", !html.includes("data-path"), html);
}

// ── relative links inside a fetched document ───────────────────────────────
console.log("\nlinks inside a document resolve against it");
{
  const source = "See [the CNH report](cnh/report.md) and [the plot](./figs/a.png).";
  const out = resolveRelativeLinks(source, REPORT);
  const base = "/home/common/alice/diamond/error_report_20260908";
  check("a sibling directory resolves", out.includes(`(${base}/cnh/report.md)`), out);
  check("a leading ./ is folded away", out.includes(`(${base}/figs/a.png)`), out);
}
{
  const out = resolveRelativeLinks("[up](../shared/notes.md)", "/a/b/c/README.md");
  check("..  is folded away rather than sent to the far side", out.includes("(/a/b/shared/notes.md)"), out);
}
{
  const out = resolveRelativeLinks("[abs](/etc/hosts) [url](https://x.y/z) [anchor](#section)", "/a/b/README.md");
  check("an absolute target is left alone", out.includes("(/etc/hosts)"), out);
  check("a URL is left alone", out.includes("(https://x.y/z)"), out);
  check("an in-document anchor is left alone", out.includes("(#section)"), out);
}
{
  // The whole point of the exercise: after resolution the renderer can see it.
  const html = formatText(resolveRelativeLinks("[report](cnh/report.md)", REPORT));
  check("and the result is openable", html.includes('data-path="/home/common/alice/diamond/error_report_20260908/cnh/report.md"'), html);
}

console.log(failures ? `\n${failures} failed\n` : "\nall passed\n");
process.exit(failures ? 1 : 0);
