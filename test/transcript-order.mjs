// What is on screen must be in the order the transcript says it is.
//
// The bug this exists to prevent, in the shape it actually reached the user:
// they asked a question, the agent answered, the hub logged the answer and
// pushed it — and the phone showed the question at the bottom of the screen
// with nothing under it. It read exactly like a message that never got
// through, and it survived three layers of correct behaviour above it.
//
// TranscriptView.render used to position only NEW nodes, anchored on the
// previous one, and fell back to appendChild when there was no anchor. For the
// first node in the list there is never an anchor, so a node that belongs at
// the TOP was appended to the BOTTOM. Prepending is not hypothetical: it is
// precisely what Transcript.setHistory does when the inline Codex history for
// an adopted thread arrives after live events are already drawn. The whole
// history prefix landed under the conversation, and `scrollTop = scrollHeight`
// then parked the viewport on the last line of the prefix — a user message —
// with the live answer above the fold.
//
// Existing nodes were never repositioned either, so the drift was permanent
// until the session was reopened with a fresh container. "Archive it and open
// it again" being the workaround is what gave the bug away.
//
//   node test/transcript-order.mjs
import { build } from "esbuild";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

/**
 * Just enough DOM for render(), with the semantics that actually matter here:
 * `insertBefore(node, null)` appends, and re-inserting an existing child MOVES
 * it. Getting either wrong would let a broken render() pass.
 */
class El {
  constructor() {
    this.children = [];
    this.dataset = {};
    this.className = "";
    this._html = "";
    /** How many times this element was REBUILT. A clock tick must not. */
    this.paints = 0;
    this.parentNode = null;
  }
  get innerHTML() {
    return this._html;
  }
  set innerHTML(value) {
    this._html = value;
    this.paints++;
  }
  /**
   * Only what the view actually asks for: the clock spans, which it updates by
   * key. Writing through `textContent` rewrites the span inside this element's
   * HTML, so the test's own innerHTML assertions see exactly what a browser
   * would — and the in-place update path is the one under test, not a stub.
   */
  querySelectorAll(selector) {
    if (selector === ".tool-body") return [];
    if (selector !== ".elapsed") throw new Error(`mock: unexpected selector ${selector}`);
    const found = [];
    const pattern = /<span class="elapsed" data-clock="([^"]*)">([^<]*)<\/span>/g;
    for (let m = pattern.exec(this._html); m; m = pattern.exec(this._html)) {
      const [whole, key] = m;
      let current = m[2];
      const span = { dataset: { clock: key } };
      Object.defineProperty(span, "textContent", {
        get: () => current,
        set: (value) => {
          // Deliberately the backing field: this is not a rebuild.
          this._html = this._html.replace(whole, whole.replace(`>${current}<`, `>${value}<`));
          current = value;
        },
      });
      found.push(span);
    }
    return found;
  }
  get firstChild() {
    return this.children[0] ?? null;
  }
  get nextSibling() {
    const p = this.parentNode;
    if (!p) return null;
    return p.children[p.children.indexOf(this) + 1] ?? null;
  }
  appendChild(child) {
    return this.insertBefore(child, null);
  }
  insertBefore(child, ref) {
    if (child.parentNode) {
      child.parentNode.children.splice(child.parentNode.children.indexOf(child), 1);
    }
    child.parentNode = this;
    if (ref === null || ref === undefined) {
      this.children.push(child);
      return child;
    }
    const at = this.children.indexOf(ref);
    if (at < 0) throw new Error("NotFoundError: ref is not a child of this node");
    this.children.splice(at, 0, child);
    return child;
  }
  remove() {
    if (!this.parentNode) return;
    this.parentNode.children.splice(this.parentNode.children.indexOf(this), 1);
    this.parentNode = null;
  }
  addEventListener() {}
}
globalThis.document = { compatMode: "CSS1Compat", createElement: () => new El() };

