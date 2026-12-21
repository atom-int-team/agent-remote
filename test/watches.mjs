// Notifications, phase 2: the WatchRegistry.
//
// A watch is a persistent question the hub asks on your behalf, and the whole
// argument for the hub asking rather than a spawned agent is that the hub
// cannot be wrong about what it read. So this file is mostly about being right:
//
//   - `squeue` going quiet is NOT success. It returns nothing once a job leaves
//     the queue, and "gone" does not tell COMPLETED from TIMEOUT from CANCELLED.
//     Reporting a walltime kill as a completion is the failure that would make
//     the whole feature untrustworthy, so it gets three checks — and an array
//     with one timed-out task is not a completed array.
//   - An `squeue` that FAILED is not an empty queue. Reading it as one once
//     reported a running job as "Finished as RUNNING".
//   - Where accounting is down, `sacct` fails. Then the controller's own final
//     state (kept for MinJobAge) is the answer, else the honest one says the
//     final state is unavailable; the host is left alone for a while, not
//     forever, and an empty answer does not condemn it at all.
//   - A watch that has been failing must SAY SO, in the same channel it would
//     have reported success in. Silence is what a watch with nothing to report
//     looks like — this repo has already lost an afternoon to exactly that
//     shape, when a renewal fix removed an error message and left the loop.
//   - It survives a hub restart, or the six-hour job outlives the watch.
//
//   node test/watches.mjs        (no hub, no cluster, no ssh)
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WatchRegistry } from "../packages/hub/dist/watches.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const state = mkdtempSync(join(tmpdir(), "ma-watches-"));

const config = (over = {}) => ({
  stateDir: state,
  hosts: {
    lab: { name: "lab", runner: "slurm", sshAlias: "lab" },
    here: { name: "here", runner: "local", sshAlias: "" },
  },
  watches: {
    enabled: true,
    minIntervalSeconds: 60,
    defaultIntervalSeconds: 120,
    maxHours: 48,
    maxLive: 32,
    maxPerSession: 8,
    outputBytes: 2048,
    failuresBeforeAlarm: 3,
    ...over,
  },
});

/** Only what the WatchRegistry asks a session registry for. */
function fakeRegistry(sessions = new Map()) {
  return {
    sessions,
    get: (id) => sessions.get(id),
    isSettled: (id) => sessions.get(id)?.settled === true,
    isBusy: (id) => sessions.get(id)?.busy === true,
    async codexStatus(_host, threadId) {
      return this.codex?.[threadId] ?? { state: "working", lastMessage: "", modified: 0 };
    },
  };
}

/** Records what was delivered where, instead of delivering it. */
function fakeNotifier(webhook = true) {
  return {
    sent: [],
    webhookConfigured: webhook,
    // Phase 3 widened the guard from "is a URL set" to "can we reach them":
    // a subscribed phone is a sink even with no webhook_url configured.
    canReachUser: webhook,
    async deliver(notification, sink) {
      this.sent.push({ ...notification, sink });
    },
  };
}

/** A scripted `ssh`: each command prefix maps to a reply, and calls are logged. */
function fakeExec(script) {
  const calls = [];
  const exec = async (alias, command) => {
    calls.push({ alias, command });
    for (const [needle, reply] of script) {
      if (command.includes(needle)) return typeof reply === "function" ? reply(calls) : reply;
    }
    return { code: 0, stdout: "", stderr: "" };
  };
  exec.calls = calls;
  return exec;
}

const ok = (stdout) => ({ code: 0, stdout, stderr: "" });
/** What squeue -j says for a job the controller no longer holds (Slurm 20.11 and 25.11 alike). */
const purged = { code: 1, stdout: "", stderr: "slurm_load_jobs error: Invalid job id specified\n" };
/** What sacct says on a cluster whose slurmdbd is down — lab's state as of 2026-10-11. */
const dbDown = { code: 1, stdout: "", stderr: "sacct: error: Sending PersistInit msg: Connection refused\nsacct: error: Problem talking to the database: Connection refused\n" };

