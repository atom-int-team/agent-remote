// Native Pi history: full names, branches, stable paging, and file boundaries.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = mkdtempSync(join(tmpdir(), "pi-history-"));
const sessions = join(root, "sessions");
mkdirSync(sessions);
const script = fileURLToPath(new URL("../cluster/pi-threads.py", import.meta.url));
const run = (...args) => JSON.parse(execFileSync("python3", [script, ...args.map(String)], {
  env: { ...process.env, PI_THREADS_SESSION_DIRS: sessions }, encoding: "utf8",
}));
const line = (record) => `${JSON.stringify(record)}\n`;
const message = (id, parentId, role, text) => ({ type: "message", id, parentId, message: { role, content: [{ type: "text", text }] } });
const title = "Please continue testing the installation of orca_6_1_0_linux_x86-64_shared_openmpi418 and compare the endpoint energies ΔE with the previous calculation.";
const path = join(sessions, "renamed-session.jsonl");
try {
  writeFileSync(path, [
    { type: "session", version: 3, id: "native-session-id", cwd: "/work/quantum" },
    message("q1", null, "user", `${title}\n\n  Full title remains searchable.`),
    message("a1", "q1", "assistant", "First answer"),
    message("old", "a1", "user", "Abandoned branch"),
    message("q2", "a1", "user", "Selected branch"),
    { type: "message", id: "think", parentId: "q2", message: { role: "assistant", content: [{ type: "thinking", thinking: "Reasoning" }] } },
    { type: "message", id: "tool", parentId: "think", message: { role: "toolResult", toolName: "bash", content: [{ type: "text", text: "Calculation finished" }] } },
    message("a2", "tool", "assistant", "Latest answer"),
  ].map(line).join(""));
  appendFileSync(path, "malformed JSON\n");
  let listed = run("--list");
  assert.equal(listed.threads[0].name, `${(`${title} Full title remains searchable.`).slice(0, 159)}…`);
  assert.equal(listed.threads[0].threadId, path);
  assert.equal(listed.threads[0].cwd, "/work/quantum");
  const inspected = run("--inspect", path);
  const tail = run("--read", path, "--tail", "--limit", 2);
  assert.deepEqual(tail.entries.map((e) => e.kind), ["tool", "assistant"]);
  assert.equal(tail.hasOlder, true);
  assert.equal(tail.through, inspected.through);
  const earlier = run("--read", path, "--before", tail.olderCursor, "--through", tail.through);
  assert.deepEqual(earlier.entries.map((e) => e.kind), ["user", "assistant", "user", "thinking"]);
  assert(!earlier.entries.some((e) => e.text === "Abandoned branch"));
  assert(earlier.entries.every((e) => e.seq < tail.olderCursor));
  assert.equal(earlier.hasOlder, false);
  appendFileSync(path, line(message("q3", "a2", "user", "New live prompt")));
  assert(!run("--read", path, "--through", inspected.through).entries.some((e) => e.text === "New live prompt"));
  assert.equal(run("--read", path).entries.at(-1).text, "New live prompt");
  appendFileSync(path, line({ type: "session_info", id: "name1", parentId: "q3", name: "Custom full session name" }));
  assert.equal(run("--list").threads[0].name, "Custom full session name");
  appendFileSync(path, line({ type: "session_info", id: "name2", parentId: "name1", name: "" }));
  assert.equal(run("--list").threads[0].name, `${(`${title} Full title remains searchable.`).slice(0, 159)}…`);

  const outside = join(root, "outside.jsonl");
  writeFileSync(outside, line({ type: "session", id: "outside", cwd: "/outside" }));
  symlinkSync(outside, join(sessions, "escaped.jsonl"));
  assert.equal(run("--read", outside).ok, false);
  assert.equal(run("--inspect", join(sessions, "escaped.jsonl")).ok, false);
  assert.equal(run("--list").threads.length, 1);
  assert.equal(run("--list", "--cursor", "not-a-cursor").ok, false);

  const older = join(sessions, "older.jsonl");
  writeFileSync(older, [
    { type: "session", id: "older", cwd: "/old" },
    message("u", null, "user", "An older session"),
  ].map(line).join(""));
  utimesSync(older, new Date(0), new Date(0));
  const first = run("--list", "--limit", 1);
  assert.equal(first.threads[0].threadId, path);
  assert.equal(first.hasMore, true);
  const second = run("--list", "--limit", 1, "--cursor", first.nextCursor);
  assert.equal(second.threads[0].threadId, older);
  assert.equal(second.hasMore, false);

  // Cross the reverse reader's block boundary with a large Unicode message.
  appendFileSync(path, line(message("big", "name2", "assistant", "ΔE".repeat(200_000))));
  const bounded = run("--read", path, "--bytes", 1024);
  assert.equal(bounded.entries.at(-1).kind, "assistant");
  assert.equal(bounded.hasOlder, true);
  assert(Buffer.byteLength(JSON.stringify(bounded.entries)) <= 1024);
  // The hub names a Pi-family build's own directories with --sessions-dir,
  // which wins over the environment; with neither, only Pi's own is read.
  const bare = { ...process.env, HOME: root, PI_THREADS_SESSION_DIRS: "", PI_CODING_AGENT_DIR: "", PI_CODING_AGENT_SESSION_DIR: "" };
  const listWith = (env, ...args) => JSON.parse(execFileSync("python3", [script, ...args, "--list"], { env, encoding: "utf8" }));
  assert.equal(listWith({ ...bare, PI_THREADS_SESSION_DIRS: join(root, "elsewhere") }, "--sessions-dir", sessions).threads.length, 2);
  assert.equal(listWith(bare).threads.length, 0);
  console.log("Pi history: names, renamed sessions, selected branches, paging, snapshot bounds, byte budgets, session directories, and path validation passed.");
} finally {
  rmSync(root, { recursive: true, force: true });
}
