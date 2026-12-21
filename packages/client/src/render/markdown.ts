/**
 * Just enough markdown to read an agent's answer on a phone.
 *
 * Still not a markdown library — shipping a parser to a phone on a subway
 * connection is a bad trade — but "just enough" turned out to be more than
 * fences and bold. Agents answer in headings, bullet lists and tables, and
 * rendering those as literal `##`, `-` and `|` made the answer harder to read
 * than plain text would have been.
 *
 * Two rules shape everything here:
 *
 *  - Escape first, produce markup second. Source text never reaches the DOM
 *    unescaped, so no construct can inject markup, and a URL is only ever
 *    linked after its scheme has been checked.
 *  - Degrade forwards, not backwards. The last block on screen is usually
 *    still streaming, so an unterminated fence renders as the code it holds so
 *    far, and a table with no body rows renders as its header.
 */

import { copyButton } from "../clipboard.js";

/** Sentinel for stashed HTML. Stripped from input, so it cannot be forged. */
const MARK = "\u0000";

export function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;")
		.replace(/'/g, "&#39;");
}

/** Render markdown to HTML. The only entry point; everything else is private. */
export function formatText(text: string, { copyCode = false } = {}): string {
	return blocks(text.replace(/\r\n?/g, "\n").replace(/\u0000/g, "").split("\n"), copyCode);
}

/* ── blocks ─────────────────────────────────────────────────────────────── */

