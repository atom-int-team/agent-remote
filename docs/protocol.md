# Wire protocols

Three hops, three protocols. Only the middle one is invented here; the innermost
is Pi's vocabulary, and §3 pins down exactly how much of it we rely on —
which is the whole of what a replacement agent must implement.

```
browser ──WebSocket JSON──▶ hub ──JSONL over TCP──▶ runner.py ──JSONL stdio──▶ agent (rpc mode)
         §1                      §2                            §3
```

**The runner does not parse the agent's protocol.** It moves lines. Only the hub
interprets RPC, and only the client renders it. This is what makes the runner a
single dependency-free file that rarely needs to change.

The innermost hop is not ours to define, but the *subset of it we depend on* is:
§3 writes that subset down as a contract, so replacing the agent is a scoped job
rather than an archaeology exercise.

## Sequence numbers

Two independent, per-session, monotonic counters. Confusing them is the easiest
way to break resume, so they are named differently everywhere:

| | Assigned by | Indexes | Resumed by |
|---|---|---|---|
| **hub seq** | hub | hub→client messages | client, via `attach.since` |
| **runner seq** | runner | runner→hub lines | hub, via `attach.since` |

Because they are independent, the hub can restart without the client noticing a
gap, and the SSH tunnel can be re-dialled without the transcript acquiring one.

---

## §1 Browser ↔ hub — WebSocket, one JSON object per message

Path `/ws`. Every connection is unauthenticated until it sends `auth`; anything
else before that is refused and the socket is closed with code **4401**.

The token goes in the message body or an `Authorization: Bearer` header, and
**never in a query string** — query strings land in nginx access logs and
browser history.

### SSH target registration

SSH targets are distinct from hosts that run agents. `authed` may include
`hostSetup: true`, `sshTargets`, and `sshAgentHosts: [{host, agent}]`. The latter
names local runners whose agents can accept a session's target instructions.
`create` accepts optional `targetCluster`; the hub checks the pair and the
registered target's reachability before creating a session. `created` and
session summaries preserve this field through resume and restart.

Authenticated clients send `ssh_hosts` to refresh targets and the current
setup, `ssh_setup {requestId, input}` to start registration or verification,
`ssh_setup_input {requestId, id, input}` to answer an interactive prompt, and
`ssh_setup_cancel {requestId, id}` to stop it. Setup input contains `alias` and
either `config`, the `hostname/user/port/jump` fields, or `verify: true`.
An alias alone registers an existing hub SSH configuration.
`ssh_remove {requestId, alias}` starts an interactive removal preview for a
registered alias. Its operation has `kind: "remove"`; confirmation and
cancellation use the same `ssh_setup_input` and `ssh_setup_cancel` messages.
Successful completion includes `removalResult: "removed" | "cancelled"`,
which stays fixed if the alias is registered again later.
No removal is applied until the client confirms the CLI's prompt. The CLI
backs up changes and preserves keys, remote authorization and conversations.

The server sends `ssh_hosts {targets, sshAgentHosts, operation?}` snapshots on
connect, refresh and setup changes. Targets have `alias`, `status`
(`pending`, `reachable`, `error`), resolved connection facts and a timestamp.
An operation has `id`, `alias`, `running`, bounded `output`, an optional live
`prompt` (`confirm`, `access`, or `ssh`) and, on completion, `exitCode`.
Answering clears the prompt; old questions in the transcript do not request
another reply. One operation runs at a time per hub; reconnecting clients receive
the same operation. Authentication input is never persisted, included in a
snapshot, or queued for reconnect replay. This stream is separate from agent
session logs and is not sent to an LLM.

### Pi accounts

Pi account setup uses authenticated, ephemeral WebSocket messages. A
`pi_accounts` snapshot advertises `capabilities.savedAccounts`, providers,
saved-account metadata, per-provider defaults, supported host/agent pairs, and
the current login operation. Secrets and submitted login input never appear in
snapshots, browser storage, or session logs.

`pi_account_action` accepts `add {provider, method}`, `reconnect {accountId}`,
`rename {accountId, label}`, `default {accountId}`, `remove {accountId}`, and
operation-scoped `input` / `cancel`. Old provider-only `login` and `logout`
actions are refused with an app-refresh message, without changing credentials.
Login writes to a staging store and only commits after successful completion.

`create` accepts optional `piAccountId`. Session summaries persist `piAccounts`
(provider-to-account IDs), `piAccountSwitch`, and `piAccountError`. Defaults are
resolved at creation; managed delegated sessions inherit their parent's
bindings. Changing a default does not change existing sessions.

`pi_account_select {requestId, sessionId, accountId, model?}` checks the account
and model before scheduling a switch. Busy sessions keep the request pending
until idle. `pi_account_cancel {requestId, sessionId}` cancels a pending switch
or acknowledges a failed switch to keep the current account. An applying switch
cannot be cancelled. The hub closes only the affected Pi child, waits for its
exit, and resumes its saved conversation with the new credential routing.
Failure restores the previous binding and preserves history. Prompts wait while
a switch is pending/applying; a failed switch requires explicit acknowledgement.

Account IDs route Pi's SDK credential operations to canonical account stores.
The runtime shares existing settings, resources, and session history. The hub
never copies credentials into a process environment or runner command. A saved
account is not allowed to fall back silently to another login. Environment
credentials are separately labelled as externally managed.

### client → hub

