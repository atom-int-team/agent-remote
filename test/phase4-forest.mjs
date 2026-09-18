// How the phone orders a list that now has trees in it.
//
// The rendering is DOM and gets checked by looking at it. This is the part that
// is not obvious and would be wrong silently: which session ends up where.
//
// Three behaviours worth pinning down, each of which was a decision rather than
// a consequence:
//
//   - a root is ranked by the newest activity ANYWHERE beneath it, so a parent
//     that delegated and went quiet does not sink and take its working child
//     down with it
//   - a child whose parent has been closed becomes a root rather than vanishing
//     — closing a parent deliberately leaves its children running, so the list
//     is the only thing keeping them reachable
//   - a bad parentId cannot hang the list
//
//   node test/phase4-forest.mjs        (no hub, no browser)
import { build } from "esbuild";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// The client is TypeScript bundled by vite; there is no per-module dist to
// import. esbuild is already a dependency of that build, so borrow it.
const out = join(mkdtempSync(join(tmpdir(), "ma-forest-")), "forest.mjs");
await build({
  entryPoints: ["packages/client/src/render/forest.ts"],
  outfile: out,
  format: "esm",
  bundle: true,
  logLevel: "silent",
});
const { asForest, visibleForest } = await import(out);

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const T = 1_700_000_000_000;
const s = (id, over = {}) => ({
  sessionId: id,
  host: "lab",
  cwd: "~/",
  state: "running",
  createdAt: T,
  lastActivity: T,
  seq: 1,
  ...over,
});
const shape = (rows) => rows.map((r) => `${"·".repeat(r.depth)}${r.session.sessionId}`).join(" ");

// ---- nesting ---------------------------------------------------------------
console.log("\nNESTING");
{
  const rows = asForest([
    s("parent", { lastActivity: T + 100 }),
    s("child", { parentId: "parent", createdBy: "agent", lastActivity: T + 50 }),
  ]);
  check("a child follows its parent, one level in", shape(rows) === "parent ·child", shape(rows));

  const deep = asForest([
    s("root", { lastActivity: T + 300 }),
    s("kid", { parentId: "root", lastActivity: T + 200 }),
    s("grandkid", { parentId: "kid", lastActivity: T + 100 }),
  ]);
  check("and a grandchild one level further", shape(deep) === "root ·kid ··grandkid", shape(deep));

  const sibs = asForest([
    s("root", { lastActivity: T + 500 }),
    s("older", { parentId: "root", lastActivity: T + 10 }),
    s("newer", { parentId: "root", lastActivity: T + 400 }),
  ]);
  check("siblings are newest-first among themselves", shape(sibs) === "root ·newer ·older", shape(sibs));
}

// ---- ordering --------------------------------------------------------------
// The decision this file exists for. A parent delegates, then sits idle for an
// hour while its child works. Ranking roots by their own lastActivity buries
// the only session that is doing anything.
console.log("\nORDERING");
{
  const rows = asForest([
    s("idle-other", { lastActivity: T + 5_000 }),
    s("quiet-parent", { lastActivity: T + 1 }),
    s("busy-child", { parentId: "quiet-parent", createdBy: "agent", lastActivity: T + 9_000 }),
  ]);
  check(
    "a working child lifts its idle parent above a fresher unrelated session",
    shape(rows) === "quiet-parent ·busy-child idle-other",
    shape(rows),
  );

  const flat = asForest([s("old", { lastActivity: T + 1 }), s("new", { lastActivity: T + 2 })]);
  check("with no trees it is just newest-first", shape(flat) === "new old", shape(flat));
}

// ---- orphans ---------------------------------------------------------------
console.log("\nORPHANS");
{
  // Closing a parent revokes its token and leaves its children running. If the
  // list dropped them they would burn an allocation with no way in.
  const rows = asForest([s("orphan", { parentId: "long-gone", createdBy: "agent" })]);
  check("a child whose parent is closed is promoted to a root", shape(rows) === "orphan", shape(rows));
  check("and is not indented under nothing", rows[0]?.depth === 0);

  const all = asForest([s("a"), s("b", { parentId: "a" }), s("c", { parentId: "nope" })]);
  check("every session appears exactly once", all.length === 3, `${all.length} rows`);
}