function blocks(lines: string[], copyCode: boolean): string {
	const at = (n: number) => lines[n] ?? "";
	let out = "";
	let i = 0;

	while (i < lines.length) {
		const line = at(i);

		if (!line.trim()) {
			i++;
			continue;
		}

		const fence = /^ {0,3}(`{3,}|~{3,})[ \t]*([^`\n]*)$/.exec(line);
		if (fence) {
			const marker = fence[1] ?? "```";
			const close = new RegExp(`^ {0,3}[${marker.slice(0, 1)}]{${marker.length},}[ \\t]*$`);
			const body: string[] = [];
			i++;
			// No closing fence means the block is still streaming in — render what
			// has arrived rather than showing raw backticks until it ends.
			while (i < lines.length && !close.test(at(i))) body.push(at(i++));
			if (i < lines.length) i++;
			const lang = (fence[2] ?? "").trim().split(/\s+/)[0] ?? "";
			const pre = `<pre class="code"${lang ? ` data-lang="${escapeHtml(lang)}"` : ""}><code>${escapeHtml(body.join("\n"))}</code></pre>`;
			out += copyCode && body.length ? `<div class="code-snippet"><div class="copy-heading"><span>${escapeHtml(lang)}</span>${copyButton("code")}</div>${pre}</div>` : pre;
			continue;
		}

		if (isRule(line)) {
			out += "<hr>";
			i++;
			continue;
		}

		const equation = /^\s*(\\\[|\$\$)\s*$/.exec(line);
		if (equation) {
			const close = equation[1] === "\\[" ? "\\]" : "$$";
			const body: string[] = [];
			i++;
			while (i < lines.length && at(i).trim() !== close) body.push(at(i++));
			if (i < lines.length) i++;
			out += renderMath(body.join("\n"), true);
			continue;
		}

		const heading = /^ {0,3}(#{1,6})[ \t]+(.*)$/.exec(line);
		if (heading) {
			const level = (heading[1] ?? "#").length;
			out += `<h${level}>${inline((heading[2] ?? "").replace(/[ \t]+#+[ \t]*$/, ""))}</h${level}>`;
			i++;
			continue;
		}

		if (/^ {0,3}>/.test(line)) {
			const quoted: string[] = [];
			// A line without `>` still continues the quote until a blank line:
			// agents wrap quoted text and only mark its first line.
			while (i < lines.length && at(i).trim()) quoted.push(at(i++).replace(/^ {0,3}> ?/, ""));
			out += `<blockquote>${blocks(quoted, copyCode)}</blockquote>`;
			continue;
		}

		if (line.includes("|") && isTableDivider(lines[i + 1])) {
			const table = parseTable(lines, i);
			out += table.html;
			i = table.next;
			continue;
		}

		if (matchItem(line)) {
			const list = parseList(lines, i, copyCode);
			out += list.html;
			i = list.next;
			continue;
		}

		const para: string[] = [];
		while (i < lines.length && at(i).trim() && !startsBlock(at(i), lines[i + 1])) para.push(at(i++));
		// The first line can only be a block opener if every check above passed
		// on it; taking it unconditionally keeps this loop from spinning forever.
		if (!para.length) para.push(at(i++));
		out += `<p>${inline(para.join("\n"))}</p>`;
	}

	return out;
}

/** Does this line open a block, and so end the paragraph above it? */
function startsBlock(line: string, next: string | undefined): boolean {
	if (/^\s*(?:\\\[|\$\$)\s*$/.test(line)) return true;
	if (/^ {0,3}(?:`{3,}|~{3,})/.test(line)) return true;
	if (/^ {0,3}#{1,6}[ \t]/.test(line)) return true;
	if (/^ {0,3}>/.test(line)) return true;
	if (isRule(line)) return true;
	if (matchItem(line)) return true;
	return line.includes("|") && isTableDivider(next);
}

function isRule(line: string): boolean {
	return /^ {0,3}([-*_])[ \t]*(?:\1[ \t]*){2,}$/.test(line);
}

/* ── lists ──────────────────────────────────────────────────────────────── */

interface ItemStart {
	ordered: boolean;
	number: number;
	/** Column the item's content starts at — the nesting boundary. */
	content: number;
	text: string;
}

function matchItem(line: string): ItemStart | undefined {
	const m = /^([ \t]*)(?:([-*+])|(\d{1,9})([.)]))(?:([ \t]+)(.*))?$/.exec(line);
	if (!m) return undefined;
	const [, space, bullet, digits, , gap, text] = m;
	const indent = width(space ?? "");
	const marker = bullet ? 1 : (digits ?? "").length + 1;
	return {
		ordered: !bullet,
		number: digits ? Number(digits) : 0,
		// An empty item ("-" alone, mid-stream) still opens a list; its content
		// column is the marker plus the single space that will follow it.
		content: indent + marker + (gap ? width(gap) : 1),
		text: text ?? "",
	};
}

function parseList(lines: string[], start: number, copyCode: boolean): { html: string; next: number } {
	const first = matchItem(lines[start] ?? "") as ItemStart;
	const items: string[][] = [];
	let current: string[] = [first.text];
	let content = first.content;
	let blanks = 0;
	let i = start + 1;

	while (i < lines.length) {
		const line = lines[i] ?? "";

		if (!line.trim()) {
			blanks++;
			i++;
			continue;
		}

		const indent = width(/^[ \t]*/.exec(line)?.[0] ?? "");
		const item = matchItem(line);

		// Indented past the marker's content column: it belongs to this item — a
		// wrapped line, a nested list, a second paragraph, a code block. Nesting
		// falls out of rendering that content as blocks in its own right.
		if (indent >= content) {
			for (let blank = 0; blank < blanks; blank++) current.push("");
			blanks = 0;
			current.push(dedent(line, content));
			i++;
			continue;
		}

		if (item) {
			// A different kind of marker at this level is a different list.
			if (item.ordered !== first.ordered) break;
			items.push(current);
			current = [item.text];
			content = item.content;
			blanks = 0;
			i++;
			continue;
		}

		// Unindented and not an item: it continues the item's paragraph only if
		// no blank line intervened. Otherwise the list is over.
		if (blanks) break;
		current.push(line.trim());
		i++;
	}
	items.push(current);

	const tag = first.ordered ? "ol" : "ul";
	const attr = first.ordered && first.number !== 1 ? ` start="${first.number}"` : "";
	return { html: `<${tag}${attr}>${items.map(item => renderItem(item, copyCode)).join("")}</${tag}>`, next: i };
}

function renderItem(item: string[], copyCode: boolean): string {
	// `- [x] done`: a checklist should read as one on a phone, or not at all.
	const task = /^\[([ xX])\][ \t]+(.*)$/.exec(item[0] ?? "");
	if (!task) return `<li>${blocks(item, copyCode)}</li>`;
	const box = task[1] === " " ? "☐" : "☑";
	// The body is boxed off rather than left loose beside the mark: its content
	// is block-level, and a wrapped line has to hang under the text, not the box.
	const body = blocks([task[2] ?? "", ...item.slice(1)], copyCode);
	return `<li class="task"><span class="check">${box}</span><div class="task-body">${body}</div></li>`;
}

/* ── tables ─────────────────────────────────────────────────────────────── */

function isTableDivider(line: string | undefined): boolean {
	// The `|` is the whole difference between a divider and a `---` rule.
	if (!line || !line.includes("|")) return false;
	return /^[ \t]*\|?[ \t]*:?-+:?[ \t]*(?:\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/.test(line);
}

function parseTable(lines: string[], start: number): { html: string; next: number } {
	const header = splitRow(lines[start] ?? "");
	const align = splitRow(lines[start + 1] ?? "").map((cell) => {
		if (cell.startsWith(":") && cell.endsWith(":")) return ' style="text-align:center"';
		return cell.endsWith(":") ? ' style="text-align:right"' : "";
	});

	let i = start + 2;
	const rows: string[][] = [];
	for (;;) {
		const line = lines[i];
		if (!line || !line.trim() || !line.includes("|") || isRule(line)) break;
		rows.push(splitRow(line));
		i++;
	}

	// Ragged rows are common in hand-written tables; the header decides the
	// column count, so the grid never comes out jagged.
	const cells = (row: string[], tag: "th" | "td") =>
		header.map((_, n) => `<${tag}${align[n] ?? ""}>${inline(row[n] ?? "")}</${tag}>`).join("");
	const body = rows.map((row) => `<tr>${cells(row, "td")}</tr>`).join("");

	// Wide tables scroll inside their own box; the transcript never does.
	return {
		html: `<div class="table-wrap"><table><thead><tr>${cells(header, "th")}</tr></thead><tbody>${body}</tbody></table></div>`,
		next: i,
	};
}

function splitRow(line: string): string[] {
	let text = line.trim();
	if (text.startsWith("|")) text = text.slice(1);
	if (text.endsWith("|") && !text.endsWith("\\|")) text = text.slice(0, -1);

	const cells: string[] = [];
	let buffer = "";
	for (let i = 0; i < text.length; i++) {
		const ch = text[i] ?? "";
		if (ch === "\\" && text[i + 1] === "|") {
			buffer += "|";
			i++;
		} else if (ch === "|") {
			cells.push(buffer.trim());
			buffer = "";
		} else {
			buffer += ch;
		}
	}
	cells.push(buffer.trim());
	return cells;
}

/* ── inline ─────────────────────────────────────────────────────────────── */

const LINK_ATTRS = 'target="_blank" rel="noopener noreferrer"';

/**
 * Escape, then layer markup on top.
 *
 * Code spans and links are stashed behind sentinels the moment they are
 * recognised, so a later emphasis pass cannot reach inside a URL full of
 * underscores or a code span full of asterisks.
 */
function inline(text: string): string {
	const stash: string[] = [];
	const keep = (html: string) => `${MARK}${stash.push(html) - 1}${MARK}`;

	// Code spans come off the raw text: their content is escaped, never parsed.
	let out = text.replace(/(`+)([^\n]*?)\1(?!`)/g, (whole, _ticks: string, code: string) =>
		code.trim() ? keep(`<code>${escapeHtml(code.replace(/^ (.*) $/, "$1"))}</code>`) : whole,
	);

	// Protect TeX before Markdown can interpret underscores, stars or backslashes.
	// Single-dollar delimiters exclude whitespace and following digits so ordinary
	// prices such as "$5 and $10" remain prose. Code spans are already protected.
	out = out.replace(/\\\(([\s\S]*?)\\\)|\\\[([\s\S]*?)\\\]|\$\$([\s\S]*?)\$\$|(?<![\\\w$])\$(?!\s)([^$\n]*?\S)\$(?![\d$])/g,
		(whole, paren: string | undefined, bracket: string | undefined, dollars: string | undefined, single: string | undefined) => {
			const source = paren ?? bracket ?? dollars ?? single ?? "";
			return source.includes(MARK) ? whole : keep(renderMath(source, bracket !== undefined || dollars !== undefined));
		});

	out = escapeHtml(out);

	// [label](url) and ![alt](url), with an optional "title" the escape pass
	// turned into &quot;. The `!` is consumed either way: an image target that
	// cannot be drawn is still a link, and leaving the bang in front of it is
	// how "!CNH predictions for both hydrogen falls" reached a phone screen.
	out = out.replace(
		/!?\[([^\][\n]*)\]\([ \t]*([^\s)]*)(?:[ \t]+&quot;[^)\n]*&quot;)?[ \t]*\)/g,
		(whole, label: string, url: string) => {
			const href = safeUrl(url);
			if (href) return keep(`<a href="${href}" ${LINK_ATTRS}>${emphasis(label)}</a>`);
			const path = filePath(url);
			if (!path) return whole;
			// An image IS the message and its caption is the prose underneath, so
			// it goes in the flow as a figure rather than as something to tap
			// first. Everything else is a path the reader can open.
			return keep(isImagePath(path) ? fileFigure(path, label) : fileLink(path, label));
		},
	);

	// Bare URLs are worth linking on a phone: they are otherwise untappable.
	out = out.replace(/(^|[\s(])(https?:\/\/[^\s<>()]+[^\s<>().,:;!?'"])/g, (whole, lead: string, url: string) => {
		const href = safeUrl(url);
		return href ? `${lead}${keep(`<a href="${href}" ${LINK_ATTRS}>${url}</a>`)}` : whole;
	});

	out = emphasis(out).replace(/\n/g, "<br>");
	// A link label can contain a protected code span or equation. Resolve those
	// nested tokens too, after all Markdown passes have finished.
	for (let pass = 0; pass < stash.length && out.includes(MARK); pass++) {
		out = out.replace(new RegExp(`${MARK}(\\d+)${MARK}`, "g"), (_m, i: string) => stash[Number(i)] ?? "");
	}
	return out;
}

type MathRenderer = typeof import("katex").renderToString;
let mathRenderer: MathRenderer | undefined;
let mathReady: Promise<void> | undefined;

/** Callers that need fully typeset HTML on their first synchronous render can await this. */
export function loadMathRenderer(): Promise<void> {
	return mathReady ??= import("katex").then(({ renderToString }) => {
		mathRenderer = renderToString;
		// Upgrade the escaped TeX even if its transcript or file preview is
		// already idle, or if its markup is only mounted after the import.
		if (typeof customElements !== "undefined" && !customElements.get("ar-pending-math")) {
			customElements.define("ar-pending-math", class extends HTMLElement {
				connectedCallback(): void {
					const display = this.parentElement?.classList.contains("math-display") === true;
					this.outerHTML = typeset(renderToString, this.textContent ?? "", display);
				}
			});
			document.dispatchEvent(new Event("ar-math-ready"));
		}
	}, () => { /* An unavailable chunk leaves readable TeX in place. */ });
}

function typeset(render: MathRenderer, source: string, display: boolean): string {
	try {
		return render(source, {
			output: "mathml", displayMode: display, trust: false,
			throwOnError: true, strict: "ignore", maxExpand: 1000, maxSize: 20,
		});
	} catch {
		// Incomplete streaming input or unsupported TeX still remains readable.
		return `<span class="math-fallback">${escapeHtml(source)}</span>`;
	}
}

function renderMath(source: string, display: boolean): string {
	if (!mathRenderer) void loadMathRenderer();
	const html = mathRenderer ? typeset(mathRenderer, source, display)
		: `<ar-pending-math class="math-fallback">${escapeHtml(source)}</ar-pending-math>`;
	return `<span class="math-${display ? "display" : "inline"}">${html}</span>`;
}

function emphasis(text: string): string {
	return (
		text
			.replace(/~~(?=\S)([\s\S]*?\S)~~/g, "<del>$1</del>")
			// Bold before italic, or `**` is eaten as two separate `*`.
			.replace(/(^|[^\w*])\*\*(?=\S)([\s\S]*?\S)\*\*(?!\*)/g, "$1<strong>$2</strong>")
			.replace(/(^|[^\w_])__(?=\S)([\s\S]*?\S)__(?![\w_])/g, "$1<strong>$2</strong>")
			.replace(/(^|[^\w*])\*(?=[^\s*])([^*\n]*[^\s*]|[^\s*])\*(?![\w*])/g, "$1<em>$2</em>")
			// Underscores inside a word are snake_case, not emphasis.
			.replace(/(^|[^\w_])_(?=[^\s_])([^_\n]*[^\s_]|[^\s_])_(?![\w_])/g, "$1<em>$2</em>")
	);
}

/**
 * Only schemes a tap should be allowed to follow.
 *
 * The URL arrives already escaped, so `&` reads as `&amp;` — correct inside an
 * href attribute, and harmless to the scheme check once decoded.
 */
function safeUrl(url: string): string | undefined {
	if (!url || url.includes(MARK)) return undefined;
	// Control characters and entities are how `javascript:` gets smuggled past a
	// naive prefix check, so strip both before looking at the scheme.
	const bare = url.replace(/&amp;/g, "&").replace(/[\u0000-\u0020]/g, "").toLowerCase();
	const scheme = /^([a-z][a-z0-9+.-]*):/.exec(bare);
	// A target with no scheme is not a URL and must not become an href.
	//
	// This used to return it verbatim, which is how `/home/common/.../report.md`
	// — a path on a cluster — ended up in an `href`, was resolved against the
	// hub's own origin, and produced `https://<hub>:8443/home/common/...`. The
	// hub serves the app shell and two routes, so the tap 404ed. The client was
	// fabricating links to itself, and the reader was told an answer existed and
	// handed something shaped like a way to reach it that could not be reached.
	// Paths are handled by `filePath` instead; everything else stays as text.
	if (!scheme) return undefined;
	if (!["http", "https", "mailto"].includes(scheme[1] ?? "")) return undefined;
	return url;
}

/* ── files on a cluster ─────────────────────────────────────────────────── */

/**
 * The path a link target names, if it names one — docs/files.md.
 *
 * Absolute or `~`-relative only. A relative target is not resolved against a
 * guess: the session's cwd is where the AGENT started, not where it was
 * standing when it wrote the message, and quietly opening the wrong file is
 * worse than opening none.
 *
 * The text arriving here has already been through `escapeHtml`, so it is safe
 * in an attribute as it stands, and `/` and `~` are untouched by that pass —
 * which is why this can test the raw value.
 */
function filePath(target: string): string | undefined {
	if (!target || target.includes(MARK)) return undefined;
	if (!target.startsWith("/") && target !== "~" && !target.startsWith("~/")) return undefined;
	return target;
}

/**
 * Extensions the phone will try to draw.
 *
 * A deliberate near-duplicate of the hub's own allowlist in `hub/src/files.ts`:
 * this side has to choose between a figure and a link BEFORE any request is
 * made, and asking the hub first would mean a round trip per path just to find
 * out what shape the paragraph is. `.svg` is absent from both, and for the same
 * reason — it is a scriptable document, and this origin holds the pairing token.
 */
const IMAGE_EXTENSIONS = /\.(png|jpe?g|gif|webp|avif|bmp)$/i;

export function isImagePath(path: string): boolean {
	return IMAGE_EXTENSIONS.test(path);
}

/**
 * A path rendered as what it is.
 *
 * Not an `<a href>`: there is no URL here to follow, and giving it one is the
 * bug this replaces. It carries the path in a data attribute and looks like
 * code, so a client with nothing wired up to open it still shows an honest
 * path — the state Part 1 of docs/files.md ships on its own, and the state the
 * rest of the design degrades to whenever the file cannot be served.
 */
function fileLink(path: string, label: string): string {
	const text = label.trim() ? emphasis(label) : path;
	return `<a class="file-link" role="link" tabindex="0" data-path="${path}" title="${path}">${text}</a>`;
}

/**
 * A figure placeholder, filled in once the bytes arrive.
 *
 * Left empty on purpose: the fetch needs the pairing token in a header, which
 * an `<img src>` cannot carry, so the bytes are fetched into a blob and the tag
 * is pointed at that. Until then this is the caption and a frame — see
 * `hydrateFiles` in files.ts, which is re-run after every repaint.
 */
function fileFigure(path: string, alt: string): string {
	return (
		`<span class="file-figure" data-path="${path}" data-alt="${alt}">` +
		`<span class="file-figure-frame" aria-hidden="true"></span>` +
		`<span class="file-figure-caption">${alt.trim() ? emphasis(alt) : path}</span>` +
		`</span>`
	);
}

/* ── indentation ────────────────────────────────────────────────────────── */

/** Column width of leading whitespace, counting a tab as up to four columns. */
function width(space: string): number {
	let columns = 0;
	for (const ch of space) columns += ch === "\t" ? 4 - (columns % 4) : 1;
	return columns;
}

/** Strip up to `columns` of leading whitespace, leaving the rest intact. */
function dedent(line: string, columns: number): string {
	let i = 0;
	let col = 0;
	while (i < line.length && col < columns) {
		const ch = line[i];
		if (ch === " ") col += 1;
		else if (ch === "\t") col += 4 - (col % 4);
		else break;
		i++;
	}
	return line.slice(i);
}