/** Force a poll now rather than waiting out a real interval. */
async function pollNow(watches, id) {
  const watch = watches.get(id);
  if (watch) watch.nextPollAt = 0;
  await watches.tick();
}

// ---- 1. a job through completion --------------------------------------------
console.log("\nSLURM — THE HAPPY PATH");
{
  let phase = "PLACING";
  const notifier = fakeNotifier();
  // As squeue prints them with SLURM_TIME_FORMAT=%s: a pending job's expected
  // start once the scheduler has placed it, and its reason in parentheses; a
  // running job's actual start, and its node bare.
  const expected = Math.floor(Date.now() / 1000) + 3600;
  const queue = {
    PLACING: "8213|PENDING|0:00|N/A|(Priority)",
    PENDING: `8213|PENDING|0:00|${expected}|(Resources)`,
    RUNNING: `8213|RUNNING|3:12|${expected - 7200}|gpu-k40-03`,
  };
  const exec = fakeExec([
    // Once the controller has forgotten the job, squeue says so on stderr and exits 1.
    ["squeue", () => (phase === "gone" ? purged : ok(queue[phase]))],
    ["sacct", () => ok("8213|COMPLETED|0:0")],
  ]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "8213" }, sink: "phone", sessionId: "s1" });

  await pollNow(watches, w.id);
  check("a job not yet placed has no start time", watches.get(w.id)?.startsAt === undefined && watches.get(w.id)?.lastResult === "PENDING (Priority)", watches.get(w.id)?.lastResult);
  phase = "PENDING";
  await pollNow(watches, w.id);
  check("PENDING does not fire", notifier.sent.length === 0, `${notifier.sent.length} sent`);
  check("and reads as its reason, without doubled parentheses or a 0:00 runtime", watches.get(w.id)?.lastResult === "PENDING (Resources)", watches.get(w.id)?.lastResult);
  check("with when Slurm expects it to start", watches.get(w.id)?.startsAt === expected * 1000, String(watches.get(w.id)?.startsAt));
  phase = "RUNNING";
  await pollNow(watches, w.id);
  check("RUNNING does not fire", notifier.sent.length === 0, `${notifier.sent.length} sent`);
  check("and says where it runs and for how long", watches.get(w.id)?.lastResult === "RUNNING on gpu-k40-03 after 3:12", watches.get(w.id)?.lastResult);
  check("and no longer when it might start", watches.get(w.id)?.startsAt === undefined, String(watches.get(w.id)?.startsAt));

  phase = "gone";
  await pollNow(watches, w.id);
  check("leaving the queue fires", notifier.sent.length === 1, `${notifier.sent.length} sent`);
  check("with the state from sacct, not from the silence", notifier.sent[0]?.title?.includes("COMPLETED"), notifier.sent[0]?.title);
	check("a one-shot watch moves to history", watches.get(w.id)?.status === "fired");
	check("retaining its file on disk", existsSync(join(state, "watches", `${w.id}.json`)));
}

// ---- 2. the failure that would make it untrustworthy -------------------------
console.log("\nSLURM — GONE IS NOT COMPLETED");
{
  const notifier = fakeNotifier();
  const exec = fakeExec([
    ["squeue", purged],
    ["sacct", ok("9001|TIMEOUT|1:0")],
  ]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "9001" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, w.id);
  check("a walltime kill is reported as TIMEOUT", notifier.sent[0]?.title?.includes("TIMEOUT"), notifier.sent[0]?.title);
  check("and never as done-and-fine", !/COMPLETED/.test(notifier.sent[0]?.body ?? ""), notifier.sent[0]?.body);
}
{
  const notifier = fakeNotifier();
  const exec = fakeExec([["squeue", purged], ["sacct", ok("9002|CANCELLED by 1000|0:15")]]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "9002" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, w.id);
  check("a scancel is reported as CANCELLED", notifier.sent[0]?.title?.includes("CANCELLED"), notifier.sent[0]?.title);
}

