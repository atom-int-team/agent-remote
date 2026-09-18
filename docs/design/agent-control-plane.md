# Agent control plane — letting a session start and drive other sessions

> **Note, 2026-09-13.** This record predates Pi becoming the default agent. Where it
> names atom-cli, read Pi or another Pi-family build: atom-cli is no longer built
> in, and what is true today is in [agents.md](../agents.md).

How delegation is set up and used today: [docs/agent-control-plane.md](../agent-control-plane.md). This file is the design record; the phase descriptions retain the original history.


Status: phases 1–4 implemented (hub-side control plane, its transport, the
agent's tools, and the phone UI); phase 5 is design, though two of its four
bullets have since landed elsewhere — see that section. Merged to `main`.

`watch_create` is now built too, as phase 4 of `docs/design/notifications.md`, so the
"waiting is a watch, not a held turn" design below is no longer an argument
about a verb that does not exist.

Since written, the hub also grew a second agent — `cluster/codex-rpc-shim.py`
satisfies `docs/protocol.md` §3 on top of `codex exec`, which turned `agent`
into a per-SESSION property and made thread adoption a `create()` option rather
than a subsystem.
Companion to `docs/design/artifacts.md` and `docs/design/notifications.md`.

## The problem

"Make claude do that" today means the agent shells out:

```
salloc -p mpi -c4 -J claude ... && srun atom-cli "..."
```

Three things break, and all three are the hub's job:

1. **The allocation is invisible.** `SlurmRunner.findJob` matches by job *name*
   (`packages/hub/src/hosts/slurm-runner.ts`), and the configured name is
   `agent-remote`. A job named `claude` is never renewed before walltime, never
   released by the idle timeout, never tunnelled. It leaks.
2. **The child is not a session.** No seq log, no replay, no phone attach. The
   only record is whatever scrolled past in the parent's tool output — which is
   exactly why "tell me about the last claude session" forced the agent to go
   read `~/.atom-cli/agent/sessions/*.jsonl` by hand.
3. **Prompts go through a pty.** No steering, no abort, no `streamingBehavior`.

The hub already owns queue-waiting, tunnelling, renewal, idle reaping and the
transcript. The fix is not to teach the agent to do those; it is to let the
agent ask the hub.

## Why not MCP

atom-cli has no MCP client, and that is deliberate — `packages/coding-agent/docs/usage.md`:

> It intentionally does not include built-in MCP, sub-agents, permission popups,
> plan mode, to-dos, or background bash. You can build or install those workflows
> as extensions or packages.

Its extension point is `pi.registerTool()`, which this repo already uses in
`cluster/llm-proxy-extension.js`. Adopting MCP means writing an MCP client into
atom-cli so it can talk to a server we also write, on both ends of a link we
fully control. That is a spec tax with no payoff until we want *third-party* MCP
servers on the cluster. If that day comes, the control plane below is what an
MCP server would wrap anyway — the shim goes in the extension, not in the hub.

## Architecture

```
   phone (PWA)                     hub (the VPS)                   cluster
  ┌───────────┐   wss /ws     ┌────────────────────────┐      ┌──────────────┐
  │ session A │◄─────────────►│  ws-client.ts          │      │ compute node │
  │ session B │               │      │                 │      │              │
  └───────────┘               │  SessionRegistry ──────┼─ssh─►│  runner.py   │
                              │      ▲                 │      │   ├ child A  │
                              │      │                 │      │   └ child B  │
                              │  control.ts (HTTP)     │      │              │
                              │  127.0.0.1:8788        │◄─────┼── ssh -R ────┤
                              └────────────────────────┘      └──────────────┘
                                                   the agent's tools call this
```

The control plane is a **second front door onto the same `SessionRegistry`**.
A session the agent starts is created by the same `registry.create()` the phone
uses, logged by the same `SessionLog`, and therefore attachable from the phone.
That is the whole prize: delegation produces something you can take over from
the couch, not a subprocess buried in someone's tool output.

### Transport: a separate loopback HTTP port, reverse-forwarded

`ssh -R` into the compute node is already proven — it is how
`AGENT_REMOTE_LLM_PROXY` reaches the agent (`hosts/host.ts`,
`slurm-runner.ts`, and the two-leg relay for `transport = "reverse"`). The
control port rides the same mechanism.

Not over the runner link, for two reasons. The link is a single multiplexed
channel carrying every session's bytes; a tool call that wedges it wedges the
transcripts. And tool calls are request/response and must work *while the parent
is streaming*, which is precisely when that channel is busiest.

Note that `proxy = false` on the hub this was written against, so that cluster got **no**
`-R` at all. Adding one is new plumbing on that host, and `ExitOnForwardFailure=yes`
(`ssh.ts`) means a forward that cannot bind kills the whole tunnel. Gate it
behind config and test the failure path before deploying.

### Auth and blast radius

A token per *session*, minted at create, injected into that child only:

```
AGENT_REMOTE_CONTROL_URL    http://127.0.0.1:8788
AGENT_REMOTE_CONTROL_TOKEN  <per-session, 32 bytes>
AGENT_REMOTE_SESSION_ID     <the caller's own id>
AGENT_REMOTE_DEPTH          0 for phone-created, parent+1 for agent-created
```

This forces a signature change: `HostRunner.childEnv()` is currently per-host
and is called as `entry.runner.childEnv()` in `openSession`. It becomes
`childEnv(session: { id, token, depth })` across all four runners.

What a token may do is scoped by the hub, never by the caller:

| Action | Allowed on |
| --- | --- |
| `sessions_list` | own subtree only |
| `session_start` | hosts in `agent_control.hosts`; refused past `max_depth` |
| `session_say`, `session_stop` | sessions this token created |
| `session_read`, `session_wait` | own subtree, plus itself |

A child can never prompt its parent or an unrelated session. Combined with a
depth cap (default 2) and a child quota (default 4 per parent, 8 live overall),
a confused agent cannot fork-bomb the queue.

**Threat worth naming:** the forward lands on the compute node's loopback, and a
Slurm node may be shared with other users' jobs. A co-tenant who can read the
port and the token can spawn sessions as you. Mitigations: keep the `-R` bound
to loopback (the default), randomise the control port per allocation, and treat
the token as session-scoped so its loss does not compromise the phone's token.

### The tools

`cluster/agent-sessions-extension.js`, deployed alongside the LLM-proxy
extension, inert unless `AGENT_REMOTE_CONTROL_URL` is set (same rule as the
existing extension — it lives in the user's global extensions dir and must not
disturb ordinary interactive atom-cli use).

Tool updates must also reach the installed cluster extension,
`~/.atom-cli/agent/extensions/agent-remote-sessions.js` (or the configured agent
directory). Syncing the VPS updates the hub's copy only. Existing parent agents
must reload the extension or restart from their saved conversation before they
can use a changed tool schema. Verify a deployment by checking the actual
`session_start` arguments and the returned agent, not the child session's title.

| Tool | Shape | Notes |
| --- | --- | --- |
| `session_start` | `{ task, host?, cwd?, agent?, profile?, title?, model?, watch? }` → `{ sessionId, agent, model?, watchId? }` | Returns immediately; the allocation comes up in the background exactly as it does for the phone. `host` defaults to the caller's `AGENT_REMOTE_HOST`. `agent` selects the configured agent (for example, `codex` or `atom-cli`); omitting it uses the host default. The response reports the resolved agent. `task` is sent as the first prompt. `model` pins the child, as `provider/id` or `provider/id:level` — see below. **The hub also watches the new session and wakes the caller when it settles** — see below; `watch: false` opts out, and `watchId` is absent when no watch was made. |
| `session_say` | `{ sessionId, message }` | Same `registry.prompt()` path as the phone, steering-aware. |
| `session_read` | `{ sessionId, since?, limit? }` → `{ seq, entries, state, streaming }` | **Projected to text, never raw events.** See below. |
| `session_wait` | `{ sessionId, timeoutSeconds? }` → `{ seq, entries, done }` | Short poll only, capped at 60 s. For "is it up yet", **not** for waiting out a job — see below. |
| `watch_create` | `{ kind, spec, sink? }` → `{ watch }` | The way to wait for anything slow. Built; see `docs/design/notifications.md` phase 4. Joined by `watch_list` and `watch_cancel` — a watch is invisible once created, and an agent that cannot see what it is waiting on cannot tell "still waiting" from "has not managed to look yet". |
| `sessions_list` | `{}` → summaries | id, host, title, state, lastActivity, parentId. |
| `session_stop` | `{ sessionId }` | `registry.close()`. |

**Waiting is a watch, not a held turn.** The first draft of this design had
the parent long-poll `session_wait` until a child finished. That is wrong for
anything slower than a minute: it pins the parent mid-turn for hours, burns its
context on nothing, and dies with the allocation.

An agent between turns is idle and reachable — the hub can already start a turn
on it with `registry.prompt()`. So "wake me when X happens" needs no new channel
at all: the parent creates a watch whose **sink is a session** rather than the
phone, and *ends its turn*. The hub injects a wake-up when the watch fires.

The consequence for the notification design is a requirement, not a nicety: the
watch sink must be `phone | session:<id> | webhook` from day one. Retrofitting a
session sink later means retrofitting the whole watch record.

It also means the hub must inject a wake-up that does **not** look like the user
talking. Today the hub fakes a `user_message` echo for its own prompts
(`session-registry.ts`), which is right for the phone and wrong here — a child
that thinks you asked it something will answer *you*. Needs a distinguishable
origin on the prompt, and it is the one thing atom-cli gives us no clean way to
express.

**Projection is the load-bearing detail.** A live transcript is mostly
`message_update` snapshots — 96% of a transcript by volume, per the note in
`session-log.ts`. Handing those to a parent agent burns its context window in
one call. `session_read` therefore runs `collapseReplay`, then projects to:
user prompts, completed assistant messages, tool *names* with one-line results,
and status changes. Raw events stay available to the phone and to nothing else.

**A child's model is chosen, never inherited.** `session_start` takes `model` and
returns the pin it resolved. Without it the child follows its host's configured
default, the same as any other new session — a parent's own pin is deliberately
NOT passed down. Inheriting reads as helpful right up to the point where one
expensive selection propagates across four children nobody costed, and across
hosts where that model may not exist at all.

The pin is validated at `create`, before an id is handed out and before any
allocation is asked for, against everything the hub knows `host`+`agent` can
run: the configured `[hosts.<h>.agents.<a>] models` plus every catalogue a live
session on that host has reported. Both halves are needed — this deployment's
own config records atom-cli generating its model list at build time and stopping
at gpt-5.5, so the 5.6 family the backend actually served was missing from the
configured list and `set_model` refused pairs it could not look up. Cached
catalogues are keyed by cwd as well, but a model list belongs to the binary and
not the directory, so every entry for that host and agent counts; otherwise
delegating into a new working directory would be a cache miss and a spurious
refusal.

A refusal names the models that would have worked. The alternative is a queued
allocation spent on a child that dies at startup.

**Delegation creates a watch by default.** `session_start` asks the hub to watch
the new session and wake the caller when it settles, and returns the `watchId`
it made. This is not a convenience: the mechanism to do it by hand already
existed, the system prompt already said to use it and end the turn, and a parent
still delegated two long audits, said "the audits are underway", ended its turn
and went quiet — the work sat finished for eleven minutes until the user thought
to ask. An agent that forgets produces exactly the silence it would produce if
the feature did not exist, and the user cannot tell those apart, so they poll.

The watch is free — a `session` watch is answered from the hub's own memory,
with no ssh, no tokens and no queue — so the only budget it spends is
`[notify] max_wakeups_per_hour`, which is the budget it exists to spend. Two
properties keep it honest:

- **It is created after the first prompt is issued, not before.** `prompt()`
  adds the child to `awaitingTurn` synchronously, so from that point the child
  reads as busy and `isSettled` cannot be true. Created before it, the watch
  would race the status events of the spawn itself and fire instantly, reporting
  a child that had not yet been given its task.
- **Failing to make it never costs the caller its child.** A spent
  `max_per_session` quota, or watches disabled entirely, leaves the child
  running and simply omits `watchId`. Losing the wake-up costs a poll; losing
  the child would cost the work.

`watch: false` opts out, for a child whose result the caller will never read.
Note the direction: the parent owns this watch. A *child* may not aim one at its
parent — `session_say` already forbids prompting upwards, and a watch is a
prompt that arrives later.

`session_stop` drops the caller's own watch on the session it stops.
`observeSession` reads a session that is gone as a terminal answer — "closed
before it answered" — so without that, a parent calling off a child it started
is woken to be told about its own decision, and spends one of its hourly
wake-ups doing it. Only the caller's own watch is dropped: one the phone put on
that session, or one another session is holding, is still news to whoever owns
it.

### Per-session resources — the one real fork

Today one `HostRunner` per host means one allocation per host, and `runner.py`
multiplexes every session's child into it. So N spawned agents cost zero extra
jobs — but they share that host's `cpus`/`mem`. "Give this one `-c24`" does not
fit.

- **(a) Config-only, phase 1.** Declare a second host (`lab-big`) with its own
  `job_name`, partition and cpus. Zero architectural change; the agent picks a
  host. `job_name` *must* differ, or `findJob` adopts the wrong allocation.
- **(b) Runner pools, later.** Key runners by `host + profile` instead of by
  host, suffix the job name, let `HostEntry` hold many. Touches the registry and
  the host abstraction.

The tool takes `profile?` from day one so that (b) never changes the contract.

## Phases

Each phase is separately shippable and separately testable.

### Phase 1 — hub-side control plane (no cluster involvement) — **done**

- `packages/hub/src/control.ts` — HTTP server on `127.0.0.1:<control_port>`,
  JSON in/out, bearer token, one handler per verb above.
- `packages/hub/src/control-tokens.ts` — mint, look up, revoke on close;
  persisted in the session meta so a hub restart does not orphan a child.
- `session-registry.ts` — `create()` takes an options object; `PersistedMeta`
  and `SessionSummary` gain `parentId`, `rootId` and
  `createdBy: "phone" | "agent"`; `subtree(sessionId)` helper for scoping.
  `rootId` is not redundant: token scoping, artifact attribution and
  notification routing all ask "which tree is this?", and walking `parentId`
  breaks the moment an intermediate parent is closed.
- The notifier is **not** new plumbing — `registry.subscribe()` already fans
  logged messages out to ws-client. A second subscriber gets notifications for
  free. Keep watch state in its own `WatchRegistry`; `session-registry.ts` is
  551 lines already.
- `protocol.ts` — the new summary fields; a `ControlRequest`/`ControlResponse`
  pair so the extension and hub share one contract.
- `config.ts` — `[agent_control]`: `enabled`, `port`, `hosts`, `max_depth`,
  `max_children`, `read_limit`.
- **Check:** `curl` the control port on the hub, start a session on `localdev`,
  prompt it, read it back projected. `test/phase5-control-plane.mjs`.

As built, with three deviations worth knowing:

- **`watch_create` is not in**, and neither is `WatchRegistry`. It is the one
  verb whose contract lives in `docs/design/notifications.md`, where it is phase 4.
  That phase named control-plane phases 1–3 as its prerequisite, and those are
  now done — so it is unblocked rather than waiting. The second
  `registry.subscribe()` consumer it needs is also no longer hypothetical: the
  roster push that tells the phone its session list changed is one.

  *Since built.* `WatchRegistry` is `packages/hub/src/watches.ts`, the three
  verbs are in `control.ts`, and both predictions held exactly: the phase needed
  no new transport, and the roster push was indeed the template for the second
  subscriber. The one thing the plan did not anticipate is `presence.ts` — the
  "never notify what you are already looking at" rule needs to know who is
  attached, and neither `ws-client.ts` nor the notifier should have to learn
  what the other is.
- **`session_wait` reports `done` only for a `running` session.** A session that
  is `starting` or `queued` is not idle, it is working — and a quiet log while a
  job sits in the queue would otherwise read as "finished with nothing to say".
  For the same reason `registry.prompt()` marks a turn in flight when the prompt
  is *requested*, not when it reaches the child minutes later.
- **`profile` is refused rather than ignored.** Accepting it and silently
  handing back a 2-core session is worse than a one-line refusal naming the
  hosts that do exist. The field stays in the contract for fork (b).

`session_read` also returns `truncated`, and its `seq` is a cursor at the last
entry fully consumed rather than the head of the log: a cap drops the *newest*
entries, so reading on from the cursor recovers them in order. Truncating the
other way would swallow the beginning of an answer with nothing able to recover
it. Config grew `max_live` and `read_bytes` alongside the fields listed above.

### Phase 2 — transport — **done**

- `hosts/host.ts` — `childEnv(session)`; `RunnerHostDeps` gains `controlPort`.
- `slurm-runner.ts` — add the control `-R` next to the LLM proxy one, including
  the two-leg relay path for `transport = "reverse"`; only when
  `agent_control.enabled`.
- `login-runner.ts`, `local-runner.ts` — same env, trivial forwards.
- **Check:** from inside a live allocation, `curl -H "Authorization: Bearer $AGENT_REMOTE_CONTROL_TOKEN" $AGENT_REMOTE_CONTROL_URL/sessions` returns the caller's subtree.

As built. The three runners no longer each assemble their own reverse forwards;
`egressForwards(deps)` in `hosts/host.ts` is the single place that decides, and
`test/phase5-control-transport.mjs` asserts on it directly — including the
combinations where a forward must *not* be asked for. `login-runner.ts` had been
requesting the LLM forward unconditionally, so a `login` host with
`llm.proxy = false` was one taken port away from losing its tunnel to
`ExitOnForwardFailure`; sharing the helper fixes that as a side effect.

**The remote port is deliberately not randomised**, contrary to the co-tenancy
mitigation suggested above. Both forwards are `-R <port>:127.0.0.1:<port>`,
same number on both ends, because a child's environment is fixed when it spawns:
a fresh port on every tunnel rebuild would leave every live child holding a URL
that no longer resolves. Randomising would also not help on the reverse path at
all — there the port is bound on the *login* node, which is shared by everyone,
and the job script that asks for the second leg is written before the hub's
forward exists, so the number has to be agreed in advance either way. The
co-tenancy threat is therefore still open, and the honest mitigation is the one
already in place: the token is session-scoped, so a co-tenant who reads it can
act as that session and not as the phone.

`--relay-control-port` is the second leg on `runner.py`, alongside
`--relay-llm-port` and built by the same loop.

**Verified live on 2026-08-19**, on a VPS hub against a cluster (proxyjump,
`llm.proxy = false`, so this host had no `-R` at all before): the tunnel came up
carrying `-R 127.0.0.1:8788:127.0.0.1:8788` and did not die, the child on
`cnode21` had the whole quartet, and the check above returned the caller's
subtree from inside the allocation — a bad token from the same place got 401.
A `session_start` issued from the compute node produced a second session on
`lab` in the same allocation (no new job), which ran `squeue`, answered, and
appeared in the phone's list as `createdBy: "agent"` under its parent. Its
92 KB transcript projected to roughly 1 KB.

On a second cluster (reverse) the hub-side half is proven — the `-R` bound on that
cluster's *shared* login node, where a collision would have been most likely,
and the session came up normally. The node-side `-L` leg cannot appear until an
allocation is submitted with the new job script, so an allocation predating the
deploy leaves its children holding a `AGENT_REMOTE_CONTROL_URL` with nothing
listening behind it. Harmless while phase 3 does not exist, and it heals on the
next renewal — but it is the reason the ordering note below is not optional.

**Deployment order matters on a `reverse` host, and only there.** The hub passes
`--relay-control-port` in the job script, and a `runner.py` predating it fails
argparse and takes the allocation down with it, which reads as "the job left the
queue before running". So `scripts/deploy-cluster.sh` before `enabled = true`.
A `proxyjump` host needs no cluster-side change at all — the forward is entirely
the hub's `ssh -R`.

### Phase 3 — the agent side — **done**

- `cluster/agent-sessions-extension.js` — `pi.registerTool()` per verb, inert
  without the env var.
- `scripts/deploy-cluster.sh` — deploy it; `--no-extension` covers both.
- `session-registry.ts#agentArgv` — `--append-system-prompt` with one line:
  delegate with `session_start`, never with `salloc`.
- **Check:** from the phone, "start an agent on lab-big and have it check the
  queue" produces a second session in the phone's list.

As built, with four things worth knowing:

- **The extension imports nothing.** Tool `parameters` are plain JSON Schema
  rather than TypeBox, which the documented API asks for. atom-cli accepts
  either — `validateToolArguments` checks for TypeBox metadata and takes a
  JSON-Schema path when it is absent — and staying import-free keeps this a
  single file `scp` can deploy, identical under the Node and bun builds, loadable
  by `test/phase5-agent-tools.mjs` without a resolver, and independent of the
  loader's alias map. Same reason there is no `renderCall`/`renderResult`: those
  need `@atom-cli/tui`, and nobody watches a delegating session in a TUI.
- **`watch_create` is still not here.** It is phase 4 of `docs/design/notifications.md`
  and has no hub-side implementation to call; a tool that only ever returns
  `unknown op` is worse than a missing one.

  *Since built*, along with `watch_list` and `watch_cancel` — and that
  reasoning is what shaped how. The three are registered only when
  `AGENT_REMOTE_WATCHES` is set, which `childEnv` injects from
  `[watches] enabled`, so a hub without watches hands the agent nine tools
  rather than twelve that fail. The env var is a fifth member of what this
  document calls "the quartet".
- **Refusals pass through verbatim.** The hub already writes them to be read by
  an agent — what was refused, and what would work instead — so the extension
  throws the hub's string unchanged, which is what atom-cli reads as a failed
  tool call. The one message it writes itself is for a network-level failure,
  because that is nearly always the `ssh -R` being rebuilt and "fetch failed"
  sends an agent looking at its own code.
- **The system-prompt line says more than "never `salloc`".** It also has to
  permit plain `srun`/`sbatch` for ordinary compute inside the session's own
  allocation — that is most of what this cluster is for, and a flat prohibition
  on the word would break it.

`session_wait` clamps `timeoutSeconds` to the same 60 s the hub does, rather than
sending a larger number for the hub to clamp: the round trip is wasted and the
tool's own description would otherwise be a lie. Per-verb HTTP timeouts, because
the verbs differ by two orders of magnitude — `session_start` returns as soon as
the record exists, while `session_say` waits for the child to actually be open
and so must outlast a queue wait.

`test/phase5-agent-tools.mjs` covers everything between the model and the hub
against a stand-in control server: inertness, the six registrations, the exact
op and fields each tool sends, refusal passthrough, the rendering of projected
entries and the cursor, and cancellation. **Verified against the real atom-cli**
by capturing what it sends to the model API: all six tools arrive with correct
`input_schema`, each `promptSnippet` appears in the system prompt's "Available
tools" list, the `promptGuidelines` in its "Guidelines" section, and the hub's
`--append-system-prompt` line below them.

### Phase 4 — phone UI

- `SessionSummary.parentId` → children indented under their parent, with a
  "spawned by agent" chip; tapping a child opens it like any session.
- Header of a child links back to the parent.
- **Check:** kill the parent; the child stays live and reachable.

**Two prerequisites landed first, both found by using phase 3 rather than
reading it.** Neither was in this plan, and the UI above is worth nothing
without them.

*The hub never told anyone the roster had changed.* All three
`{type:"sessions"}` sends in `ws-client.ts` were replies — to `list`, `create`,
`close`. The one push channel, `registry.subscribe()`, carries a session's
logged messages to clients **attached to that session**, and a session an agent
starts has nobody attached at the moment it appears. So the phone learned a
child existed only by reconnecting and asking again: a delegated session could
run to completion entirely unseen. `subscribeRoster()` is a second listener kind
for "the set of sessions, or something shown about them, changed", fired on
create, close, status transition and rename, and broadcast to every authed
client — coalesced to the end of the tick, because bringing a session up walks
several states in a row and each would otherwise send the whole list to every
device. The client needed no change: its `sessions` handler already replaces the
cache unconditionally, so a fresh list is there when the list screen is next
drawn, and repaints live if it is already open.

*Nothing had a name.* Only agent-created sessions were titled (by their parent
at `session_start`); a phone-created one fell back to its `cwd`, so a real list
read `lab ~/` on every row and identified nothing. A session is now named after
its first prompt — once, so a later message does not rename a row under the
user's thumb, and never over a name an agent or the user already chose.
`titleFromPrompt` is shared with `control.ts` so both paths name the same way.

Sessions predating this are the ones most in need of names, so `restore()`
backfills from the first `user_message` in the transcript, read from the head of
the file the way `highestSeqOnDisk` reads the tail — these logs reach hundreds of
MB and this runs for every session at startup. On the live hub it recovered
every name, including the one that motivated this whole document: *"Create
salloc -p mpi -c4 -J claude allocation, run claude a…"*.

`test/phase4-roster-push.mjs` covers naming, the unsolicited arrival of a child,
its lineage, close, and the coalescing.

### Phase 5 — hardening

- Depth and quota enforcement with clear refusals the agent can read.
  **Landed early**, in phase 1 — `control.ts` refuses past `max_depth`,
  `max_children` and `max_live`, each naming the limit it hit and what would
  work instead.
- Wake-up prompt injection with an origin the agent can tell apart from a user
  turn, and a cap on wake-ups per session per hour. **Landed** as phase 4 of
  `docs/design/notifications.md`, and the origin half landed only partly: the agent
  gets a marker in the prompt text, because that is the only channel atom-cli
  or codex offers. The *transcript* gets a real distinction — a `wake_message`
  event — so the phone never draws a hub nudge as the user talking. The hourly
  cap is `notify.max_wakeups_per_hour`.
- `docs/protocol.md` §4 for the control plane. Still open. The `ControlRequest`
  / `ControlResponse` union in `protocol.ts` is the contract in practice and is
  commented as such; what is missing is the normative prose beside §§1–3.
- Idle reaping for agent-created sessions: a child nobody attached to should die
  sooner than a phone session. Still open — and now cheaper than when it was
  written, since `presence.ts` already answers "has anyone ever looked at
  this?".

## Codex: a second agent, and its history

`docs/protocol.md` §3 declares the hub's coupling to atom-cli as a subset so a
replacement is a drop-in. `cluster/codex-rpc-shim.py` is the first one, speaking
that subset on top of `codex exec [resume <thread>] --json`.

**`agent` is per SESSION, not per host.** It began as a host property, which
forced a second host entry, a second `job_name` and therefore a second
allocation — for two kinds of child that `runner.py` already multiplexes into
one, since it stores argv per child. Adopting a thread now lands in whatever
allocation the host already has: verified 2026-08-19, a year-old codex
conversation resumed inside the *existing* `agent-remote` job on `cnode21` and
answered from its own history.

**Discovery is read-only and creates nothing.** `codex_threads` and `codex_read`
run `cluster/codex-threads.py` over the ssh connection the host already uses for
`squeue`. Parsing happens on the cluster because `~/.codex/sessions` is ten
megabytes and the answer is a kilobyte. A thread stays history until adopted —
listing all 53 as sessions would imply they were live, mint a credential for
each, and bury the sessions actually running.

**Adoption is `session_start` with `threadId`**, not a separate verb: it is the
same operation with the binding preset. `agentSessionFile` has always meant "the
agent-side conversation this session is bound to" — discovered from `get_state`
for atom-cli, and now optionally supplied up front.

Three things about codex's history that cost time to learn, recorded so they do
not have to be learned twice:

- **The rollout format is three formats.** Old threads use
  `response_item/message` plus `function_call`/`custom_tool_call` pairs; newer
  ones use `event_msg/item_completed`. Item types are PascalCase on disk
  (`AgentMessage`, `CommandExecution`) but snake_case in the live `exec --json`
  stream, for the same objects.
- **Most "user" turns are not the user.** `<environment_context>`,
  `<recommended_plugins>` and `<turn_aborted>` are injected as user-role turns
  and outnumber real prompts. No real prompt across 53 threads began with `<`,
  so the filter matches the shape rather than the three names.
- **Every turn is recorded twice** in newer threads, once per shape. Without
  dedup every prompt and answer appears twice.

## Agent independence — freeze the vocabulary before forking

Everything here is agent-agnostic **except phase 3**. Artifacts are captured at
the runner boundary, notifications are hub-side, and phases 1–2 never mention
atom-cli. That is deliberate and it is what makes a future in-house agent cheap.

But the hub is already coupled to atom-cli in a place that is easy to miss: its
**rpc event vocabulary**. `message_update`, `agent_start`/`agent_end`,
`tool_execution_*` and the `{content: [{type}], details}` tool-result shape are
load-bearing in `session-registry.ts`, `render/transcript.ts` and the projection
above. `streaming` — and therefore "the agent is waiting for you" — is inferred
from `agent_end` alone.

**That vocabulary is now written down: `docs/protocol.md` §3.** Eleven events,
three commands, two shapes, and the four files that interpret them. It is a
subset declaration — a replacement satisfying it is a drop-in, and everything
else in atom-cli's much larger surface is unused here.

Writing it down corrected this paragraph, which is the argument for having done
it: `turn_start`/`turn_end` were listed above as load-bearing and are read by
**nothing**. A replacement need not emit them.

What a purpose-built orchestrator agent should add, in priority order, derived
from what this design actually wanted and could not get:

1. **A prompt origin field** — `user` vs `system`/`wake`. See the wake-up note
   above. This is the only real blocker.
2. **An explicit awaiting-input state**, distinguishing "done, your turn" from
   "crashed" from "blocked on a tool", instead of inferring it from `agent_end`.
3. **Native `AGENT_REMOTE_LLM_PROXY` support**, which deletes
   `cluster/llm-proxy-extension.js` outright.
4. **Context-budget introspection**, so an orchestrator knows a child is about
   to compact before it hands it more work.
5. **rpc-only, no TUI/theme/skill discovery**, for startup latency on a compute
   node and one less thing to surprise us there.

## Risks

- **Context blowup** in the parent if projection is sloppy. Cap `session_read`
  output bytes, not just entries.
- **Artifact bytes share the runner link** with live transcripts. Chunk them,
  cap them, and interleave — a 20 MB figure must not stall an answer.
- **Two trust paths into one session log**: the control port (token) and the
  runner link (implicit, trusted). Do not "unify" them later without deciding
  which one wins.
- **Fork-bombing the queue** — depth cap plus per-parent quota, enforced hub-side.
- **A new `-R` breaking the tunnel** on hosts where the LLM proxy is off.
  `ExitOnForwardFailure=yes` is unforgiving; gate on config and test.
- **Co-tenancy on the compute node** — see the threat note above.
- **`childEnv` signature change** touches all four runners; do it in its own
  commit so a bisect can find it.
