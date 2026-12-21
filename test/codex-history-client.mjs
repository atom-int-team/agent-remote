// Pure phone-side history state: bounded page merging and transcript prepends.
import { build } from "esbuild";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const buildDir = mkdtempSync(join(tmpdir(), "ma-history-client-"));
const out = join(buildDir, "history.mjs");
const transcriptOut = join(buildDir, "transcript.mjs");
await Promise.all([build({
  entryPoints: ["packages/client/src/codex-history.ts"],
  outfile: out,
  format: "esm",
  bundle: true,
  logLevel: "silent",
}), build({
  entryPoints: ["packages/client/src/render/transcript.ts"],
  outfile: transcriptOut,
  format: "esm",
  bundle: true,
  logLevel: "silent",
})]);
const { emptyHistoryPage, isCurrentRequest, mergeHistoryThreads, prependHistoryEntries } = await import(out);
const { Transcript } = await import(transcriptOut);

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};
const thread = (host, id, name = id) => ({ host, threadId: id, name, cwd: "/work", bytes: 1, modified: 1 });

console.log("\nHOST PAGES");
{
  const lab = emptyHistoryPage();
  const site2 = emptyHistoryPage();
  lab.threads = mergeHistoryThreads(lab.threads, [thread("lab", "a"), thread("lab", "b")]);
  site2.threads = mergeHistoryThreads(site2.threads, [thread("site2", "a")]);
  check("the same thread id on different clusters stays independent", lab.threads.length === 2 && site2.threads.length === 1);

  lab.threads = mergeHistoryThreads(lab.threads, [thread("lab", "b", "updated"), thread("lab", "c")]);
  check("Show more deduplicates by host and thread", lab.threads.length === 3);
  check("a refreshed row replaces its older metadata", lab.threads.find((t) => t.threadId === "b")?.name === "updated");
  const mixed = mergeHistoryThreads(lab.threads, [{ ...thread("lab", "a"), agent: "pi" }]);
  check("different agents on one host cannot overwrite matching thread ids", mixed.length === 4);
}

console.log("\nREQUESTS");
check("only the latest request may mutate a host page", isCurrentRequest("lab:2", "lab:2") && !isCurrentRequest("lab:2", "lab:1"));

console.log("\nTRANSCRIPT");
{
  const current = [{ seq: 8, kind: "assistant", text: "eight" }, { seq: 9, kind: "user", text: "nine" }];
  const older = [{ seq: 4, kind: "user", text: "four" }, { seq: 8, kind: "assistant", text: "duplicate" }];
  const merged = prependHistoryEntries(current, older);
  check("Load earlier prepends in ordinal order", merged.map((e) => e.seq).join(",") === "4,8,9", merged.map((e) => e.seq).join(","));
  check("the already-rendered version wins a duplicate ordinal", merged.find((e) => e.seq === 8)?.text === "eight");

  const transcript = new Transcript();
  const projected = [
    { seq: 10, kind: "user", text: "question" },
    { seq: 11, kind: "steps", text: "2 steps", from: 11, through: 12, count: 2 },
    { seq: 13, kind: "assistant", text: "answer", ts: 1698430050000 },
  ];
  transcript.setHistory(projected);
  check("saved replies retain their original timestamp", transcript.items.at(-1)?.replyAt === projected.at(-1).ts);
  const summary = transcript.items.find((item) => item.kind === "steps");
  check("Codex work starts as one unloaded step summary", summary?.kind === "steps" && summary.source === "codex" && summary.items === undefined);
  transcript.setStepsLoading(11, 12, "codex");
  transcript.resolveCodexSteps(11, 12, [
    { seq: 11, kind: "thinking", text: "progress" },
    { seq: 12, kind: "tool", text: "shell → result" },
  ]);
  check("a tap resolves both Codex commentary and tool detail", summary?.items?.length === 2, String(summary?.items?.length));
  transcript.setHistory(projected);
  check("loading an older Codex page does not discard opened step detail", transcript.items.find((item) => item.kind === "steps")?.items?.length === 2);
}

console.log("\nLIVE ACTIVITY");
{
  const transcript = new Transcript();
  transcript.apply({ type: "agent_start" });
  check("agent_start immediately renders a working row", transcript.busy && transcript.items.length === 1 && transcript.items[0].kind === "assistant");
  transcript.apply({ type: "message_start", message: { role: "assistant", content: [] } });
  check("real output replaces rather than duplicates the working row", transcript.items.length === 1, String(transcript.items.length));
  transcript.finishActivity();
  check("archive/death clears the busy state", !transcript.busy);
}

console.log(`\nRESULT: ${failures === 0 ? "PASS" : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
