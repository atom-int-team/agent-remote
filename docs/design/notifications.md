# Notifications and watches

> **Note, 2026-09-13.** This record predates Pi becoming the default agent. Where it
> names atom-cli, read Pi or another Pi-family build: atom-cli is no longer built
> in, and what is true today is in [agents.md](../agents.md).

How notifications and watches are set up and used today: [docs/notifications.md](../notifications.md). This file is the design record; the phase descriptions retain the original history.


Status: all four phases implemented — webhook delivery and the session policy,
the `WatchRegistry`, agent-created watches with wake-up injection, and Web Push
to paired devices. On `main`.
Companion to `docs/design/agent-control-plane.md` and `docs/design/artifacts.md`.

The control plane this was designed alongside was built first —
agent-control-plane.md phases 1–4, plus codex as a second agent — and every
prediction it made about this document held: phase 4 here needed no new
transport, the `session:<id>` sink had a real registry to inject into, and the
second `registry.subscribe()` consumer was already there in the roster push.

Phase 3 was deliberately skipped at first rather than deferred by accident.
Phases 1 and 2 deliver the actual ask ("tell me when it is done") and reach a
laptop as well as a phone; Web Push adds VAPID keys, a service worker and an iOS
add-to-home-screen requirement, and changes where a notification lands rather
than whether one happens. It was built once the three things it was waiting on
existed anyway: `sw.ts` became a real service worker, the manifest carries a
pairing token so "Add to Home Screen" installs an app that is already paired,
and the hub's own origin got real TLS.

## Two things, kept separate

- A **watch** is a persistent question the hub asks on your behalf: "is job 8213
  done yet?"
- A **notification** is one delivery of one answer to one sink.

Keeping them apart is what makes this flexible without a plugin zoo: new things
to watch never touch delivery, and new places to deliver never touch watching.

## The session half is already free

No polling is needed for "the agent finished and is waiting for you". The hub
already tracks turn boundaries — `agent_start`/`agent_end` feed the `streaming`
set in `session-registry.ts`. That signal exists today and is thrown away.
Detection is solved; this is a delivery and policy problem.

`registry.subscribe()` already fans logged messages out to `ws-client.ts`. The
notifier is a **second subscriber**, not new plumbing — and no longer the first
of its kind, since the roster push landed on the same mechanism.

This covers **codex sessions at no extra cost**. `cluster/codex-rpc-shim.py`
brackets every `codex exec` with `agent_start`/`agent_end`, so an adopted thread
reports turn boundaries exactly as atom-cli does. Everything below works for both
agents without knowing either exists — which is the return on having written
`docs/protocol.md` §3 down as a subset.

## Why the hub watches, and not a watcher agent

The obvious move is to spawn an agent that polls `squeue`. It is the wrong unit
of work:

| | watcher agent | hub watch |
| --- | --- | --- |
| cost per poll | a full LLM turn | one `squeue`, no tokens |
| survives walltime | no, dies with the allocation | yes, runs from the VPS |
| survives a hub restart | no | yes, persisted like session meta |
| can be wrong | yes | no |
| occupies your allocation | a child slot | nothing |

The argument is the one that puts the agent inside an allocation at all:
`sbatch`/`squeue` are tiny C binaries on the login node. Paying a language model to run one every two minutes — and
holding a session open across a six-hour job — is an expensive way to write
`if state == COMPLETED`.

So the agent does not *become* a watcher; it *creates* a watch. The phrasing you
wanted — "watch this job for me" — works verbatim, as one `watch_create` call
that returns immediately. Same principle as allocation in the control-plane doc:
**the agent asks, the always-on component owns.**

## The watch record

Persisted as `~/.agent-remote/watches/<id>.json`, restored on boot exactly the
way `SessionRegistry.restore()` reloads session meta.

```json
{ "id": "w_7f2a", "kind": "slurm_job", "host": "lab",
  "spec": { "jobId": "8213" },
  "notifyOn": "terminal", "intervalSeconds": 120, "oneShot": true,
  "sink": "session:4f9c…", "createdBy": "agent", "sessionId": "4f9c…",
  "expiresAt": 1787200000000 }
```

Polled via `sshExec`, in its own `WatchRegistry` — `session-registry.ts` was
551 lines already and is now over 1000.