```jsonc
{"type": "auth",   "token": "..."}
{"type": "list", "rosterPatches": true} // optional, enables incremental roster pushes
{"type": "create", "host": "lab", "cwd": "~/calc/foo", "agent": "codex"} // cwd/agent optional
{"type": "codex_history_list", "requestId": "h1", "host": "lab", "limit": 5, "cursor": "…"}
{"type": "codex_history_read", "requestId": "h2", "host": "lab", "threadId": "…",
                                 "before": 120, "through": 480, "sessionId": "…"}
{"type": "codex_history_steps_read", "requestId": "hs1", "host": "lab", "threadId": "…",
                                       "from": 121, "through": 139, "sessionId": "…"}
{"type": "adopt_codex", "requestId": "h3", "host": "lab", "threadId": "…"}
{"type": "attach", "sessionId": "...", "since": 412}     // reconnect: since = last hub seq held
{"type": "attach", "sessionId": "...", "since": 0, "tail": true} // fresh view: newest bounded window
{"type": "session_history_read", "requestId": "sh1", "sessionId": "...", "before": 350}
{"type": "session_reasoning_read", "requestId": "sr1", "sessionId": "...", "seq": 344}
{"type": "session_steps_read", "requestId": "ss1", "sessionId": "...", "from": 330, "through": 349}
{"type": "detach", "sessionId": "..."}
{"type": "prompt", "requestId": "p1", "sessionId": "...", "message": "..."}
{"type": "abort",  "sessionId": "..."}
{"type": "rename", "sessionId": "...", "title": "A clearer name"}
{"type": "archive", "sessionId": "..."}                 // stop compute; keep transcript in History
{"type": "resume",  "sessionId": "..."}                 // explicitly reactivate archived/dead context
{"type": "close",   "sessionId": "..."}                 // stop and remove from the roster
{"type": "models",    "sessionId": "..."}                              // what can this session run on?
{"type": "set_model", "sessionId": "...", "model": "openai/gpt-5.5",
                      "forNewSessions": false}                         // switch it, and optionally the host default
{"type": "set_reasoning", "sessionId": "...", "level": "high",
                          "forNewSessions": false}                     // change reasoning without changing model
{"type": "ping"}
```

### hub → client

```jsonc
{"type": "authed", "hosts": ["lab"], "historyHosts": ["lab"],
                   "historyAgents": {"lab": "codex"},
                   "historySources": [{"host": "lab", "agent": "codex"}, {"host": "lab", "agent": "pi"}],
                   "hostAgents": {"lab": ["codex", "pi"]},
                   "defaultAgents": {"lab": "pi"}, "version": "0.1.0"}
{"type": "sessions", "sessions": [SessionSummary]}
{"type": "sessions_patch", "rows": [SessionSummary, [0, 3], [4, 12]]}
{"type": "created",  "sessionId": "...", "host": "lab", "cwd": "/home/u/calc", "agent": "codex"}
{"type": "codex_history_page", "requestId": "h1", "host": "lab", "threads": [CodexThread],
                                "nextCursor": "…", "hasMore": true}
{"type": "codex_history_chunk", "requestId": "h2", "host": "lab", "threadId": "…",
                                 "entries": [ProjectedEntry], "through": 480,
                                 "olderCursor": 410, "hasOlder": true}
{"type": "codex_history_steps", "requestId": "hs1", "host": "lab", "threadId": "…",
                                 "from": 121, "through": 139, "entries": [ProjectedEntry]}
{"type": "session_history_chunk", "requestId": "sh1", "sessionId": "...",
                                  "entries": [HistoryMessage], "before": 280, "hasOlder": true}
{"type": "session_history_chunk", "requestId": "sh2", "sessionId": "...",
                                  "entries": [HistoryMessage], "before": 12, "hasOlder": false,
                                  "trimmed": true} // nothing older left, and not the start: rotation deleted it
{"type": "session_reasoning", "requestId": "sr1", "sessionId": "...", "seq": 344,
                              "blocks": [{"index": 0, "text": "…"}]}
{"type": "history_steps", "sessionId": "...", "seq": 330, "from": 330, "through": 349, "count": 13,
 "commandCount": 9, "thoughts": 21}
{"type": "session_steps", "requestId": "ss1", "sessionId": "...", "from": 330, "through": 349,
                         "entries": [LoggedMessage], "omitted": 0}
{"type": "event",    "sessionId": "...", "seq": 413, "ts": 1787054433299, "event": {…}}  // raw agent RPC event (§3)
{"type": "status",   "sessionId": "...", "seq": 414, "ts": 1787054433301, "state": "queued", "detail": "…"}
{"type": "attached", "sessionId": "...", "since": 412, "seq": 460, "gap": false, "busy": false}
{"type": "attached", "sessionId": "...", "since": 350, "seq": 460, "gap": false, "busy": false,
                    "before": 351, "hasOlder": true} // tail attach; may carry "trimmed" too
{"type": "prompt_accepted", "requestId": "p1", "sessionId": "...", "seq": 461}
{"type": "models",   "sessionId": "...", "models": [{"id": "openai/gpt-5.5", "name": "GPT-5.5", "provider": "openai"}],
                     "available": true, "current": "openai/gpt-5.5", "pinned": "...", "hostDefault": "...",
                     "resolved": "...", "reasoning": "high",
                     "reasoningLevels": ["off", "minimal", "low", "medium", "high", "xhigh"], "detail": "..."}
{"type": "error",    "message": "...", "sessionId": "...", "requestId": "h1"}
{"type": "pong"}
```

A `list` reply always sends the full ordered roster. A client that sets
`rosterPatches: true` may then receive `sessions_patch` on that connection.
Read its rows in order. A summary supplies one complete row, and a pair
`[start, count]` copies consecutive rows at zero-based positions in the last
roster. The result replaces the previous roster, so omitted rows disappear.
Every full `sessions` frame establishes a fresh base, including replies to
session management actions. Clients that omit the option receive full rosters.

`hostAgents` enumerates configured agent names per host, and `defaultAgents`
names each host's default for new sessions. These additive fields let clients
render an agent picker without guessing from session history. Older hubs may
omit them; clients can then create using the host default. `historyAgents`
identifies each host's legacy Codex source. `historySources` enumerates all
readable host/agent pairs, including Pi. Clients keep separate cursors for
each pair and fall back to `historyAgents` when talking to older hubs.
The existing `codex_history_*` and `adopt_codex` message names are retained for
compatibility; an optional `agent` selects the native reader. Omitting it keeps
the legacy Codex behavior. History pages echo the agent and tag each thread.
Adopted bindings record the format (`kind`: `"codex"` or `"pi"`) and agent; Pi uses its native session
file as `threadId` and byte offsets for the immutable `through` boundary.

`models` answers `models`, `set_model`, and `set_reasoning`, so a switch confirms with the
same shape the picker was drawn from. It is not replayable and not logged: which
model a session is on is a property of the session, carried on `SessionSummary`,
not an event in its transcript. `available: false` means the agent cannot
enumerate its models — the client must offer a text field rather than show an
empty list. `current` is what the live child reports, `pinned` is this session's
own choice, `hostDefault` is what new sessions on that host get, and `resolved`
is what a child spawned right now would be started with.