// ---- malformed lineage -----------------------------------------------------
console.log("\nMALFORMED");
{
  // Not expected from the hub, but the list is the one screen that must never
  // fail to draw: it is the way back to everything else.
  const cycle = asForest([s("x", { parentId: "y" }), s("y", { parentId: "x" })]);
  check("a parent cycle does not hang or duplicate", cycle.length <= 2, `${cycle.length} rows`);

  const selfParent = asForest([s("me", { parentId: "me" })]);
  check("a session parented to itself still renders", selfParent.length >= 1, `${selfParent.length} rows`);

  check("an empty list is empty", asForest([]).length === 0);

  // A disclosure is a promise that opening it shows you something. Where a
  // cycle forced `asForest` to emit a "child" as a root of its own, the claim
  // in `parentId` is no longer what the tree does — so it must not be counted.
  const cyclic = () => [s("x", { parentId: "y" }), s("y", { parentId: "x" })];
  const cycleRows = visibleForest(cyclic(), new Set());
  for (const row of cycleRows) {
    const opened = visibleForest(cyclic(), new Set([row.session.sessionId]));
    check(`the disclosure on "${row.session.sessionId}" opens onto exactly what it advertised`,
      opened.length - cycleRows.length === row.childCount,
      `${row.childCount} advertised, ${opened.length - cycleRows.length} revealed`);
  }

  const selfRows = visibleForest([s("me", { parentId: "me" })], new Set());
  check("a session parented to itself is not its own parent row", selfRows[0]?.childCount === 0, `${selfRows[0]?.childCount}`);
}

// ---- disclosure -----------------------------------------------------------
console.log("\nDISCLOSURE");
{
  const sessions = [
    s("root", { lastActivity: T + 1 }),
    s("child", { parentId: "root", lastActivity: T + 3 }),
    s("grandchild", { parentId: "child", lastActivity: T + 2 }),
    s("other", { lastActivity: T }),
  ];
  const collapsed = visibleForest(sessions, new Set());
  check("parents start collapsed", shape(collapsed) === "root other", shape(collapsed));
  check("the parent advertises its direct child", collapsed[0]?.childCount === 1, `${collapsed[0]?.childCount}`);

  const firstOpen = visibleForest(sessions, new Set(["root"]));
  check("expanding reveals only the next generation", shape(firstOpen) === "root ·child other", shape(firstOpen));
  check("a visible child can disclose its own child", firstOpen[1]?.childCount === 1, `${firstOpen[1]?.childCount}`);

  const allOpen = visibleForest(sessions, new Set(["root", "child"]));
  check("every expanded ancestor reveals the grandchild", shape(allOpen) === "root ·child ··grandchild other", shape(allOpen));

  // Collapsing must hide ROWS, not news. Whatever a row is hiding comes back
  // attached to it, so the list can still signal for a working or unread child
  // the user cannot currently see.
  const ids = (row) => row.hidden.map((item) => item.sessionId).join(",");
  check("a fully collapsed root carries its whole subtree", ids(collapsed[0]) === "child,grandchild", ids(collapsed[0]));
  check("and a leaf hides nothing", ids(collapsed[1]) === "", ids(collapsed[1]));
  check("the SHALLOWEST collapsed ancestor owns the hidden row — the one you must open",
    ids(firstOpen[0]) === "" && ids(firstOpen[1]) === "grandchild", `${ids(firstOpen[0])} / ${ids(firstOpen[1])}`);
  check("nothing is hidden once every ancestor is open", allOpen.every((row) => row.hidden.length === 0));
  check("a hidden session is never also emitted as a row",
    collapsed.every((row) => row.hidden.every((item) => !collapsed.some((visible) => visible.session.sessionId === item.sessionId))));
}

console.log(`\nRESULT: ${failures === 0 ? "PASS" : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