const dir = mkdtempSync(join(tmpdir(), "ma-order-"));
const viewOut = join(dir, "view.mjs");
const transcriptOut = join(dir, "transcript.mjs");
await Promise.all([
  build({ entryPoints: ["packages/client/src/render/view.ts"], outfile: viewOut, format: "esm", bundle: true, logLevel: "silent" }),
  build({ entryPoints: ["packages/client/src/render/transcript.ts"], outfile: transcriptOut, format: "esm", bundle: true, logLevel: "silent" }),
]);
const { TranscriptView } = await import(viewOut);
const { Transcript } = await import(transcriptOut);

/** The kinds on screen, top to bottom. `classOf` emits "item item-<kind>". */
const kindOf = (el) => (el.className.match(/item-([a-z]+)/) ?? [, el.className])[1];
const onScreen = (container) => container.children.map(kindOf).join(" | ");
const logical = (t) => t.items.map((i) => i.kind).join(" | ");
const bottom = (container) => container.children[container.children.length - 1]?.innerHTML ?? "";

// ── the reported bug ─────────────────────────────────────────────────────────
console.log("\nHISTORY ARRIVING AFTER LIVE EVENTS");
{
  const container = new El();
  const view = new TranscriptView(container);
  const t = new Transcript();

  t.echoLocal("check the logs of the calculations and tell me about it");
  t.apply({ type: "agent_start" });
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } });
  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "THE ANSWER" }] } });
  t.apply({ type: "agent_end" });
  view.render(t.items);
  check("a live turn draws in order", onScreen(container) === logical(t), onScreen(container));

  // The hub's codex_history_chunk lands, and setHistory PREPENDS the prefix.
  t.setHistory([
    { seq: 1, kind: "user", text: "older question from the rollout" },
    { seq: 2, kind: "assistant", text: "older answer from the rollout" },
    { seq: 3, kind: "user", text: "check the logs of the calculations and tell me about it" },
  ]);
  view.render(t.items);

  check("a prepended history prefix lands above the live turn, not below it",
    onScreen(container) === logical(t), `screen: ${onScreen(container)} | items: ${logical(t)}`);
  // The user-visible consequence, stated as the user experienced it.
  check("so scrolling to the bottom shows the ANSWER, not the question again",
    /THE ANSWER/.test(bottom(container)), bottom(container).slice(0, 70));
}

// ── the ordinary path must not regress ───────────────────────────────────────
console.log("\nORDINARY APPEND AND REMOVAL");
{
  const container = new El();
  const view = new TranscriptView(container);
  const t = new Transcript();

  t.echoLocal("first");
  view.render(t.items);
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } });
  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "reply" }] } });
  view.render(t.items);
  t.echoLocal("second");
  view.render(t.items);
  check("appending keeps order", onScreen(container) === logical(t), onScreen(container));
  check("and nothing is drawn twice", container.children.length === t.items.length,
    `${container.children.length} nodes for ${t.items.length} items`);

  // agent_start pushes an ephemeral row that agent_end takes away again.
  t.apply({ type: "agent_start" });
  view.render(t.items);
  const withWorking = container.children.length;
  t.apply({ type: "agent_end" });
  view.render(t.items);
  check("the ephemeral working row is added and removed cleanly",
    withWorking === container.children.length + 1 && onScreen(container) === logical(t),
    `${withWorking} → ${container.children.length}`);
}

// ── re-rendering the same items must not churn the DOM ───────────────────────
console.log("\nSTABILITY");
{
  const container = new El();
  const view = new TranscriptView(container);
  const t = new Transcript();
  t.echoLocal("a");
  t.apply({ type: "message_start", message: { role: "assistant", content: [] } });
  t.apply({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "b" }] } });
  view.render(t.items);
  const before = [...container.children];
  view.render(t.items);
  view.render(t.items);
  check("an unchanged render reuses the very same elements",
    container.children.length === before.length && container.children.every((c, i) => c === before[i]));
}

console.log(`\nRESULT: ${failures === 0 ? "PASS" : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