`SessionSummary` carries two model fields, and they are not the same thing:
`model` is the pin, and `observedModel` is what that session's child last said
it was on — learned from any `get_state` answer, persisted with the session, and
never fed back into a spawn. It is what lets the client name the model of a
session whose child is queued or between walltime handovers; without it an
unpinned session on a host whose config names no model has nothing to show but
"default".

Two summary fields drive the Recents indicators without turning read state
into shared server state. `busy` is true from prompt submission until the agent is idle
again — allocation startup, and any compaction or retries after `agent_end`,
included; `completedSeq` is the hub sequence
of the newest durable `agent_end`. Each browser stores the largest
`completedSeq` it has opened. A larger server value is therefore a finished,
unread turn on that device, while ordinary status/output changes to `seq` do
not create false unread markers.

The unread comparison is deliberately independent of `state`. A link drop, a
walltime handover and a hub restart all leave a session `reconnecting` without
anyone having read anything, so gating the mark on `running` would discard the
durability `completedSeq` exists to provide. Only `archived` — an explicit "I am
done with this" from the user — silences it. `state` and `detail` still drive
their own indicator beside the unread mark, because they are the only place a
queue position or the reason a child died is ever written down.

`host_status` carries one row per configured host — link up or down, the node
and job behind it, its walltime, and how many sessions it is carrying. It is
built from the same `hostActivity` numbers `allocationInUse` decides on, so the
panel uses the same activity policy. Host changes have their own coalesced
subscription: connection transitions and heartbeat facts reach clients even
when the host has no live sessions. Session changes also refresh these counts.
`sessions` counts non-dead, non-archived conversations regardless of age;
`busy` includes unfinished turns awaiting reconciliation after an outage.

`connected` describes the hub's runner socket. For Slurm, `allocationState` is
`active` after a runner hello/pong, `released` after an explicit runner shutdown,
and `unknown` before observation or after an unexplained disconnect. A lost
socket does not prove an allocation ended. Last-known `node`, `jobId`, and
`expiresAt` are retained through outages; `lastSeenAt` is the hub timestamp of
the last runner hello/pong. The panel labels disconnected observations as
uncertain, marks snapshots stale when the browser loses the hub, and refreshes
walltime locally every 30 seconds while visible and expanded.

`event` and `status` are the only replayable messages — they carry `seq` and are
written to the session log. Everything else is connection-scoped.

A fresh transcript — including one whose process state is `running` — uses
`attach` with `tail: true`. The hub reads a bounded suffix of the session log
from disk, returns its oldest cursor as `before`, and continues streaming live
events normally. The client sends `session_history_read` automatically as the
reader scrolls near the top; each returned page remains chronological so it can
be prepended without reversing messages on screen. Automatic paging is bounded:
one approach to the top buys a few pages, and a page that draws nothing or a
read that fails ends the run until the reader leaves the top and comes back.
A page of an old log is not a screenful, so without that ceiling one scroll
gesture would walk the whole file. `attached.busy` is the
hub-authoritative turn state, distinct from the child process state, and lets a
completed replay retire stale historical working indicators. Historical `thinking` bodies
and tool activity from each completed turn are replaced by one stable
`history_steps` summary in both paths: a turn's thinking is part of its work and
rides inside the summary, and only a message carrying prose for the reader ends
the run and is sent as its own entry. `count` counts actions and `thoughts` the
thinking blocks folded in beside them, so a turn that ran no tool at all is a
summary with `count` 0 rather than an entry the page drops. `session_steps_read` fetches that turn's
compacted step events only when the summary is opened; tool output is clamped to
what the UI can display, and the reply is bounded by the same kind of
entry/byte budget as a history page. A turn can hold hundreds of steps, so the
newest ones within that budget are the ones returned — a `tool_execution_end`
whose start fell outside still draws a finished card, whereas trimming the
other end would leave tools running forever — and `omitted` says how many
steps the budget left out so the group can admit it. `session_reasoning_read` remains available for an
individual deferred reasoning block at an incomplete live edge. Ordinary
reconnect replay is unchanged and never defers new events.

When an assistant message contains notes, commentary, and tool calls together,
its historical message also carries `toolReferences`: the recorded call `id`,
`name`, and a bounded `preview`, plus the deferred action's `from`/`through`
range when present. This lets the notes open their own action directly even
when commentary separates them on screen. Script contents and full command
inputs remain in the deferred step detail; references do not duplicate them.

Codex history is keyed by `(host, threadId)`. Listing and reading are bounded,
read-only operations and never start an allocation. `through` freezes the
rollout prefix shown above an adopted session's hub log; when `sessionId` is
present the hub ignores a caller-supplied boundary and uses the persisted one.
Browser history reads walk the rollout backward and return whole-turn pages;
the client requests the next page automatically near the top. Commentary and
tools are represented by a stable `ProjectedEntry(kind="steps")` whose bodies
are absent from the page. `codex_history_steps_read` fetches only its inclusive
range after a tap, keeping the newest rows when the range exceeds the budget —
the same end `session_steps_read` keeps — and an adopted session cannot read
beyond its frozen boundary. It reports no `omitted` of its own: the summary and
the detail are the same projection filtered the same way, so the client reads
the shortfall off the group's own step count. Adopting an already-live thread returns that existing session.

`archive` is intentionally different from `close`: it stops the remote child,
revokes its control token, persists `archived`, and keeps the session/log in the
roster. `attach` to an archived or dead session replays only and never starts a
runner. `resume` is the only operation that clears the marker and reopens the
persisted agent-side conversation: a session file, or a Codex thread.

`ts` is hub wall-clock milliseconds, stamped when the message was logged. It is
assigned by the log, never by a caller, and it is the **hub's** clock rather than
the compute node's — the two drift (~277 ms when last measured), and only the
hub's matches the hub's own stderr log. Absent on entries written before it
existed, so treat it as optional when reading old logs. Its purpose is
diagnosis: turn latency is the gap between consecutive `ts` values, and without
it a session that felt slow leaves no evidence behind.

### Session states

Active work uses `starting` → `queued` → `running` → `reconnecting`. History is
`archived` (explicitly dormant) or `dead` (the child exited). Both require an
explicit `resume`; neither reconnects merely because its transcript is opened.

