// Notifications, phase 1: the policy, not the plumbing.
//
// Detection was never the hard part — the hub has tracked turn boundaries from
// `agent_start`/`agent_end` from the start and threw the signal away.
// What decides whether this feature survives is the policy around delivery,
// because notification systems die of fatigue: you mute one once and it is
// over. So every rule in the "Policy" section of docs/notifications.md is
// pinned here, against a stand-in registry and a stand-in webhook:
//
//   - never notify what is already on screen
//   - debounce, so a turn pausing between tool calls does not buzz a pocket
//   - coalesce to one "waiting for you" per idle period, never one per turn
//   - a session the user closed is not news; one that died on its own is
//   - quiet hours silence a device and never an agent
//   - a wake-up is not the user talking, and is rate-limited per hour
//
//   node test/notify-policy.mjs        (no hub, no cluster, no network)
import { Notifier } from "../packages/hub/dist/notify.js";
import { Presence } from "../packages/hub/dist/presence.js";

let failures = 0;
const check = (label, ok, detail = "") => {
  console.log(`  ${ok ? "ok  " : "FAIL"} ${label}${detail ? ` — ${detail}` : ""}`);
  if (!ok) failures++;
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** A session log with just enough of one to be read for a notification body. */
function fakeSession(id, { title = "the session", state = "running", detail, answer = "" } = {}) {
  return {
    meta: { sessionId: id, title, cwd: "~/", host: "lab" },
    seq: 10,
    state,
    detail,
    async replay() {
      if (!answer) return [];
      return [
        {
          type: "event",
          sessionId: id,
          seq: 9,
          event: { type: "message_end", message: { role: "assistant", content: [{ type: "text", text: answer }] } },
        },
      ];
    },
  };
}

/** Only the four methods the notifier actually calls. */
function fakeRegistry(sessions) {
  const listeners = new Set();
  return {
    prompts: [],
    busy: new Set(),
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    get: (id) => sessions.get(id),
    isBusy(id) {
      return this.busy.has(id);
    },
    async prompt(id, message, opts) {
      this.prompts.push({ id, message, opts });
    },
    /** Push a logged message at the notifier the way the registry would. */
    emit(id, message) {
      for (const fn of listeners) fn(id, message);
    },
  };
}

const base = {
  enabled: true,
  webhookUrl: "http://webhook.invalid/notify",
  webhookFormat: "json",
  webhookHeaders: {},
  debounceSeconds: 0,
  maxWakeupsPerHour: 2,
};

/** A notifier wired to stand-ins, with the posts it made collected. */
function harness(configOver = {}, { sessions = new Map(), now = () => Date.now(), push, deathWindowMs = 10 } = {}) {
  const registry = fakeRegistry(sessions);
  const presence = new Presence();
  const posts = [];
  const notifier = new Notifier({
    config: { ...base, ...configOver },
    registry,
    presence,
    push,
    log: () => {},
    now,
    deathWindowMs,
    post: async (url, init) => {
      posts.push({ url, headers: init.headers, body: init.body });
      return { ok: true, status: 200 };
    },
  });
  notifier.start();
  return { notifier, registry, presence, posts, sessions };
}

const ended = (id, seq = 5) => ({ type: "event", sessionId: id, seq, event: { type: "agent_end" } });
const started = (id, seq = 1) => ({ type: "event", sessionId: id, seq, event: { type: "agent_start" } });

// ---- 1. the happy path -----------------------------------------------------
console.log("\nWAITING FOR YOU");
{
  const sessions = new Map([["s1", fakeSession("s1", { title: "renumber the atoms", answer: "Renumbered 412 atoms." })]]);
  const h = harness({}, { sessions });
  h.registry.emit("s1", ended("s1"));
  await sleep(30);

  check("an idle session notifies", h.posts.length === 1, `${h.posts.length} posts`);
  const body = JSON.parse(h.posts[0]?.body ?? "{}");
  check("it names the session", body.title?.includes("renumber the atoms"), body.title);
  check("it carries the sessionId, so the tap lands somewhere", body.sessionId === "s1", body.sessionId);
  check("the body is the answer, not the event stream", body.body === "Renumbered 412 atoms.", body.body);
  check("the event is machine-readable", body.event === "session_idle", body.event);
  h.notifier.stop();
}

// ---- 2. the rule that matters most ------------------------------------------
console.log("\nALREADY ON SCREEN");
{
  const sessions = new Map([["s1", fakeSession("s1")]]);
  const h = harness({}, { sessions });
  const phone = {};
  h.presence.attach(phone, "s1");
  h.registry.emit("s1", ended("s1"));
  await sleep(30);
  check("a session someone is attached to stays quiet", h.posts.length === 0, `${h.posts.length} posts`);

  // The phone went into a tunnel. Now it is worth the most.
  h.presence.drop(phone);
  h.registry.emit("s1", started("s1"));
  h.registry.emit("s1", ended("s1", 6));
  await sleep(30);
  check("and notifies once the socket is gone", h.posts.length === 1, `${h.posts.length} posts`);
  h.notifier.stop();
}

// ---- 3. debounce and coalescing --------------------------------------------
console.log("\nFATIGUE");
{
  const sessions = new Map([["s1", fakeSession("s1")]]);
  const h = harness({ debounceSeconds: 0.2 }, { sessions });

  // A turn that pauses between tool calls: agent_end, then straight back to work.
  h.registry.emit("s1", ended("s1"));
  await sleep(50);
  h.registry.emit("s1", started("s1", 6));
  await sleep(250);
  check("a pause between tool calls does not buzz", h.posts.length === 0, `${h.posts.length} posts`);

  // Now it really stops.
  h.registry.emit("s1", ended("s1", 7));
  await sleep(250);
  check("a real idle period does", h.posts.length === 1, `${h.posts.length} posts`);

  // Pi can end a turn more than once around a steering prompt.
  h.registry.emit("s1", ended("s1", 8));
  await sleep(250);
  check("a second agent_end in the same idle period is coalesced", h.posts.length === 1, `${h.posts.length} posts`);

  // A new turn re-arms it.
  h.registry.emit("s1", started("s1", 9));
  h.registry.emit("s1", ended("s1", 10));
  await sleep(250);
  check("but the next turn notifies again", h.posts.length === 2, `${h.posts.length} posts`);

  // The debounce is long enough for the next turn to start inside it.
  h.registry.busy.add("s1");
  h.registry.emit("s1", started("s1", 11));
  h.registry.emit("s1", ended("s1", 12));
  await sleep(250);
  check("a session busy again when the timer fires stays quiet", h.posts.length === 2, `${h.posts.length} posts`);
  h.notifier.stop();
}

// ---- 4. deaths ---------------------------------------------------------------
console.log("\nDEATH");
{
  const sessions = new Map([["s1", fakeSession("s1")], ["s2", fakeSession("s2")]]);
  const h = harness({}, { sessions });

  h.registry.emit("s1", { type: "status", sessionId: "s1", seq: 3, state: "dead", detail: "closed" });
  await sleep(20);
  check("a session the user closed is not news", h.posts.length === 0, `${h.posts.length} posts`);

  h.registry.emit("s2", { type: "status", sessionId: "s2", seq: 3, state: "dead", detail: "agent exited (code 137)" });
  await sleep(20);
  check("one that died on its own is", h.posts.length === 1, `${h.posts.length} posts`);
  const body = JSON.parse(h.posts[0]?.body ?? "{}");
  check("and says how", body.body?.includes("137"), body.body);

  // An allocation lost with everything on it: every child dies at once.
  for (const id of ["a", "b", "c"]) sessions.set(id, fakeSession(id, { title: `run ${id}` }));
  for (const id of ["a", "b", "c"]) h.registry.emit(id, { type: "status", sessionId: id, seq: 3, state: "dead", detail: "agent exited (code 137)" });
  await sleep(40);
  check("deaths that arrive together are one notification", h.posts.length === 2, `${h.posts.length} posts`);
  const burst = JSON.parse(h.posts[1]?.body ?? "{}");
  check("which counts them", burst.title === "3 sessions died", burst.title);
  check("and names each", ["run a", "run b", "run c"].every((name) => burst.body?.includes(name)), burst.body);
  h.notifier.stop();
}

// ---- 5. quiet hours ----------------------------------------------------------
console.log("\nQUIET HOURS");
{
  // 03:00 local, inside a 23→08 window.
  const threeAm = new Date();
  threeAm.setHours(3, 0, 0, 0);
  const sessions = new Map([["s1", fakeSession("s1")], ["parent", fakeSession("parent")]]);
  const h = harness({ quietHours: { from: 23, to: 8 } }, { sessions, now: () => threeAm.getTime() });

  h.registry.emit("s1", ended("s1"));
  await sleep(20);
  check("a device is not buzzed at 03:00", h.posts.length === 0, `${h.posts.length} posts`);

  // An agent is not asleep, and the whole point of waking one is that you are.
  await h.notifier.deliver({ event: "watch_fired", title: "job 8213: COMPLETED", body: "Finished as COMPLETED." }, {
    kind: "session",
    sessionId: "parent",
  });
	threeAm.setSeconds(threeAm.getSeconds() + 1);
	await h.notifier.flushWakeups();
  check("an agent still is", h.registry.prompts.length === 1, `${h.registry.prompts.length} prompts`);
  h.notifier.stop();
}

// ---- 6. wake-ups -------------------------------------------------------------
console.log("\nWAKE-UPS");
{
  const sessions = new Map([["parent", fakeSession("parent")]]);
  const h = harness({}, { sessions });
  const fire = () =>
    h.notifier.deliver({ event: "watch_fired", title: "job 8213: COMPLETED", body: "Finished as COMPLETED.", watchId: "w_1" }, {
      kind: "session",
      sessionId: "parent",
    });

  await fire();
	await sleep(550);
	await h.notifier.flushWakeups();
  const first = h.registry.prompts[0];
  check("a wake-up is a prompt into the session", first?.id === "parent", first?.id);
  check("marked as not being the user", first?.opts?.origin === "wake", JSON.stringify(first?.opts));
  check("and it says so in the text too", /not the user/.test(first?.message ?? ""), first?.message?.slice(0, 60));
  check("naming the watch that woke it", first?.message?.includes("w_1"), first?.message?.slice(0, 60));
  check("it never touches the webhook", h.posts.length === 0, `${h.posts.length} posts`);

  // A watch that wakes an agent that creates a watch is a loop with a bill.
  await fire();
  await fire();
	await sleep(550);
	await h.notifier.flushWakeups();
	check("duplicate completion is consumed once", h.registry.prompts.length === 1, `${h.registry.prompts.length} prompts`);

  await h.notifier.deliver({ event: "watch_fired", title: "x", body: "y" }, { kind: "session", sessionId: "nope" });
	check("waking a session that is gone is survivable", h.registry.prompts.length === 1);
  h.notifier.stop();
}

// ---- 7. shapes and the off switch -------------------------------------------
console.log("\nDELIVERY");
{
  const sessions = new Map([["s1", fakeSession("s1", { answer: "done" })]]);
  const h = harness({ webhookFormat: "text", webhookHeaders: { authorization: "Bearer t" } }, { sessions });
  h.registry.emit("s1", ended("s1"));
  await sleep(30);
  const post = h.posts[0];
  check("text format posts the body alone", post?.body === "done", post?.body);
  check("with the title in a header, ntfy-style", Boolean(post?.headers?.Title), JSON.stringify(post?.headers));
  check("and the configured headers survive", post?.headers?.authorization === "Bearer t");
  h.notifier.stop();

  const off = harness({ enabled: false }, { sessions: new Map([["s1", fakeSession("s1")]]) });
  off.registry.emit("s1", ended("s1"));
  await sleep(30);
  check("disabled delivers nothing at all", off.posts.length === 0, `${off.posts.length} posts`);
  off.notifier.stop();
}

// ── phase 3: where a `phone` notification lands ─────────────────────────────
//
// Web Push changes where a notification goes and never whether one happens, so
// every rule above still holds. What is new is the preference order, and the
// thing worth pinning is the fallback: a device whose subscription has expired
// without the hub noticing is exactly when a missed notification costs most.
console.log("\nweb push");
{
  /** A push store stand-in: `sent` is how many devices it claims to have reached. */
  const fakePush = (sent) => ({ subscribed: true, sends: [], async send(payload) { this.sends.push(payload); return { sent, failed: sent ? 0 : 1 }; } });

  let push = fakePush(1);
  let h = harness({}, { sessions: new Map([["s1", fakeSession("s1", { answer: "done" })]]), push });
  h.registry.emit("s1", ended("s1"));
  await sleep(30);
  check("a phone sink goes to the device", push.sends.length === 1, JSON.stringify(push.sends[0]));
  check("and does not also hit the webhook, which would buzz twice", h.posts.length === 0, `${h.posts.length} posts`);
  check("the payload carries the session id so the tap lands somewhere", push.sends[0]?.sessionId === "s1");
  h.notifier.stop();

  push = fakePush(0);
  h = harness({}, { sessions: new Map([["s1", fakeSession("s1", { answer: "done" })]]), push });
  h.registry.emit("s1", ended("s1"));
  await sleep(30);
  check("a push that reached nobody falls back to the webhook", h.posts.length === 1, `${h.posts.length} posts`);
  h.notifier.stop();

  // Quiet hours moved out of `toWebhook` in phase 3. If they had stayed there,
  // this would silence a URL and buzz a lock screen at 03:00.
  push = fakePush(1);
  const at3am = () => new Date("2026-01-01T03:00:00").getTime();
  h = harness({ quietHours: { from: 23, to: 8 } }, { sessions: new Map([["s1", fakeSession("s1")]]), now: at3am, push });
  h.registry.emit("s1", ended("s1"));
  await sleep(30);
  check("quiet hours silence the device too, not just the webhook", push.sends.length === 0 && h.posts.length === 0);
  h.notifier.stop();

  // The predicate `watches.ts` reads before allowing a phone-sinked watch.
  h = harness({ webhookUrl: undefined }, { push: { subscribed: true, send: async () => ({ sent: 1, failed: 0 }) } });
  check("a subscribed device alone makes the hub reachable", h.notifier.canReachUser === true);
  h.notifier.stop();
  h = harness({ webhookUrl: undefined }, { push: { subscribed: false, send: async () => ({ sent: 0, failed: 0 }) } });
  check("no device and no webhook means it is not", h.notifier.canReachUser === false);
  h.notifier.stop();
  h = harness({}, { push: { subscribed: false, send: async () => ({ sent: 0, failed: 0 }) } });
  check("a webhook alone still counts, as it did before phase 3", h.notifier.canReachUser === true);
  h.notifier.stop();
}

{
  const h = harness({}, {sessions: new Map([["native", fakeSession("native", {state: "archived"})]])});
  const request = {id: 7, generation: "daemon-1"};
  h.registry.emit("native", {type: "event", sessionId: "native", seq: 1, event: {type: "native_request", request}});
  h.registry.emit("native", {type: "event", sessionId: "native", seq: 2, event: {type: "native_state", data: {requests: [request]}}});
  await sleep(10);
  check("detached native input notifies once despite state replay", h.posts.length === 1);
  const notification = JSON.parse(h.posts[0]?.body ?? "{}");
  check("native input notification links back to the archived conversation", notification.event === "session_input" && notification.sessionId === "native");
  check("native request notification never prompts or resumes work", h.registry.prompts.length === 0);
  h.notifier.stop();
}

console.log(`\nRESULT: ${failures ? `${failures} FAILURE(S)` : "PASS"}\n`);
process.exit(failures ? 1 : 0);