// ---- 3. clusters with accounting down -----------------------------------------
console.log("\nSLURM — NO ACCOUNTING");
{
  const notifier = fakeNotifier();
  const exec = fakeExec([["squeue", ok("123|COMPLETED|4:16||node")], ["sacct", dbDown]]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "123" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, w.id);
  check("a confirmed single-job completion needs only the controller lookup", exec.calls.length === 1 && exec.calls[0].command.includes("squeue"));
  check("the final result includes the runtime", notifier.sent[0]?.body === "Finished as COMPLETED after 4:16.", notifier.sent[0]?.body);
}
{
  // lab: the controller still holds the final state for MinJobAge after the
  // job ends, and that is the real answer even with slurmdbd down.
  const notifier = fakeNotifier();
  const exec = fakeExec([["squeue", ok("29310728|FAILED|1:02|1791657000|cnode04")], ["sacct", dbDown]]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "29310728" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, w.id);
  check("squeue -t all is asked, so a finished job is still visible", exec.calls.some((c) => /squeue -h -t all/.test(c.command)), exec.calls[0]?.command);
  check("the controller's final state is reported", notifier.sent[0]?.title?.endsWith(": FAILED"), notifier.sent[0]?.title);
  check("not GONE", !/GONE/.test(notifier.sent[0]?.title ?? ""), notifier.sent[0]?.body);
}
{
  let clock = Date.now();
  const notifier = fakeNotifier();
  const exec = fakeExec([["squeue", purged], ["sacct", dbDown]]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec, now: () => clock });
  const a = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "1" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, a.id);
  check("with neither answering, it says the final state is unavailable", /unavailable/.test(notifier.sent[0]?.body ?? ""), notifier.sent[0]?.body);
  check("rather than claiming success", !/COMPLETED/.test(notifier.sent[0]?.body ?? ""));
  check("and names why, instead of guessing accounting is off", /Connection refused/.test(notifier.sent[0]?.body ?? ""), notifier.sent[0]?.body);

  const sacctCalls = () => exec.calls.filter((c) => c.command.includes("sacct")).length;
  const before = sacctCalls();
  const b = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "2" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, b.id);
  check("a failed sacct is not asked again straight away", sacctCalls() === before, `${sacctCalls() - before} extra calls`);
  clock += 16 * 60_000;
  const c = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "3" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, c.id);
  check("but is asked again later, in case the database came back", sacctCalls() === before + 1, `${sacctCalls() - before} extra calls`);
}
{
  // Astra's reproduction: one empty answer must not hide a later job's FAILED.
  let answers = 0;
  const notifier = fakeNotifier();
  const exec = fakeExec([["squeue", purged], ["sacct", () => ok(++answers === 1 ? "" : "112548|FAILED|1:0")]]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const a = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "112547" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, a.id);
  const b = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "112548" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, b.id);
  check("an empty sacct does not condemn the host", notifier.sent[1]?.title?.endsWith(": FAILED"), notifier.sent[1]?.title);
}