`queued` matters on a phone: it is the difference between "waiting for a compute
node" and "hung". Surface it.

### The resume contract

1. Client reconnects and re-`auth`s.
2. Client sends `attach` with the **highest seq it actually received**. A new,
   empty view may additionally send `tail: true` to start at a bounded suffix.
3. Hub replies `attached`, then replays every logged message with `seq > since`,
   in order, then continues live.
4. `gap: true` means the hub could not serve the full range. The client must say
   so rather than silently rendering a transcript with a hole in it. It is
   measured on the **raw** replay: collapsing a run of superseded snapshots
   skips seqs too, and a phone that disconnected mid-answer reconnects onto
   exactly such a run. Reading the collapsed replay instead reported a hole in
   every transcript the hub had just handed over whole.

Clients must ignore any message whose `seq` is not greater than the highest they
have seen. Replay boundaries can overlap by design; dropping duplicates on the
client is cheaper than making the hub track per-connection cursors.

A `prompt` also attaches its WebSocket to that session before the hub forwards
the text. This closes the history-adoption/reconnect race: a prompt cannot be
accepted while its answer is written only to disk and omitted from the sending
client's live stream. `prompt_accepted` is emitted after the synthetic
`user_message` has been persisted; its `seq` is that log entry's sequence and
its `requestId` correlates the receipt with the composer submission.

### Prompts are idempotent by `requestId` and text

A prompt is settled only by `prompt_accepted` or an `error` carrying the same
`requestId`. Until one arrives the client keeps it in a persistent outbox and
re-sends it on every reconnect, because the failure being covered is silence: a
suspended phone holds a socket in `readyState === OPEN` that the hub has already
given up on, so `send()` succeeds and the message is simply gone.

The hub therefore deduplicates on `(sessionId, requestId, message)`:

- a repeat of a prompt still **in flight** waits on the original and answers
  with its `seq`. This is the case that matters — the hub does not accept a
  prompt until the child has the text, and a cold allocation makes that window
  minutes wide, which is exactly when a client gives up and re-sends.
- a repeat of a **completed** prompt is answered from memory, for 20 minutes,
  which outlives the client's own 15-minute outbox. The client stops re-sending
  before the hub stops recognising, so no duplicate can fall between them.
- a **refused** prompt is forgotten, so a later prompt reusing that id is real.

A prompt with no `requestId` is from a client too old to re-send and is never
deduplicated.

The **text** is in that key, not just the id. A `requestId` is only as unique as
the client that minted it, and a repeat id carrying different words is not a
re-send — it is a new question wearing an old name. Answering that from memory
is the worst outcome available here: the client is told "accepted" and the agent
is never asked. A genuine re-send replays the text verbatim out of the outbox,
so matching on it costs the real case nothing. Clients must still mint an id no
other page load can produce; the text is the backstop, not the plan.

### Synthetic events

An agent emits no event for a prompt the hub itself sent, so a replayed
transcript would be answers with no questions. The hub logs one:

```jsonc
{"type": "user_message", "text": "…", "requestId": "optional-client-request-id"}
{"type": "wake_message", "text": "[automated wake-up from watch w_7f2a, not the user] …"}
```

Browser prompt echoes include the original `requestId` when supplied. Clients
use it to reconcile optimistic messages, including identical concurrent prompts;
older logs and prompts from other sources may omit it.

The hub also raises `notice` for facts about a message that the agent is in no
position to report — that it was queued behind a turn, or that it never arrived
at all:

```jsonc
{"type": "notice", "level": "info" | "warn" | "error", "text": "…"}
```

These three are the only events in the stream that are not verbatim agent
output. Unlike `user_message`, `notice` may also come from the agent side: the
codex shim raises it because `codex exec` cannot steer a turn in flight, so a
prompt that arrives mid-answer waits for the next process rather than joining
this one.

`wake_message` is a turn the **hub** started, because a watch the session
created fired (`docs/design/notifications.md`). It is a separate type rather than a
`user_message` because the client must not draw it in the user's own bubble:
doing so tells the user they said something they did not say, and leaves them
reading a reply to it. The agent cannot be told the difference — see §3.5 —
which is why the text itself carries a marker the model can read, and the
client strips that marker back off before rendering the row it styles instead.

---

## §2 Hub ↔ runner — JSON lines over the forwarded TCP port

LF-delimited, one object per line, loopback only. A hub-local runner
(`runner = "local"`) uses a private Unix socket instead — 0600 inside a 0700
directory — so no other account on the hub can reach it; remote runners use the
SSH-forwarded TCP port. The runner accepts **one control connection at a
time**; a new one displaces the old, which is exactly what a hub restart or a
re-dialled tunnel looks like from the cluster side.

### hub → runner

```jsonc
{"type": "hello"}
{"type": "open",   "sessionId": "...", "cwd": "/home/u/calc", "env": {...}, "argv": ["<agent>","--mode","rpc"]}
{"type": "attach", "sessionId": "...", "since": 87}     // since = last runner seq held
{"type": "send",   "sessionId": "...", "line": "<raw agent RPC command JSON>", "id": "send:7"}
{"type": "close",  "sessionId": "..."}
{"type": "list"}
{"type": "ping"}
{"type": "shutdown"}
```

`open` is **idempotent**: for a session that already has a live child it resumes
rather than spawning a second one, and replies with `resumed: true`. This is
what makes reconnection safe to retry.

`send.id` is optional and asks for an acknowledgement. It exists because a
`socket.write` that does not throw is not evidence of anything: a half-open TCP
connection through a dead `ssh -R` accepts bytes for up to three heartbeats.
Without the ack the hub logged the user's prompt, answered `prompt_accepted`,
and left the client showing a question that was never asked — the failure was
invisible until the answer failed to arrive.

### runner → hub