**As built the loop is the watch registry's own, not the supervisor's**, and it
runs at 10 s rather than 60. The tick is not the poll interval — every watch
carries its own, jittered, with an exponential backoff on failure — it only
bounds how precisely one can be honoured, and the reason to make it fine is the
`session` kind: that one is answered out of this process's memory, so a 60 s
grid would have made "wake me when the child finishes" arrive up to a minute
late in exchange for nothing. For the same reason `session` watches are exempt
from `min_interval_seconds` and default to the tick, while the three kinds that
cost a shell on a login node are floored by it.

The record grew `failures`, `alarmed` and `nextPollAt` — the backoff and health
state, persisted so a hub restart does not re-alarm — and `sinceSeq`, which is
what stops a `session` watch reporting output its creator had already read. None
of those reach a caller; `watch_list` projects to a summary, because a caller
that starts reasoning about `nextPollAt` is a caller whose behaviour changes
when the backoff curve does.

### Kinds

| kind | spec | fires on |
| --- | --- | --- |
| `session` | `{ sessionId }` | `agent_end` with nothing queued; or `dead` |
| `slurm_job` | `{ jobId }` or `{ jobName }` | terminal state, or any state change |
| `command` | `{ command, match? }` | exit code changes, or stdout matches a regex |
| ~~`file`~~ | ~~`{ path, on }`~~ | not built — see below |
| `codex_thread` | `{ threadId, host }` | a rollout's last record is `task_complete` |

**`file` was dropped rather than deferred.** Every one of its three triggers is
one line of shell through `command` — `test -e`, `stat -c %Y`, `stat -c %s` —
so it would have been a fifth kind, a fifth spec shape and a fifth branch in the
poller to save a caller from typing `stat`. The argument against it is the same
one that motivates `codex_thread` two paragraphs down: mtime says "it did
something", not "it finished", so the kind people would actually reach for is
the wrong one nine times in ten.

`codex_thread` serves the case this was actually wanted for: a long task started
in a terminal, and a laptop about to close. The generic `file` kind would fire on
mtime, which says "it did something", not "it finished" — and would fire on every
tool call. Reading the rollout is strictly better and costs nothing new, because
`cluster/codex-threads.py` already parses those files: fire on `task_complete`,
and put the final assistant message in the notification body.

Crucially it watches a thread you have **not** adopted, so your terminal keeps
its TUI and its ownership of the conversation while the hub only reads. That is
the difference between "give up your interactive session to get notified" and
"get notified", and it is what the extra kind buys.

`command` is the flexibility valve. It absorbs every case not thought of yet
without new hub code — at the cost of a shell on a login node, so: minimum
interval 60 s, output capped, exit code and a bounded stdout excerpt only.

### The Slurm detail that will bite

`squeue -j <id>` returns **nothing** once a job leaves the queue, and "gone" does
not distinguish COMPLETED from FAILED from TIMEOUT from CANCELLED. Poll
`squeue` for liveness, then read the terminal state with
`sacct -j <id> -o State,ExitCode -n -X`.

Where accounting is disabled, `sacct` returns nothing at all — then the honest
notification is "job 8213 left the queue (final state unavailable)", not a
cheerful completion. Detect this once per host and cache it.

Also: jitter the poll, back off on ssh failure, and never let a watch's failure
mode be a login-node hammering loop.

## Sinks

`sink` is one of:

- **`phone`** — Web Push to paired devices.
- **`webhook`** — POST to a configured URL (ntfy, a Telegram bot, whatever).
- **`session:<id>`** — inject a wake-up prompt into an agent session.

`phone` and `webhook` were **the same delivery** until phase 3, and were two
names anyway, so that the day Web Push landed needed no rewriting of stored
watch records. That day came and the foresight paid: the `Sink` union already
told them apart, so the change was one branch in `deliver()`.

They differ now. A `phone` sink prefers a subscribed device and **falls back to
the webhook when the push reached nobody** — not when push is unconfigured, but
when it delivered zero. Those are different, and the difference is the whole
value of the fallback: a subscription that expired without the hub noticing yet
still looks live from both ends, and `session_dead` at 03:00 is precisely the
notification you cannot afford to lose to it. An explicit `webhook` sink means
the URL and nothing else.