// ---- 3b. a controller that did not answer ------------------------------------
console.log("\nSLURM — A FAILED SQUEUE IS NOT AN EMPTY QUEUE");
{
  const notifier = fakeNotifier();
  const exec = fakeExec([
    ["squeue", { code: 1, stdout: "", stderr: "slurm_load_jobs error: Socket timed out on send/recv operation\n" }],
    ["sacct", ok("112548|RUNNING|0:0")],
  ]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "112548" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, w.id);
  check("a running job is not reported finished", notifier.sent.length === 0, notifier.sent[0]?.body);
  check("the poll counts as failed, with the controller's reason", /Socket timed out/.test(watches.get(w.id)?.lastError ?? ""), watches.get(w.id)?.lastError);
  check("and accounting is not consulted on its behalf", !exec.calls.some((c) => c.command.includes("sacct")));
  check("the watch keeps going", watches.get(w.id)?.status === "active", watches.get(w.id)?.status);
  watches.cancel(w.id);
}
{
  // squeue answered and no longer has it: a RUNNING accounting row is stale.
  const notifier = fakeNotifier();
  const exec = fakeExec([["squeue", purged], ["sacct", ok("777|RUNNING|0:0")]]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "777" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, w.id);
  check("a stale RUNNING record never reads as finished-as-RUNNING", !/Finished as RUNNING/.test(notifier.sent[0]?.body ?? "") && notifier.sent[0]?.title?.endsWith(": GONE"), `${notifier.sent[0]?.title} — ${notifier.sent[0]?.body}`);
}
{
  // squeue answered, then the connection dropped before sacct could.
  let sshDown = true;
  const notifier = fakeNotifier();
  const exec = fakeExec([
    ["squeue", purged],
    ["sacct", () => (sshDown ? { code: 255, stdout: "", stderr: "ssh: connect to host mycluster port 22: Connection timed out\n" } : ok("112548|FAILED|1:0"))],
  ]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "112548" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, w.id);
  check("ssh failing at the sacct step is a failed poll, not a final answer", notifier.sent.length === 0 && watches.get(w.id)?.status === "active", notifier.sent[0]?.body);
  check("with ssh's reason", /Connection timed out/.test(watches.get(w.id)?.lastError ?? ""), watches.get(w.id)?.lastError);
  sshDown = false;
  await pollNow(watches, w.id);
  check("and the retry gets the real outcome, accounting not written off", notifier.sent[0]?.title?.endsWith(": FAILED"), notifier.sent[0]?.title);
}
{
  const notifier = fakeNotifier();
  const exec = fakeExec([["squeue", purged], ["sacct", { code: 127, stdout: "", stderr: "bash: sacct: command not found\n" }]]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "41" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, w.id);
  check("a cluster with no sacct at all answers unavailable", /unavailable.*command not found/.test(notifier.sent[0]?.body ?? ""), notifier.sent[0]?.body);
}
{
  const notifier = fakeNotifier();
  const exec = fakeExec([["squeue", purged], ["sacct", ok("31|OUT_OF_MEMORY|0:125")]]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "31" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, w.id);
  check("sacct is asked in parsable form", exec.calls.some((c) => /sacct .* -P /.test(c.command)), exec.calls.find((c) => c.command.includes("sacct"))?.command);
  check("so a long state name arrives whole", notifier.sent[0]?.title?.endsWith(": OUT_OF_MEMORY"), notifier.sent[0]?.title);
}

// ---- 3c. arrays ---------------------------------------------------------------
console.log("\nSLURM — AN ARRAY IS EVERY TASK");
{
  // Job 112500 on 2026-10-11: one endpoint converged, the other hit its walltime.
  const notifier = fakeNotifier();
  const exec = fakeExec([["squeue", purged], ["sacct", ok("112500_0|COMPLETED|0:0\n112500_1|TIMEOUT|0:0\n")]]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "112500" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, w.id);
  check("a timed-out task makes the array TIMEOUT, not COMPLETED", notifier.sent[0]?.title?.endsWith(": TIMEOUT"), notifier.sent[0]?.title);
  check("with the tally", /1 COMPLETED, 1 TIMEOUT/.test(notifier.sent[0]?.body ?? ""), notifier.sent[0]?.body);
  check("naming the task that did not complete", /112500_1 TIMEOUT/.test(notifier.sent[0]?.body ?? ""), notifier.sent[0]?.body);
}
{
  const notifier = fakeNotifier();
  const exec = fakeExec([["squeue", ok("4242_7|RUNNING|12:00|1791657000|node3\n4242_[8-11%2]|PENDING|0:00|N/A|(JobArrayTaskLimit)\n4242_6|COMPLETED|11:00|1791656000|node2\n")]]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "4242" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, w.id);
  check("an array with a running task is not done", notifier.sent.length === 0, notifier.sent[0]?.body);
  check("and reads as its running task, then the tally", watches.get(w.id)?.lastResult === "RUNNING on node3 after 12:00 — array: 1 RUNNING, 4 PENDING, 1 COMPLETED", watches.get(w.id)?.lastResult);
  watches.cancel(w.id);
}
{
  // Without accounting, a task that failed early has left squeue by the time
  // the last one ends. The watch saw it fail and must still say so.
  let phase = 0;
  const notifier = fakeNotifier();
  const exec = fakeExec([
    ["squeue", () => ok(phase === 0 ? "500_0|FAILED|0:30|1791657000|cnode04\n500_1|RUNNING|5:00|1791657000|cnode05\n" : "500_1|COMPLETED|9:00|1791657000|cnode05\n")],
    ["sacct", dbDown],
  ]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "500" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, w.id);
  phase = 1;
  await pollNow(watches, w.id);
  check("a task seen failing earlier still fails the array", notifier.sent[0]?.title?.endsWith(": FAILED"), notifier.sent[0]?.title);
  check("by name", /500_0 FAILED/.test(notifier.sent[0]?.body ?? ""), notifier.sent[0]?.body);
}