```jsonc
{"type": "hello",    "protocol": 2, "jobId": "...", "node": "cnode21", "expiresAt": 1699999999000, "pid": 123, "sessions": [...]}
{"type": "opened",   "sessionId": "...", "pid": 12345, "resumed": false, "seq": 0}
{"type": "attached", "sessionId": "...", "since": 87, "gap": false, "count": 12, "alive": true, "exitCode": null}
{"type": "line",     "sessionId": "...", "seq": 88, "line": "<raw agent RPC event JSON>"}
{"type": "stderr",   "sessionId": "...", "text": "..."}      // diagnostics, not protocol
{"type": "exited",   "sessionId": "...", "code": 0, "seq": 140}
{"type": "closed",   "sessionId": "..."}
{"type": "sent",     "sessionId": "...", "id": "send:7", "queued": false}
{"type": "sessions", "sessions": [...]}
{"type": "pong",     "jobId": "...", "node": "cnode21", "expiresAt": ..., "idleSeconds": 12, "sessions": [...]}
{"type": "shutting_down", "reason": "idle"}
{"type": "error",    "sessionId": "...", "message": "...", "id": "send:7", "transient": false}
```

### Delivery, and who is told when it fails

`sent` answers exactly one `send` that carried an `id`. `queued: true` means the
child has not answered its readiness probe yet and the line is being held — a
weaker promise than delivery, and one the runner then keeps or breaks out loud:
it is flushed when the child becomes ready, and reported as an `error` naming
the count if the child dies or never starts reading first.

A `send` the runner cannot honour is refused with an `error` **carrying the same
`id`**, which is what lets the hub fail that one prompt — back to the client as
"Message not sent", with the text still in the composer — instead of flipping
the whole session to `reconnecting` and saying nothing about the message. An
`error` without an `id` is not about any particular command; the hub puts those
in the transcript as a `notice` rather than only in its log — unless it is
flagged `transient`, which marks a race the hub loses harmlessly (re-opening a
session that is already starting, which an ordinary first prompt does). Those
are logged and nothing more: a banner reading "reconnecting" over a session that
is starting exactly as it should is worse than silence.

**Protocol 2** is what announces all of this. Against a runner that announced 1
the hub does not wait for an ack, because none is coming; the cluster tree is
rsync'd separately from the hub and routinely lags it, and a hub that waited
regardless would turn every prompt into a timeout.

### Why the runner buffers

Children outlive the control connection. Output produced while nobody is
listening is recorded against a per-session seq and replayed on `attach`. The
buffer is capped (20 000 lines / 64 MB); on overflow the oldest are dropped and
the next `attach` reports `gap: true` rather than pretending the transcript is
whole.

### Heartbeats

The hub pings on `supervision.heartbeat_seconds`. Three missed `pong`s and the
hub tears the link down and rebuilds it — a half-open TCP connection through a
dead tunnel is indistinguishable from a healthy idle one until you ask.

`pong.expiresAt` is what drives the Phase 4 warm handover: the hub submits a
replacement allocation before the current one expires — but only for a host
something is using. With no agent mid-turn and no message inside
`supervision.idle_grace_minutes`, the allocation is left to lapse, and a link
that then goes down (walltime, or `shutting_down` with reason `idle`) is not
rebuilt: the hub sleeps until the next prompt asks for a host again. Rebuilding
unconditionally is what used to undo the runner's own idle release seconds
after it happened.

### endpoint.json

The rendezvous. runner.py writes it to the cluster's **shared** filesystem
(`~/.agent-remote/endpoint-<host>.json`) so the hub can read it from the login
node after the compute node has been assigned:

```json
{"protocol": 1, "node": "cnode21", "port": 44861, "jobId": "29298092",
 "pid": 19552, "startedAt": 1786984962000, "expiresAt": 1786986762000}
```

Written to a temp file and `rename()`d, because the hub polls it and must never
read a half-written one. **`/tmp` is node-local on most clusters and will not
work here.**

With `transport = "reverse"` the record carries one more field, `relayPort`: the
port the runner's own outbound `ssh -R` was given on the relay host. Where a
compute node accepts no inbound connection, that — not `port` — is what the hub
forwards to. The runner holds the tunnel and writes this file, so the two cannot
drift; a reopened tunnel republishes the record with its new port.

---

## §3 Runner ↔ agent — the RPC contract

Pi's own spec is `packages/coding-agent/docs/rpc.md` in pi-mono, and it
is much larger than this: forking and cloning sessions, compaction, HTML export,
model and command discovery, an extension UI channel. **This section is not that
spec. It is the subset agent-remote actually depends on, written down as the
interface a replacement agent must satisfy.**

It exists because everything else here is agent-agnostic, and that claim is only
true while "what the hub expects" is a written thing rather than whatever four
files happen to read this month. An agent that emits what follows is a drop-in.
One that invents its own schema rewrites `session-registry.ts`, `projection.ts`,
`session-log.ts` and `render/transcript.ts` — three of which have nothing to do
with agents.

**A conforming agent needs no code.** It is declared in config as an
`[agents.<name>]` block naming its command line; `packages/hub/src/agents.ts`
turns that into the same shape the two built-in agents have, and nothing
downstream knows which is which. `scripts/stub-agent.py` is this section as a
runnable fifty-line program — the smallest thing the hub accepts, useful both as
a reference and as something to check your own implementation against.

Written against a Pi-family `coding-agent` **0.74.0** and exercised against Pi
**0.85.1** — the vocabulary is that project's, and anything below that changes
upstream is a breaking change here whether or not it is one for Pi. Nothing in
the hub requires Pi itself.

### 3.1 The process

```
<command…> [<model args>] [<resume args>] [<system prompt args>]
```

The four parts come from the agent's declaration — `command`, `model_args`,
`resume_args`, `system_prompt_args` — and a group whose placeholders do not all
resolve is dropped whole. For the built-in `pi` that expands to the shape
this section was written against:

```
pi --mode rpc [--model <model>] [--session <file>]
```

- **JSONL over stdin/stdout**, one object per line. stderr is diagnostics, never
  protocol — the runner relays it as `stderr` and nothing parses it.
- **Strict LF.** Do not use Node's `readline` or any generic line reader: they
  also split on U+2028/U+2029, which are legal inside JSON strings.
  `packages/hub/src/jsonl.ts` and the splitter in `runner.py` both split on `\n`
  and strip a trailing `\r`.
- **There is no `--cwd` flag.** The runner `chdir`s before spawning the child,
  and a session's cwd is fixed at creation for its whole life.
