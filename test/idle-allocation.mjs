// An allocation is held while it is USED, not while a session merely exists.
//
// Before this, the supervisor renewed on "any live session on the host", and a
// session outlives the phone being put away — so a host last touched on Friday
// renewed itself through the weekend, and the runner's own idle release was
// undone within seconds by the link's reconnect loop resubmitting.
//
//   node test/idle-allocation.mjs        (no hub, no cluster)
import { allocationEnded, allocationInUse } from "../packages/hub/dist/session-registry.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const NOW = 1_800_000_000_000;
const MIN = 60_000;
const GRACE = 30 * MIN;
const activity = (over = {}) => ({ liveSessions: 1, busySessions: 0, lastActivity: NOW, ...over });

console.log("\nHOLD");
{
  check("an agent mid-turn is never interrupted",
    allocationInUse(activity({ busySessions: 1, lastActivity: NOW - 8 * 60 * MIN }), GRACE, NOW) === true,
    "a long tool call is exactly when a handover matters");

  check("someone who typed a minute ago is still here",
    allocationInUse(activity({ lastActivity: NOW - MIN }), GRACE, NOW) === true);

  check("the grace boundary itself holds",
    allocationInUse(activity({ lastActivity: NOW - GRACE }), GRACE, NOW) === true);

  check("several sessions, one of them recent",
    allocationInUse(activity({ liveSessions: 3, lastActivity: NOW - 2 * MIN }), GRACE, NOW) === true);
}

console.log("\nLET GO");
{
  check("idle past the grace window lapses",
    allocationInUse(activity({ lastActivity: NOW - (GRACE + MIN) }), GRACE, NOW) === false);

  check("a session left open overnight lapses",
    allocationInUse(activity({ lastActivity: NOW - 14 * 60 * MIN }), GRACE, NOW) === false,
    "the case this whole change is for");

  check("no live sessions at all",
    allocationInUse(activity({ liveSessions: 0, lastActivity: NOW }), GRACE, NOW) === false);

  check("a session that has never produced an event",
    allocationInUse(activity({ lastActivity: 0 }), GRACE, NOW) === false);
}

// ── an allocation that ends is not nine crashes ─────────────────────────────
//
// When an allocation goes, every child on it exits at once. Read as deaths,
// one walltime the hub had itself chosen to let lapse became nine "died"
// notifications and nine sessions in History.
const lab = (over = {}) => ({ expiresAt: NOW + 10_000, ...over });
const idleRelease = { releasing: "runner released the allocation (idle)", expiresAt: null };

console.log("\nENDED, NOT DIED");
{
  check("SIGTERM at walltime is the allocation ending",
    allocationEnded({ code: 143, busy: false }, lab(), NOW) === "the allocation reached its time limit");
  check("however the child reports the signal",
    allocationEnded({ code: -15, busy: false }, lab(), NOW) !== undefined);
  check("including just after the runner's own clock ran out",
    allocationEnded({ code: 143, busy: false }, lab({ expiresAt: NOW - MIN }), NOW) !== undefined);
  check("an announced idle release explains any exit",
    allocationEnded({ code: 0, busy: false }, idleRelease, NOW) === idleRelease.releasing);
}

console.log("\nSTILL NEWS");
{
  check("a crash near walltime is still a crash",
    allocationEnded({ code: 137, busy: false }, lab(), NOW) === undefined, "137 is the OOM killer");
  check("SIGTERM with hours to go is someone else's doing",
    allocationEnded({ code: 143, busy: false }, lab({ expiresAt: NOW + 3 * 60 * MIN }), NOW) === undefined, "scancel, preemption");
  check("a turn cut off mid-way is lost work, whatever took the node",
    allocationEnded({ code: 143, busy: true }, lab(), NOW) === undefined);
  check("even in an idle release",
    allocationEnded({ code: 143, busy: true }, idleRelease, NOW) === undefined);
  check("an unknown walltime explains nothing",
    allocationEnded({ code: 143, busy: false }, { expiresAt: null }, NOW) === undefined);
}

// ── the link half: a drop on an idle host must not rebuild ──────────────────
//
// The decision above is only worth anything if the reconnect loop honours it.
// A dead runner closes the socket, and the loop's whole job is to bring a
// replacement up — which, on an idle host, is the resubmission this change
// exists to stop.
const { RunnerLink } = await import("../packages/hub/dist/runner-link.js");
const { createServer } = await import("node:net");

/** A runner reachable on a real loopback port, whose "allocation" we can kill. */
function fakeRunner(state) {
  const runner = {
    config: { name: "lab", runner: "slurm" },
    async ensure() {
      state.ensures++;
      const server = createServer((sock) => {
        state.serverSocket = sock;
        sock.on("data", () => sock.write(JSON.stringify({ type: "hello", protocol: 2,
          jobId: `job${state.ensures}`, node: "cnode21", expiresAt: null, sessions: [] }) + "\n"));
        sock.on("error", () => {});
      });
      await new Promise((res) => server.listen(0, "127.0.0.1", res));
      state.server = server;
      return { localPort: server.address().port, node: "cnode21", jobId: `job${state.ensures}`, expiresAt: null };
    },
    async disconnect() {
      state.disconnects++;
      state.server?.close();
      state.server = undefined;
    },
    async shutdown() {},
    childEnv: () => ({}),
  };
  return runner;
}

const settle = (ms = 60) => new Promise((res) => setTimeout(res, ms));

console.log("\nLINK");
{
  const state = { ensures: 0, disconnects: 0 };
  let wanted = true;
  const downs = [];
  const link = new RunnerLink(fakeRunner(state), {
    heartbeatSeconds: 5,
    log: () => {},
    onMessage: () => {},
    onReconnect: async () => {},
    onLinkState: (up, detail) => { if (!up) downs.push(detail); },
    shouldRebuild: () => wanted,
  });

  await link.ensure(() => {});
  check("the link comes up", link.connected === true, `${state.ensures} ensure(s)`);

  // The allocation ends — walltime, or the runner's own idle release.
  wanted = false;
  state.serverSocket?.destroy();
  state.server?.close();
  await settle(300);

  check("an idle host is not rebuilt", state.ensures === 1, `${state.ensures} ensure(s)`);
  check("and the session is told why", /your next message/.test(downs.at(-1) ?? ""), downs.at(-1));
  check("the tunnel is given up too", state.disconnects >= 1, `${state.disconnects} disconnect(s)`);

  // The user comes back. THIS is what brings an allocation up again.
  wanted = true;
  await link.ensure(() => {});
  check("the next message wakes it", link.connected === true && state.ensures === 2, `${state.ensures} ensure(s)`);
  await link.close();
  state.server?.close();
}

// The control: nothing above is worth anything if the loop never rebuilt.
{
  const state = { ensures: 0, disconnects: 0 };
  const link = new RunnerLink(fakeRunner(state), {
    heartbeatSeconds: 5,
    log: () => {},
    onMessage: () => {},
    onReconnect: async () => {},
    onLinkState: () => {},
    shouldRebuild: () => true,
  });

  await link.ensure(() => {});
  state.serverSocket?.destroy();
  state.server?.close();
  // The first backoff is 1 s.
  await settle(2500);
  check("a host in use still reconnects on its own", link.connected === true && state.ensures === 2, `${state.ensures} ensure(s)`);
  await link.close();
  state.server?.close();
}

console.log(failures ? `\n${failures} FAILURE(S)` : "\nall ok");
process.exit(failures ? 1 : 0);