// Membership and failures survive controller purging and a hub restart.
for (const pendingRange of [false, true]) {
  let phase = 0;
  const notifier = fakeNotifier();
  const exec = fakeExec([
    ["squeue", () => ok(phase === 0
      ? (pendingRange ? "600_[0-1%2]|PENDING|0:00|N/A|(Priority)" : "600_0|RUNNING|1:00||node1\n600_1|RUNNING|1:00||node2")
      : "600_1|COMPLETED|2:00||node2")],
    ["sacct", dbDown],
  ]);
  let watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "600" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, w.id);
  // Restore exactly the persisted membership, without involving other test watches.
  const persisted = JSON.parse(readFileSync(join(state, "watches", `${w.id}.json`), "utf8"));
  check("known membership is persisted", Object.keys(persisted.slurmTasks).length === 2);
  phase = 1;
  const outcome = await watches.observeSlurm(persisted);
  check(`missing ${pendingRange ? "pending-range" : "running"} task prevents success`, outcome.state === "GONE" && /600_0/.test(outcome.summary), outcome.summary);
  watches.cancel(w.id);
}
{
  let phase = 0;
  const notifier = fakeNotifier();
  const exec = fakeExec([
    ["squeue", () => ok(phase === 0 ? "601_[0-1]|PENDING|0:00||" : "601_1|COMPLETED|1:00||node")],
    ["sacct", ok("601_0|COMPLETED|0:0\n601_1|COMPLETED|0:0")],
  ]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "601" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, w.id); phase = 1; await pollNow(watches, w.id);
  check("accounting resolves previously pending membership without double counting", notifier.sent[0]?.title.endsWith(": COMPLETED") && /2 COMPLETED/.test(notifier.sent[0]?.body), notifier.sent[0]?.body);
}
for (const withFailure of [true, false]) {
  let phase = 0;
  const completed = Array.from({ length: 1000 }, (_, i) => `700_${i}|COMPLETED|1:00||node`).join("\n");
  const exec = fakeExec([
    ["squeue", () => ok(phase === 0
      ? completed + `\n700_1000|${withFailure ? "FAILED" : "COMPLETED"}|1:00||node\n700_1001|RUNNING|1:00||node`
      : "700_1001|COMPLETED|2:00||node")],
    ["sacct", dbDown],
  ]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier: fakeNotifier(), log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "700" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, w.id);
  const persisted = JSON.parse(readFileSync(join(state, "watches", `${w.id}.json`), "utf8"));
  check("large array storage stays bounded and records overflow", Object.keys(persisted.slurmTasks).length === 1000 && persisted.slurmTasksOverflow);
  phase = 1;
  const outcome = await watches.observeSlurm(persisted);
  check("overflow never manufactures complete success", outcome.state === (withFailure ? "FAILED" : "GONE") && /incomplete/.test(outcome.summary), outcome.summary);
  if (withFailure) check("purged overflow failure survives persistence", /700_1000 FAILED/.test(outcome.summary), outcome.summary);
  watches.cancel(w.id);
}
for (const code of [124, 255]) {
  const notifier = fakeNotifier();
  const exec = fakeExec([
    ["squeue", ok("800|COMPLETED|1:00||node")],
    ["sacct", { code, stdout: "", stderr: "accounting connection timed out" }],
  ]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "800" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, w.id);
  check(`accounting exception ${code} preserves controller completion`, notifier.sent[0]?.title.endsWith(": COMPLETED") && watches.get(w.id)?.failures === 0, notifier.sent[0]?.body);
}