- **`--session <file>` must rehydrate a prior conversation.** The hub learns the
  path from `get_state` and passes it back when a new allocation spawns a
  replacement child. Restoring history does not itself resume an interrupted
  turn. The hub persists a recovery record before allocation replacement and
  on loss of an active agent connection. After replay and a fresh `get_state`,
  a surviving process is left alone; a replacement must confirm the saved
  session path before the hub sends an explicitly marked recovery prompt.
  The prompt asks it to inspect existing results and jobs before repeating
  actions with uncertain outcomes. Recovery is cancelled by Stop, Archive,
  completion, or a newer instruction; the newer instruction receives the
  interruption context. Pending recovery survives a hub restart. An ambiguous
  send is not retried into the same process: the transcript reports the failure
  and tells the user how to continue.
  Persistent `notice` events describe the interruption and confirmed
  `agent_start`; `notice.interrupted: true` closes abandoned client activity
  indicators. The continuation is echoed as `wake_message` with
  `source: "recovery"`, separate from user messages and watch wake-ups.
- **`--model` is not required to be spelled that way.** An agent taking its
  model as `-m`, as a subcommand argument, or not at all, says so in its
  declaration. What the hub requires is only that the model it resolved reaches
  the child somehow, because a walltime handover spawns a fresh one.
- **Environment** is injected per child by `hosts/host.ts`: `AGENT_REMOTE_HOST`,
  optionally the LLM-proxy pair (`ANTHROPIC_API_KEY` placeholder plus
  `AGENT_REMOTE_LLM_PROXY`), and optionally the control-plane quartet
  (`AGENT_REMOTE_CONTROL_URL`, `_CONTROL_TOKEN`, `_SESSION_ID`, `_DEPTH`). An
  agent that reads the proxy variable natively deletes
  `cluster/llm-proxy-extension.js` outright.

### 3.2 What the hub sends — required commands and optional model/context commands

| Command | Shape | When |
| --- | --- | --- |
| `prompt` | `{"type":"prompt","message":"…"}` | every user turn, and every agent-injected one |
| `prompt` (steering) | `+ "streamingBehavior":"steer"` | a second prompt arriving mid-stream — on a phone, typing again means "also do this", not "queue for later" |
| `abort` | `{"type":"abort"}` | the stop button |
| `get_state` | `{"type":"get_state"}` | once per `opened`, to learn `data.sessionFile`; and whenever the client opens the model picker, for `data.model` and `data.thinkingLevel`; and after every `agent_end`, for `data.isStreaming` and `data.isCompacting`, the session staying busy while either is true |

And three the model picker needs, none of which the hub sends unless the client
asks it to:

| Command | Shape | When |
| --- | --- | --- |
| `get_available_models` | `{"type":"get_available_models"}` | the picker opens; answer `data.models` as `Model` objects |
| `set_model` | `{"type":"set_model","provider":"…","modelId":"…"}` | a model is tapped |
| `set_thinking_level` | `{"type":"set_thinking_level","level":"high"}` | a reasoning level is tapped, or the chosen model carried Pi's `:<thinking>` suffix |

**An agent may refuse all three and still be a drop-in.** Refusing costs it the
picker and nothing else: the hub reports what came back, the client offers a text
field in place of a list, and the model is still set at spawn.
`cluster/codex-rpc-shim.py` answers `get_available_models` using native Codex
app-server `model/list` discovery. The optional `refresh: true` bypasses the
five-minute catalog cache. When a listed model omits its context window, the
helper reads that model's default `context_window` from the catalog under the
`codexHome` reported by the running app-server. This follows cluster wrappers
that select a separate home on each compute node. A Pi-family catalog refresh
that changes the active window signals the hub to refresh the context ring.
`data.catalog` carries `source`, `fetchedAt` (epoch
milliseconds), `stale`, and an optional failure `detail`. Models may advertise
`reasoningLevels`, `defaultReasoning`, and `reasoningDescriptions`. The shim's
`get_state` advertises `atomicModelSelection: true`; `set_model` then accepts
an optional `reasoning` alongside `provider` and `modelId`. Invalid combinations
are rejected before either setting changes. `activeModel` and
`activeThinkingLevel` describe the in-flight turn, while `model` and
`thinkingLevel` describe the next-turn selection.

The built-in `pi` definition declares `model_catalog_command = "agent-remote-models"`.
The hub verifies that `get_commands` advertises this exact extension command
before invoking it. It sends a `prompt` containing the slash command and a JSON
argument with the correlated RPC `id`, `action: "list" | "select"`, and either
`refresh` or the requested model and effort. The extension handles this before
prompt preflight; it emits one standard `response` with the supplied id before
the native prompt acknowledgement. Both are consumed as bookkeeping and never
become conversation turns. A missing extension falls back to the native model
registry without sending a slash command.

A browser `models` read may receive multiple replies with the same `requestId`.
Replies with `refreshing: true` are usable snapshots while discovery continues;
the final reply omits that flag. The hub publishes cached metadata immediately
and fetches the catalog and current selection concurrently. Mutation replies
remain final acknowledgements. The client retains per-session snapshots and
reuses an in-flight lookup when either picker is opened again.

Browser `models`, `set_model`, and `set_reasoning` requests accept `requestId`,
echoed in success and error responses. Stale list replies cannot acknowledge a
pending selection. Browser `set_reasoning` accepts `"default"` to select the
advertised recommended effort; the resolved concrete effort is persisted.
Model changes preserve the current effort where supported and use the target's
recommended effort otherwise. For older agents, a refused second setting rolls
back the first; the hub confirms `get_state` before saving the pair.

**A pin is BOTH a live switch and a spawn argument.** `set_model` changes the
running child; the hub also persists the choice as `provider/id` and passes it
to the next child as `--model`. Without the second half, a walltime handover
would silently move the conversation back to the default model — see
`packages/hub/src/model-prefs.ts` for the three places a model can be named and
the order they resolve in. A reasoning choice extends the same pin to
`provider/id:level`, so it survives that handover too.

**Optional context telemetry.** The hub sends `get_session_stats` on attachment,
after completed messages/tools and turns, after compaction, and after model
selection. Requests are debounced by 250 ms, with at most one in flight per
session. They have a five-second timeout and never create a conversation turn.
The response uses the normal correlated `response` envelope:

```json
{"type":"response","id":"agent-remote:get_session_stats:1","success":true,"data":{"contextUsage":{"tokens":84000,"contextWindow":200000}}}
```