The third one is load-bearing and is the reason this document and the control
plane were designed together. It is now buildable rather than aspirational:
`SessionRegistry.prompt()` reaches any live session, and control-plane token
scoping already answers "may this watch touch that session?". It is how a parent waits for a six-hour job
without holding a turn open: create the watch, end the turn, get woken. See
"Waiting is a watch, not a held turn" in `docs/design/agent-control-plane.md`.

**A wake-up must not look like the user talking.** The hub synthesises a
`user_message` echo for its own prompts (`session-registry.ts`) — right for the
phone, wrong here: a child that believes you asked it something will answer
*you*.

As built, that splits in two, because the two audiences can be told apart to
very different degrees. The **agent** gets a marker in the prompt text —
`[automated wake-up from watch w_7f2a, not the user] …` — because prose is the
only channel there is; `codex exec resume` takes a prompt and nothing else, and
so does atom-cli, which is recorded in `docs/protocol.md` §3.5 as a gap in the
vocabulary rather than a missing feature. The **transcript** does better: the
hub logs a distinct `wake_message` event, so the phone draws it as its own kind
of row (labelled, not a user bubble) and `projection.ts` renders it to a parent
as a notice. A future agent with a real origin field lets the marker be deleted
from the text and changes nothing else.

Two things fall out of it being a prompt. It is **rate-limited** —
`max_wakeups_per_hour`, default 6, because a watch that wakes an agent that
creates a watch is a loop with a token bill. And it **never names the session as
its own first prompt**: `titleFromPrompt` is skipped for a wake-up, or a session
that went quiet would be renamed after the machinery that nudged it.

## Delivery, in the order worth building

**1. Webhook first.** One `notify.webhook_url`, roughly twenty lines. No VAPID
keys, no service-worker debugging, no install requirement, works on any device.
This gets "job finished at 03:00" working in an evening and de-risks everything
below it. Build it first even though it is not the end state.

**2. Web Push.** `sw.ts` gains `push` and `notificationclick`; the hub stores
VAPID subscriptions per paired device under `~/.agent-remote/push/`.
`notificationclick` deep-links to `#/s/<id>` — already handled, since `http.ts`
falls back to the shell for deep links. As built, the handler focuses an open
window and navigates it rather than opening a second one, because on iOS that
second window is a second copy of the PWA. The OS does some of the coalescing
too: `tag` is the session id, so a second notification about one session
replaces the first on the lock screen instead of stacking under it.

Know the iOS constraint before committing: Web Push reaches a PWA **only when it
has been added to the home screen**. A Safari tab gets nothing, and permission
needs a user gesture. The rest of the setup already qualifies — push requires a
secure context and the hub's origin has real TLS.

## Policy — the part that decides whether this survives

Notification systems die of fatigue. You mute them once and the feature is over,
so the rules are as much the design as the plumbing:

- **Never notify what you are already looking at.** The hub knows who is
  attached (the `clients` map in `ws-client.ts`). Live socket, session on
  screen → the UI already showed it. Stay quiet.
- **Debounce `agent_end` by ~30 s**, so a turn pausing between tool calls does
  not buzz your pocket.
- **Coalesce** to one "waiting for you" per idle period per session, never one
  per turn.
- **Quiet hours**, per-session mute, and one-shot watches that delete themselves
  after firing.
- **Every notification carries its `sessionId`** so the tap lands somewhere
  useful.
- **Rate-limit wake-ups** per session per hour: a watch that wakes an agent that
  creates a watch is a loop with a token bill.

## Phases

Steps 1 and 2 are independent of everything else in the project — they are
hub-side, need no phone change, and cannot break the control plane. They are also
the two that deliver the actual ask ("tell me when it is done"), which is why
they come first even though step 3 is the nicer end state.