// ---- 4. the flexibility valve ------------------------------------------------
console.log("\nCOMMAND");
{
  let code = 0;
  const notifier = fakeNotifier();
  const exec = fakeExec([["my-job", () => ({ code, stdout: code ? "boom\n" : "fine\n", stderr: "" })]]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "command", host: "lab", spec: { command: "my-job --status" }, sink: "phone", sessionId: "s1" });

  await pollNow(watches, w.id);
  check("the first poll is a baseline, not news", notifier.sent.length === 0, `${notifier.sent.length} sent`);
  await pollNow(watches, w.id);
  check("an unchanged exit code stays quiet", notifier.sent.length === 0, `${notifier.sent.length} sent`);
  code = 1;
  await pollNow(watches, w.id);
  check("a changed one fires", notifier.sent.length === 1, `${notifier.sent.length} sent`);
  check("and says what changed", /exit:0 → exit:1/.test(notifier.sent[0]?.body ?? ""), notifier.sent[0]?.body);
}
{
  const notifier = fakeNotifier();
  const exec = fakeExec([["tail", ok("step 4\nstep 5\nCONVERGED\n")]]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({
    kind: "command",
    host: "lab",
    spec: { command: "tail -5 run.log", match: "CONVERGED" },
    sink: "phone",
    sessionId: "s1",
  });
  await pollNow(watches, w.id);
  check("a regex match fires on the first look", notifier.sent.length === 1, `${notifier.sent.length} sent`);
  check("and quotes what matched", /CONVERGED/.test(notifier.sent[0]?.body ?? ""), notifier.sent[0]?.body);
}

// ---- 5. the risk with the most evidence behind it ----------------------------
console.log("\nHEALTH");
{
  let broken = true;
  const notifier = fakeNotifier();
  const exec = fakeExec([
    ["squeue", () => (broken ? { code: 255, stdout: "", stderr: "ssh: connect to host lab port 22: No route to host" } : ok("5|RUNNING|0:10||node1"))],
  ]);
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(), notifier, log: () => {}, exec });
  const w = watches.create({ kind: "slurm_job", host: "lab", spec: { jobId: "5" }, sink: "phone", sessionId: "s1" });

  await pollNow(watches, w.id);
  await pollNow(watches, w.id);
  check("one failure is not worth reporting", notifier.sent.length === 0, `${notifier.sent.length} sent`);
  await pollNow(watches, w.id);
  check("a run of them is", notifier.sent.length === 1, `${notifier.sent.length} sent`);
  check("in the same channel success would have used", notifier.sent[0]?.event === "watch_failing", notifier.sent[0]?.event);
  check("naming the reason", /No route to host/.test(notifier.sent[0]?.body ?? ""), notifier.sent[0]?.body);

  await pollNow(watches, w.id);
  check("and it is said once, not once per poll", notifier.sent.length === 1, `${notifier.sent.length} sent`);
  check("watch_list reports it as failing", watches.list()[0]?.alarmed === true);

  broken = false;
  await pollNow(watches, w.id);
  check("recovery is said out loud too", notifier.sent[1]?.event === "watch_recovered", notifier.sent[1]?.event);
  check("and the watch keeps going", watches.get(w.id) !== undefined);
}