`tokens: null` means unknown, including immediately after compaction; it is not
zero. An explicit unknown/unsupported-command response, an absent `contextUsage`
capability, or a timeout disables probing until the next attachment. Other
refresh failures mark the last known reading stale. Stats do not advance the
transcript cursor, unread markers, or last activity.

Pi supplies its native `contextUsage` snapshot, marked approximate because it
can estimate trailing tool output. The Codex shim implements this command on a
background worker, reading the current thread under `$CODEX_HOME/sessions`
(default `~/.codex/sessions`). It uses `last_token_usage.total_tokens` and
`model_context_window` from `token_count` records, never cumulative session or
`turn.completed` totals. Native snapshots also carry `model` as `provider/id`
and, when recorded, `updatedAt` in epoch milliseconds. Compaction invalidates
the prior reading; a model selection cannot combine old usage with a new limit.

The browser receives optional `contextUsage` on each session summary, with
`state` (`ready`, `waiting`, `compacting`, `unavailable`, or `stale`), and optional
`tokens`, `contextWindow`, `model`, `updatedAt`, and `approximate`. These snapshots
live in hub memory; reconnecting browsers receive the latest reading, and a
restarted hub asks the agent again. Older clients ignore the extra field.

The optional `lastRequest` and `sessionUsage` objects under `contextUsage`
carry `inputTokens`, `cachedInputTokens`, and `outputTokens`. The cached count
is part of the input total. Pi-family agents (including Atom) supply the last
request on a completed assistant message and session totals in the stats RPC.
Their input total includes ordinary input, cache reads, and cache writes.
The session total covers the messages the agent includes in its current stats.
After a fresh hub attachment Atom's per-request breakdown becomes available
with the next observed response. Both Codex shims use the agent's last-request
and cumulative counters directly. Older shims can omit the breakdown.

Tapping the ring shows cached and freshly processed input for the last request,
its output, and the share of reported session input served from cache. When the
last request on the selected model reused at least 10,000 input tokens, the
model picker shows an inline notice about possible reprocessing on the next
request. Switching models clears the old per-request reading.

The composer displays an 18px ring immediately left of Send/Stop. Hover or
keyboard focus shows a compact dark tooltip with abbreviated token counts and
percentage. Click, tap, or keyboard activation opens a detail card with full
counts, remaining capacity, and a progress bar. Approximate counts use a `~`
prefix. Unknown usage is dashed; stale usage is dimmed and labelled. Amber starts
at 80%, red at 95%. The unsent draft is excluded. The ring is absent from
archived-session resume panels. Native Codex support requires updating the shim
as well as the hub; old shims show usage unavailable.

The hub does not send `get_messages`: the transcript is reconstructed from the
event stream and the session log, not by asking the agent.

**Correlation rule.** A command carrying an `id` must be answered with
`{"type":"response","id":<the same id>,…}`. Events must never carry an `id` —
that single asymmetry is how `session-registry.ts` tells its own probe's reply
apart from the user's transcript, and swallows the former. Every id the hub
mints begins `agent-remote:`, and every response carrying that prefix is
swallowed rather than shown: without that rule the picker's round trips would
appear in the transcript as rows nothing explains.

### 3.3 What the hub consumes — twelve events, plus two optional

Everything here is read by `session-registry.ts` (state), `projection.ts` (what
another agent reads) or `render/transcript.ts` (what you read).

| Event | Fields read | Drives | If never emitted |
| --- | --- | --- | --- |
| `agent_start` | — | marks the session streaming | steering never engages; the client shows no busy state |
| `agent_end` | — | ends the turn and advances `SessionSummary.completedSeq`; the session stays busy until the agent is idle | **the worst one.** It is the only signal a turn ended: every session looks permanently busy, `session_wait` never reports `done`, and "the agent is waiting for you" is unknowable |
| `agent_settled` | — | ends the busy stretch after `agent_end`, in which Pi retries, compacts and drains queued messages | optional: after every `agent_end` the hub asks `get_state` and stays busy only while it reports `isStreaming` |
| `message_start` | `message.role` | opens an assistant message | cosmetic — a message is adopted mid-stream if this is missing |
| `message_update` | `message.role`, `message.content` | the answer appearing a word at a time; ~96% of an agent's output by volume, logged as a stub each but the last | nothing is shown until the message ends |
| `message_end` | `message.role`, `message.content` | finalises it | messages are only closed by `agent_end` |
| `tool_execution_start` | `toolCallId`, `toolName`, `args` | the tool row | tools appear only once finished |
| `tool_execution_update` | `toolCallId`, `partialResult` | live tool output | tools look hung while they run |
| `tool_execution_end` | `toolCallId`, `toolName`, `result`, `isError` | the result, and the one-line form in `session_read` | a delegating agent cannot see what its child did |
| `auto_retry_start` | `attempt`, `maxAttempts` | an inline notice | an overloaded model reads as a stall |
| `compaction_start` | — | an inline notice; busy, and prompts held, until `compaction_end` | context loss is silent, and a prompt sent mid-compaction starts a second compaction |
| `compaction_end` | `aborted`, `errorMessage`, `result` | ends that stretch; a failure or cancellation becomes a notice | the session looks busy until a `get_state` answer reports `isCompacting: false` |
| `extension_error` | `error` | an inline notice | extension failures are invisible |
| `notice` | `level`, `text` | an inline notice | a queued or undelivered message is silence, and silence reads as a dropped one |

`turn_start`, `turn_end` and `auto_retry_end` are emitted by
Pi and consumed by **nothing** — logged verbatim, rendered as nothing. (
`docs/design/agent-control-plane.md` calls `turn_*` load-bearing. It is not, and a
replacement need not emit them.)

Two further events exist in the stream and do **not** come from Pi:

```jsonc
{"type": "user_message", "text": "…", "requestId": "optional-client-request-id"}
{"type": "notice", "level": "info" | "warn" | "error", "text": "…"}
```

The hub synthesises `user_message` for prompts it sent, because Pi emits
nothing for them and a replayed transcript would otherwise be answers with no
questions. See §1. A replacement must NOT emit it, or every prompt appears
twice.