1. **Sink + session notifications.** Webhook sink, notifier as a second
   `registry.subscribe()` consumer, `agent_end` policy, `[notify]` config.
   Point it at ntfy or a Telegram bot: no VAPID keys, no service-worker
   debugging, no install requirement, and it reaches a laptop as well as a
   phone. Works for codex and atom-cli sessions alike, for free.
   *Check:* prompt a session from the phone, lock it, get a webhook when the
   answer lands; stay attached and get nothing. — **done**

   As built, with two things worth knowing:

   - **"Never notify what you are already looking at" needed a new object.**
     The rule was written as if `ws-client.ts` could simply be asked, but its
     `clients` map is private to a closure and the notifier has no business
     knowing what a WebSocket is. `presence.ts` is the one fact the two share:
     ws-client writes it on attach/detach/close, the notifier reads it, and
     neither imports the other. The case that made it a separate object rather
     than a getter is the half-open socket — a phone that went out of range
     never sends FIN, and that is precisely the moment a notification is worth
     the most, so the ws heartbeat's `terminate()` path has to clear attention
     too.
   - **A session that died is notified within seconds, not debounced.** The
     debounce exists for a turn pausing between tool calls; a dead session is
     extremely quiet and would sail through it. A session the *user* closed is
     not news, and is told apart by the `detail` the registry already writes.
     Deaths a few seconds apart are one notification: an allocation lost with
     everything on it is one event. An allocation that ends on purpose — the
     runner's idle release, or the walltime of one the hub let lapse — is not a
     death at all (`allocationEnded` in `session-registry.ts`); its sessions
     come back with the next message.

   `test/notify-policy.mjs` pins every rule in "Policy" below against a
   stand-in registry and a stand-in webhook. Verified live on 2026-08-20: a
   local session, detached, answered and produced
   `{"event":"session_idle","title":"… is waiting for you","body":"PONG"}` on a
   real POST.
2. **`WatchRegistry`** with `slurm_job`, `codex_thread` and `command`, polled
   from the supervisor tick, persisted and restored. Created from the phone.
   **Watch health belongs here, not in a later hardening pass** — see the risk
   below; a watch that has been failing must say so in the same channel it would
   have reported success in.
   *Check:* watch a real job through completion and through a `scancel`; then
   break its ssh and confirm the failure is reported rather than swallowed.
   — **done**, with `session` as a fourth kind, and four deviations:

   - **Its own loop, at 10 s**, not the supervisor's 60 s — see the record
     section above.
   - **Not created from the phone.** No `[watches]` UI shipped; watches are
     created by an agent (phase 4) or not at all. The phone half is a
     screen and a client message with no new hub code behind it, and building it
     before anything created watches would have been building a list of nothing.
     This is the one part of the phase deliberately left undone.
   - **Expiry is announced.** The design had `expiresAt` and said nothing about
     what happens at it. A watch that silently ceases to exist is
     indistinguishable from one still patiently waiting, which is the same
     failure the health reporting exists to prevent, so it fires a
     `watch_expired` notification on the way out.
   - **`codex_thread` needed a new mode on the cluster script.**
     `cluster/codex-threads.py --status <id>` reports `complete`/`working`/
     `aborted` plus the final assistant message. It reads only `event_msg`
     records: every turn in a newer rollout is written twice, once per shape,
     and the `response_item` copy carries no completion marker at all — so
     mixing the two would make the answer depend on which spelling happened to
     land last.

   `test/watches.mjs` covers a job through COMPLETED, through TIMEOUT, through
   `scancel`, a cluster with accounting off (including that `sacct` is not paid
   for twice), the exit-code and regex forms of `command`, the failure→alarm→
   recovery sequence, restart survival and expiry.