// ---- 6. sessions ------------------------------------------------------------
console.log("\nSESSION");
{
  const target = {
    meta: { sessionId: "child", title: "the child" },
    seq: 4,
    state: "running",
    settled: false,
    busy: true,
    async replay() {
      return [
        {
          type: "event",
          sessionId: "child",
          seq: 9,
          event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "412 atoms renumbered." }] } },
        },
      ];
    },
  };
  const sessions = new Map([["child", target], ["parent", { meta: { sessionId: "parent" }, seq: 1 }]]);
  const notifier = fakeNotifier();
  const watches = new WatchRegistry({ config: config(), registry: fakeRegistry(sessions), notifier, log: () => {}, exec: fakeExec([]) });
  const w = watches.create({ kind: "session", spec: { sessionId: "child" }, sink: "session:parent", sessionId: "parent" });

  check("a session watch is not floored to the ssh interval", w.intervalSeconds < 60, `${w.intervalSeconds}s`);
  await pollNow(watches, w.id);
  check("a working child does not wake anyone", notifier.sent.length === 0, `${notifier.sent.length} sent`);

  target.settled = true;
  target.busy = false;
  await pollNow(watches, w.id);
  check("a finished one does", notifier.sent.length === 1, `${notifier.sent.length} sent`);
  check("into the parent, as a wake-up", notifier.sent[0]?.sink?.sessionId === "parent", JSON.stringify(notifier.sent[0]?.sink));
  check("quoting what it said", /412 atoms/.test(notifier.sent[0]?.body ?? ""), notifier.sent[0]?.body);
}
{
  // Closing a parent leaves its children running, so a watch can outlive its sink.
  const sessions = new Map([["child", { meta: { sessionId: "child" }, seq: 1 }], ["parent", { meta: { sessionId: "parent" }, seq: 1 }]]);
  const registry = fakeRegistry(sessions);
  const notifier = fakeNotifier();
  const watches = new WatchRegistry({ config: config(), registry, notifier, log: () => {}, exec: fakeExec([]) });
  const w = watches.create({ kind: "session", spec: { sessionId: "child" }, sink: "session:parent", sessionId: "parent" });
  sessions.delete("parent");
  await watches.tick();
  check("a watch whose session sink is gone is dropped", watches.get(w.id) === undefined);
}

// ---- 7. codex threads --------------------------------------------------------
console.log("\nCODEX THREAD");
{
  const registry = fakeRegistry();
  registry.codex = { t1: { state: "working", lastMessage: "editing", modified: 1 } };
  const notifier = fakeNotifier();
  const watches = new WatchRegistry({ config: config(), registry, notifier, log: () => {}, exec: fakeExec([]) });
  const w = watches.create({ kind: "codex_thread", host: "lab", spec: { threadId: "t1" }, sink: "phone", sessionId: "s1" });
  await pollNow(watches, w.id);
  check("a working thread does not fire", notifier.sent.length === 0, `${notifier.sent.length} sent`);

  registry.codex.t1 = { state: "complete", lastMessage: "Wrote the report.", modified: 2 };
  await pollNow(watches, w.id);
  check("task_complete does", notifier.sent.length === 1, `${notifier.sent.length} sent`);
  check("with the final message as the body", notifier.sent[0]?.body === "Wrote the report.", notifier.sent[0]?.body);
}

