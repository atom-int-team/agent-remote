// Renewal must not flood the queue. Regression test for 2026-08-19.
//
// What happened, from the live hub's log:
//
//   [lab] allocation expires in 14 min — rebuilding
//   [lab] submitted job 29298786
//   [lab] tunnel to cnode21 closed code=255 remote port forwarding failed for listen port 8788
//   [lab] renewal failed: ssh tunnel to alice@cnode21 exited
//   … repeated once a minute, thirteen more times
//
// Two independent defects, and both are covered here:
//
//   1. Renewal overlaps the old and new allocations on purpose, so the user
//      never waits in the queue at the seam. Slurm put the replacement on the
//      SAME node, where the outgoing tunnel still held the reverse-forwarded
//      control port; ExitOnForwardFailure=yes then killed the new tunnel.
//   2. The supervisor retried every 60 s and nothing cancelled the allocation
//      each failed attempt had already submitted. One tunnel error became
//      fifteen queued jobs.
//
//   node test/renewal-safety.mjs        (no hub, no cluster)
import { egressForwards, handoverNeedsGap } from "../packages/hub/dist/hosts/host.js";
import { adoptableJob, jobById } from "../packages/hub/dist/hosts/slurm-runner.js";
import { renewBackoffMs } from "../packages/hub/dist/session-registry.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const deps = (over = {}) => ({
  llmProxyPort: 8787,
  idleTimeoutMinutes: 120,
  llmProxyEnabled: false,
  stateDir: "/tmp/nowhere",
  controlPort: 8788,
  controlEnabled: true,
  log: () => {},
  ...over,
});

// ---- the same-node handover ------------------------------------------------
console.log("\nHANDOVER");
{
  // The live case: lab has llm.proxy = false, so the control forward is the only
  // one — and the first this host ever carried. Phase 2 is what exposed this.
  check("same node + a forward → the old tunnel must go first",
    handoverNeedsGap("cnode21", "cnode21", deps()) === true);

  check("a different node keeps the overlap",
    handoverNeedsGap("cnode21", "cnode07", deps()) === false);

  // Before phase 2 this host asked for no -R at all, which is exactly why
  // renewal had worked here for months.
  check("same node but nothing forwarded → nothing to collide, keep the overlap",
    handoverNeedsGap("cnode21", "cnode21", deps({ controlEnabled: false })) === false,
    `${egressForwards(deps({ controlEnabled: false })).length} forward(s)`);

  check("the llm forward alone collides just as well",
    handoverNeedsGap("cnode21", "cnode21", deps({ controlEnabled: false, llmProxyEnabled: true })) === true);

  // A first `ensure()` has no previous node; there is nothing to close.
  check("no previous allocation → no gap needed", handoverNeedsGap(undefined, "cnode21", deps()) === false);
  check("reverse transport shares login-node ports even on different compute nodes",
    handoverNeedsGap("cnode21", "cnode07", deps(), "reverse") === true);
  check("reverse transport with no service forwards keeps overlap",
    handoverNeedsGap("cnode21", "cnode07", deps({ controlEnabled: false }), "reverse") === false);
}

// ---- the retry storm -------------------------------------------------------
console.log("\nBACKOFF");
{
  const minutes = (n) => renewBackoffMs(n) / 60_000;
  check("the first failure waits 5 min, not 1", minutes(1) === 5, `${minutes(1)} min`);
  check("and it doubles", minutes(2) === 10 && minutes(3) === 20, `${minutes(2)}, ${minutes(3)} min`);
  check("capped at 30 min", minutes(4) === 30 && minutes(9) === 30, `${minutes(4)}, ${minutes(9)} min`);

  // The point of the number: renewal starts renew_before_minutes (15) ahead of
  // walltime. Attempts inside that window should be a handful, not fifteen.
  let elapsed = 0;
  let attempts = 0;
  while (elapsed < 15 * 60_000) {
    attempts++;
    elapsed += renewBackoffMs(attempts);
  }
  check("at most a few attempts inside the 15-minute renewal window", attempts <= 4, `${attempts} attempts`);

  check("a nonsense failure count still yields a sane wait", minutes(0) === 5 && minutes(-3) === 5);
}

// ---- which job did we mean? ------------------------------------------------
// The line that actually caused both floods. `waitForRunning` took a jobId and
// then asked "is there a running job with our name?", which during a renewal is
// always the OUTGOING allocation.
console.log("\nJOB SELECTION");
{
  const rows = [
    { jobId: "100", state: "PENDING", node: "", reason: "Priority" },
    { jobId: "99", state: "RUNNING", node: "cnode21", reason: "None" },
  ];
  check("adopting prefers the running allocation", adoptableJob(rows)?.jobId === "99");
  check("adopting falls back to a pending one", adoptableJob([rows[0]])?.jobId === "100");
  check("adopting an empty queue finds nothing", adoptableJob([]) === undefined);

  // The whole bug in one assertion.
  check("waiting for job 100 must NOT return the running job 99", jobById(rows, "100")?.jobId === "100");
  check("and reports nothing while 100 is not in the queue at all", jobById([rows[1]], "100") === undefined);
  check("it returns 100 whatever state it is in", jobById(rows, "100")?.state === "PENDING");
}

console.log(`\nRESULT: ${failures === 0 ? "PASS" : `${failures} FAILURE(S)`}\n`);
process.exit(failures === 0 ? 0 : 1);