3. **Web Push** end to end, including the deep link. — **done**, with the
   crypto hand-rolled on `node:crypto` and four things worth knowing:

   - **Two guards had to move before a single byte of crypto mattered.**
     `watches.ts` gated non-session sinks on `notifier.webhookConfigured`,
     which conflated "is a URL set" with "can we reach them" — so a hub with a
     subscribed phone and no webhook refused to create the very watches Web
     Push exists to deliver, and refused them citing a config key the user no
     longer needs. It now asks `canReachUser`. And `http.ts` answered 405 to
     every non-GET *before* consulting its route table, which made
     `POST /push/subscribe` unreachable however correct the handler was. Both
     were found by reading rather than by testing, because both fail in a way
     that looks like something else: the first blames your config, the second
     looks like a hub too old to know the route.
   - **No dependency, because there was a better oracle than one.** The reason
     to reach for `web-push` on npm is not the code — Node has ECDH, HKDF,
     AES-128-GCM and raw-format ES256 signing — but the assurance, and RFC 8291
     §5 publishes a complete test vector that gives more of it. `test/push.mjs`
     checks the encryptor against those bytes. This matters more here than
     taste usually does: RFC 8291 fails **silently and closed**. The push
     service cannot read the payload it relays, so it answers `201 Created`
     whether or not the device can decrypt, and a wrong implementation is
     indistinguishable from a working one from the server's side. That is the
     same shape as the silent-failure risk below, which is why it was not left
     to a round-trip test — a round trip proves only that the encryptor and the
     decryptor share their mistakes.
   - **Quiet hours moved up a level.** They were checked inside `toWebhook`,
     which would have silenced a URL at 03:00 and buzzed a lock screen. They
     are a property of the person being disturbed, not of the transport, so
     they now sit in `deliver()` and cover both.
   - **The deep link is `#/s/<id>`.** The route named in this document was
     `/#/session/<id>`, which the client has never used.

   `test/push.mjs` covers the RFC vector, the VAPID JWT (including that the
   signature is raw r||s and not the DER Node produces by default), subscription
   validation down to rejecting an off-curve point, the store's prune-on-410,
   and the route surface driven through a real `createHttpServer` — which is
   where the 405 regression is pinned, since a test calling the route directly
   would have passed against the bug.
4. **Agent-created watches** — `watch_create` on the control plane, plus the
   `session:<id>` sink and wake-up injection. **No longer blocked**: the
   control-plane phases this needed are built and deployed. The one caveat is
   the prompt-origin gap above, which shapes how the wake-up is phrased but does
   not stop it being built. — **done**

   Three verbs, not one: `watch_create`, `watch_list` and `watch_cancel`. The
   second two are not decoration — a watch is invisible once created, and an
   agent that cannot see what it is waiting on cannot tell "still waiting" from
   "has not managed to look yet", which is the distinction the health reporting
   exists to make.

   Four things worth knowing:

   - **The default sink is the caller itself.** That is the case the whole
     "waiting is a watch, not a held turn" argument was written for, so it is
     the one that needs no argument.
   - **A child may not aim a watch at its parent.** `session_say` already
     forbids prompting upwards; a watch is a prompt that arrives later, and
     without this rule it would be the same escalation on a delay. Sink scoping
     therefore reuses `mustOwn` exactly, plus the caller itself.
   - **The tools are registered only where the hub can hold a watch.** The
     extension gates them on `AGENT_REMOTE_WATCHES`, injected by `childEnv`
     from `[watches] enabled` — the same reason the whole file is gated on
     `AGENT_REMOTE_CONTROL_URL`. A tool that is registered and always refused is
     worse than a missing one: a model reads the refusal as its own mistake and
     spends turns rephrasing. The *verb* still refuses rather than 404s, for the
     same reason in reverse — an agent that guessed right deserves to be told
     which config key is off.
   - **The prompt had to say it out loud.** `--append-system-prompt` gains a
     second paragraph, because "create a watch and end your turn" is as
     counter-intuitive as "never `salloc`" and fails the same way: ending a turn
     feels like abandoning the task unless something says plainly that it is
     not.

   `test/phase4-agent-watches.mjs` covers the three verbs against a stand-in
   registry — including every scoping refusal — and the tools against a stand-in
   control port. **Verified live on 2026-08-20**: a real session created a watch
   on itself through the control port, the watch was persisted to
   `~/.agent-remote/watches/`, and when the agent finished its turn the hub woke
   it with a `wake_message` carrying the agent's own answer back to it — with no
   `user_message` anywhere in the transcript claiming the user had spoken.

## Risks

- **Fatigue.** The policy list above is not optional.
- **Login-node hammering** from a badly specified `command` watch. Floor the
  interval, jitter, back off, expire.
- **Wake-up loops** between agents. Rate-limit, and cap watch depth the way
  session depth is capped.
- **Silent failure.** A watch whose ssh has been failing for an hour must
  surface that, not sit quiet — a notification system nobody can trust to fire
  is worse than none. This is the risk with the most evidence behind it: the
  allocation-renewal bug flooded the Slurm queue twice on 2026-08-19, and the
  second time was harder to find than the first *because* the fix had removed
  the error message while leaving the loop. A watch that stops working looks
  exactly like a watch with nothing to report.