// ---- 8. refusals -------------------------------------------------------------
console.log("\nREFUSALS");
{
  const notifier = fakeNotifier();
  const registry = fakeRegistry(new Map([["s1", { meta: { sessionId: "s1" }, seq: 1 }]]));
  const watches = new WatchRegistry({ config: config(), registry, notifier, log: () => {}, exec: fakeExec([]) });
  const refused = (input) => {
    try {
      watches.create(input);
      return "";
    } catch (err) {
      return err.message;
    }
  };

  check("a slurm watch with no job is refused", /jobId or a jobName/.test(refused({ kind: "slurm_job", host: "lab", spec: {} })));
  check("a bad job id is refused", /not a Slurm job id/.test(refused({ kind: "slurm_job", host: "lab", spec: { jobId: "; rm -rf /" } })));
  check(
    "a bad regex is refused at create, not once a minute for two days",
    /valid regular expression/.test(refused({ kind: "command", host: "lab", spec: { command: "x", match: "([" } })),
  );
  check("a local host cannot be asked over ssh", /runs locally/.test(refused({ kind: "command", host: "here", spec: { command: "x" } })));
  check("an unknown kind names the ones that exist", /slurm_job/.test(refused({ kind: "vibes", host: "lab", spec: {} })));
  check("a session sink that does not exist is refused", /does not exist/.test(
    refused({ kind: "command", host: "lab", spec: { command: "x" }, sink: "session:ghost" }),
  ));
  check("an unparseable sink is refused", /not one of/.test(refused({ kind: "command", host: "lab", spec: { command: "x" }, sink: "carrier pigeon" })));

  // The interval floor exists because a poll costs a shell on a login node.
  const floored = watches.create({ kind: "command", host: "lab", spec: { command: "x" }, intervalSeconds: 1, sink: "phone", sessionId: "s1" });
  check("an interval below the floor is raised to it", floored.intervalSeconds === 60, `${floored.intervalSeconds}s`);

  const capped = new WatchRegistry({
    config: config({ maxPerSession: 1 }),
    registry,
    notifier,
    log: () => {},
    exec: fakeExec([]),
  });
  capped.create({ kind: "command", host: "lab", spec: { command: "a" }, sink: "phone", sessionId: "s9" });
  let quota = "";
  try {
    capped.create({ kind: "command", host: "lab", spec: { command: "b" }, sink: "phone", sessionId: "s9" });
  } catch (err) {
    quota = err.message;
  }
  check("the per-session quota says what to do about it", /watch_cancel/.test(quota), quota);

  const noWebhook = new WatchRegistry({ config: config(), registry, notifier: fakeNotifier(false), log: () => {}, exec: fakeExec([]) });
  let sinkless = "";
  try {
    noWebhook.create({ kind: "command", host: "lab", spec: { command: "x" }, sink: "phone", sessionId: "s1" });
  } catch (err) {
    sinkless = err.message;
  }
  check("a phone sink with no webhook_url is refused, not swallowed", /webhook_url/.test(sinkless), sinkless);
}

// ---- 9. surviving a restart, and eventually expiring -------------------------
console.log("\nDURABILITY");
{
  const dir = mkdtempSync(join(tmpdir(), "ma-watches-restart-"));
  const cfg = { ...config(), stateDir: dir };
  const registry = fakeRegistry();
  const first = new WatchRegistry({ config: cfg, registry, notifier: fakeNotifier(), log: () => {}, exec: fakeExec([]) });
  const w = first.create({ kind: "slurm_job", host: "lab", spec: { jobId: "8213" }, sink: "phone", sessionId: "s1" });
  first.stop();

  // A six-hour job outlives a hub restart, so the watch has to as well.
  const second = new WatchRegistry({ config: cfg, registry, notifier: fakeNotifier(), log: () => {}, exec: fakeExec([]) });
  check("a watch survives a hub restart", second.get(w.id)?.spec.jobId === "8213");
  check("and is not polled the instant it comes back", second.get(w.id)?.nextPollAt > Date.now());

  const notifier = fakeNotifier();
  const expiring = new WatchRegistry({ config: { ...cfg, watches: { ...cfg.watches, maxHours: 0 } }, registry, notifier, log: () => {}, exec: fakeExec([]) });
  const e = expiring.create({ kind: "slurm_job", host: "lab", spec: { jobId: "7" }, sink: "phone", sessionId: "s1" });
  await expiring.tick();
  check("expiry is announced rather than silent", notifier.sent[0]?.event === "watch_expired", notifier.sent[0]?.event);
	check("and expiry is visible in history", expiring.get(e.id)?.status === "expired");
	check("retaining expiry on disk", readdirSync(join(dir, "watches")).includes(`${e.id}.json`));
  rmSync(dir, { recursive: true, force: true });
}

rmSync(state, { recursive: true, force: true });
console.log(`\nRESULT: ${failures ? `${failures} FAILURE(S)` : "PASS"}\n`);
process.exit(failures ? 1 : 0);