`notice` is the opposite: a replacement **may** emit it, and the hub does too.
It carries what happened to a message rather than what the model said — queued,
undelivered, lost with a dying child. A replacement that cannot act on a prompt
immediately should raise one, because the alternative is silence after the
user's own words appeared on screen, which reads as the message having been
dropped. The codex shim raises it for exactly that reason: `codex exec` runs one
turn and exits, so it cannot steer the turn in flight the way Pi does with
`streamingBehavior: "steer"` — it queues instead, and says so.

### 3.4 The two shapes that matter

**`message.content`** is a string, or an array of parts:

```jsonc
{"type": "text",     "text": "…"}
{"type": "thinking", "thinking": "…"}
{"type": "toolCall", "id": "…", "name": "…", "arguments": {…}}
```

**Snapshots, not deltas.** Every `message_update` carries the whole message so
far, and consumers replace rather than append. This is load-bearing twice:
`collapseReplay` drops a snapshot the next one supersedes (14 MB of a 14.6 MB
transcript), and `projection.ts` keeps only the last. The hub's log leans on it
too: each snapshot is written to disk as a stub (seq, runner cursor, clock) and
only the last of a run whole — see `SessionLog.persistInOrder`. A delta-based
replacement breaks all three and silently corrupts replay.

**Tool results** are `{"content": [{"type":"text","text":"…"}], "details": …}`,
with `image` parts permitted and currently stubbed as `[image]`. Errors are
signalled by a sibling `isError: true`, never by the content.

### 3.5 Derived state — the sharp edges

Three things the hub needs and this protocol does not say, listed so a
replacement can fix them rather than reproduce them:

1. **`streaming` is inferred**, purely from `agent_start`/`agent_end`. There is
   no explicit awaiting-input state, so "done, your turn" is indistinguishable
   from "crashed" and from "blocked on a tool". `session-registry.ts` keeps its
   own `awaitingTurn` set to cover the window between sending a prompt and the
   first event coming back — that is a patch over a missing state, not a
   substitute for one.
2. **There is no prompt origin.** A prompt the hub injects is, to the agent,
   indistinguishable from the user typing — a child that thinks you asked it
   something answers *you*. Building a second agent confirmed this is not a
   Pi quirk: `codex exec resume` takes a prompt and nothing else, so the
   shim has no way to express origin either.

   Wake-up injection shipped anyway (`docs/design/notifications.md` phase 4), with the
   marker in the prompt text as the workaround: the model reads
   `[automated wake-up from watch …, not the user]` because that is the only
   channel there is. The transcript does better — the hub logs a distinct
   `wake_message` event, so the client and `projection.ts` both know without
   parsing prose. A replacement that carries an origin field lets the marker be
   deleted from the text and nothing else change.
3. **There is no context-budget introspection**, so an orchestrator cannot know
   a child is about to compact before handing it more work.

### 3.6 What a replacement need not do

Unknown event types are logged verbatim and rendered as nothing, so emitting
more than this costs nothing and is never required. Nothing in Pi's
remaining surface — session forking and cloning, `compact`, `export_html`,
`get_messages`, `get_fork_messages`, command discovery, the extension UI
channel — is used by this project. Model discovery is the one thing that moved
out of this list: §3.2 now sends it, and an agent that refuses loses the picker
and nothing else. An rpc-only agent with no TUI, theme or
skill discovery would start faster on a compute node and surprise us less.

### 3.7 Blast radius

Four files interpret this vocabulary and no others:

| File | Reads |
| --- | --- |
| `packages/hub/src/session-registry.ts` | `agent_start`/`agent_end`, the `get_state` response |
| `packages/hub/src/session-log.ts` | `message_update`, for `collapseReplay` |
| `packages/hub/src/projection.ts` | everything in §3.3, to render text for another agent |
| `packages/client/src/render/transcript.ts` | everything in §3.3, to render for a human |

If a change to this section does not touch one of those four, either the change
is cosmetic or this table is out of date.

## §4 Read-only local operations API (`/ops/v1/*`)

An optional HTTP/JSON API for local read-only tooling running alongside the hub
on the same machine (for example, a monitoring script or MCP server). Implemented
in `packages/hub/src/ops.ts`.

### Activation and security boundaries

- **Disabled by default.** Every `/ops/v1/*` request returns `404` unless
  `<state>/ops-token` exists as a regular file with no group/world permission
  bits (`chmod 600`), contains at least 16 characters (trimmed), and differs from
  the hub's pairing token.
- **Direct loopback only.** Requests must arrive over a loopback socket
  (`127.0.0.1` or `::1`), carry a loopback `Host` header, and include none of
  `X-Forwarded-For`, `X-Forwarded-Host`, `X-Forwarded-Proto`, `X-Real-IP`, or
  `Forwarded`. Reverse-proxied traffic receives `404`.
- **Read-only with immediate revocation.** Only `GET` and `HEAD` are accepted
  (`405` otherwise), authenticated via `Authorization: Bearer <ops-token>` with
  constant-time comparison and `Cache-Control: no-store`. The token file is
  re-checked per request so deleting or rotating it takes effect immediately.

### Endpoints

| Route | Query parameters | Returns |
| --- | --- | --- |
| `GET /ops/v1/overview` | — | Host statuses, session counts (`total`, `active`, `busy`, `archived`, `dead`, `byHost`, `byState`, `byTaskStatus`), up to 25 active sessions, up to 5 recent failures, and watch summary |
| `GET /ops/v1/sessions` | `host`, `state`, `taskStatus`, `activeOnly`, `q`, `limit` (default 20, max 100), `offset` | Sanitized session summaries (`total`, `returned`, `offset`, `hasMore`, `sessions`); omits internal fields such as `piAccounts` |
| `GET /ops/v1/sessions/<id>/transcript` | Tail mode (default when `since` is omitted and `tail` is not `0`/`false`): `before`, `limit` (default 25, max 100), `maxBytes` (default 24 KiB, range 1–64 KiB). Forward mode: `since`, `limit`, `maxBytes` | Projected transcript entries (`mode`, `session`, `headSeq`, `entries`, plus `olderCursor`/`hasOlder`/`trimmed` in tail mode or `seq`/`truncated`/`hasMore` in forward mode) |
| `GET /ops/v1/watches` | `status` (`live` default, `all`, or a specific watch status), `host`, `sessionId`, `limit` (default 25, max 100) | Watch summaries (`enabled`, `total`, `returned`, `watches`) |
