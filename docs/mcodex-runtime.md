# mcodex phone allocation runtime

Cross-node conversation movement is separately gated by `mcodex_handoff`.
See [handoff behavior, recovery and acceptance](mcodex-handoff.md).

This backend is a development opt-in through `mcodex_nodes`; it is not enabled on existing hosts automatically. Review staging results before changing a production launcher.

The `mcodex` host runner requests allocations through
`python3 ~/.agent-remote/bin/mcodex-ensure.py --node <node>` on the cluster
login node. Python >=3.9 is required. Configure `mcodex_python` on the public
host (for example `/home/alice/miniconda3/bin/python` if the login node's system
`python3` is too old), and optionally set `mcodex_login_host` (or export
`MCODEX_LOGIN_HOST`) to require allocation locking on one specific login
hostname. It never submits or cancels Slurm jobs itself and its shutdown
only closes the tunnel. Each node uses a distinct singleton job name
`codex-<node>`; pending jobs are reused under a per-user/node login-host lock.
The helper prints exactly one JSON object and supports `--probe` without creation.
Omitting `--node` requires `--nodes` (or `MCODEX_NODES`), reuses a healthy or
pending node, and otherwise prefers available CPUs with lexicographical tie break.

Phone access requires a bridge started **inside the batch owner**, after daemon
health succeeds. Existing jobs are never adopted. The refusal is:

> This allocation predates phone access. Restart mcodex after its work finishes.

`mcodex-bridge.py` supervises `runner.py --socket … --idle-timeout 0` in the
allocation and publishes `job-<id>.phone.json` in the existing Slurm state
folder. Its control socket is under a private node-local temporary directory.
The descriptor includes job/node identity, runtime generation, owner PID and the
managed binary path/version returned by `codex app-server daemon version`.
The hub uses a private local Unix SSH forward and passes the managed binary
path to agent children through `AGENT_REMOTE_CODEX`, together with the managed control socket, binary version, node and runtime generation. Allocation expiry comes from Slurm EndTime. Daemon restart changes the runner generation and invalidates stale approvals. It never starts a second
daemon. Thread attachment happens separately in the native adapter and can join
an active terminal conversation without interrupting it.

## Prepare the optional launcher integration

This repository does not deploy or modify canonical cluster launchers. Copy
`<codex-lib-dir>/{mcodex,persistent-job}` (default `~/share/codex/lib`)
read-only into a local source directory, then run:

```sh
python3 scripts/prepare-mcodex-phone.py SOURCE_LIB OUTPUT_DIR --login-host LOGIN_HOST --nodes node01,node02 > phone-launchers.patch
bash -n OUTPUT_DIR/mcodex OUTPUT_DIR/mcodex-persistent-job
```

Review `phone-launchers.patch` and the generated scripts. The preparer refuses
unexpected canonical source layouts. Install the reviewed generated service as
`~/.agent-remote/bin/mcodex-persistent-job`, together with the cluster Python
assets. The canonical helper directory remains `<codex-lib-dir>`; node-home,
cache and persistent daemon cleanup continue to come from that directory.

The generated `mcodex` preserves default terminal behavior. Explicitly setting
`MCODEX_PHONE_ACCESS=1` (optionally with `-w NODE`) routes ordinary persistent attach/start
through the same ensure helper before the existing terminal attach logic.
Management and ephemeral modes retain the canonical behavior. Phone mode refuses `-n` because it requires one persistent allocation per node. Existing terminal-only allocations still attach through the original terminal path; the phone refuses them. Set `MCODEX_PYTHON` or `CODEX_HISTORY_PYTHON` to select the reviewed Python interpreter.
Enable only after installing and reviewing all generated files. A phone-enabled
allocation stays alive until mcodex stop or the Slurm walltime, even if the hub
or terminal disconnects.

Validation: `python3 test/mcodex-runtime.py` tests login-host enforcement,
pending reuse, node-specific singleton submission and legacy refusal.

## Compatibility and release gate

The installed managed daemon 0.162.1 fails to resume its default paginated
history backend (`list_turns is not supported yet`). New development threads
request legacy history explicitly; existing incompatible threads fail with an
explanation. There is no exec fallback. Repeated `clientUserMessageId` values
are **not idempotent** on this version: the native journal never resubmits an
ambiguous write. See [the measured results](design/codex-native-prototype.md).

Production enablement remains blocked on the shared-history compatibility
failure and the unverified lifecycle/request acceptance cases. Guardian
overrides show an explicit unsupported-version explanation. No API is inferred
from an ordinary CLI version; proxy and schema discovery use the managed binary.

The public host's optional `mcodex_nodes` setting is the development gate. Keep
it absent in production until those checks pass. For rollback after a trial,
retain `mcodex_nodes` and set `mcodex_new_sessions = false`: future chats use the
original backend, while hidden hosts, native bindings and canonical history
remain available. Never rewrite saved sessions onto the exec backend.

## Build a matched review artifact

After local tests, with read-only copies of the canonical launchers in
`SOURCE_LIB`, run:

```sh
python3 scripts/package-mcodex-release.py /tmp/mcodex-release.tar.gz --launcher-source SOURCE_LIB
```

This builds both workspaces and packages hub/client output, existing cluster
assets, native helpers, generated launchers, and a SHA-256 manifest. It makes no
network calls or service changes. The manifest marks the package development
only. Inspect `launcher.patch`; compare every installed component with the
manifest when deploying a matched release.

The general cluster installer can install the new helpers using
`--with-mcodex --mcodex-python /path/to/python3`. That flag
does not alter mcodex launchers or enable the hub backend. The general installer
can submit its usual verification allocation; packaging and the standalone
launcher preparer do not submit jobs.

## Controlled cutover and live deployment

Do not attach a bridge to an existing allocation. Before a cutover, inspect all
loaded daemon threads and pending requests on each relevant home, including
terminal clients; a remote-agent idle indicator alone is insufficient. If any
work or request is active, leave the allocation running. Once verified idle,
stop the old allocation through mcodex and start through the reviewed ensure
path. Validate job/node/home/generation, the Unix tunnel handshake and resolved
native permissions before making a trial thread available.

On a shared multi-user VPS deployment under `/opt/agent-remote/app` with
per-user hub processes, `agent-remote-publish` restarts **all users**, so it is
unsuitable while other users are active. Keep any staging checkout separate from
the live service, and use a targeted administrative install/restart or a
coordinated idle window for matched live deployment. Do not use a client-only
copy to deploy this protocol change.

History ownership is stored separately under the hub's `codex-ownership/` state
directory; retain it across removal, rollback and hub replacement. Native
submission journals remain in the cluster user's private
`~/.agent-remote/native-submissions/`. Back up both with normal per-user state.

## Development trial deployment (2026-10-23)

During a controlled development trial on a multi-user VPS (`/opt/agent-remote/app`),
only a single test account enabled `mcodex_nodes` and `mcodex_new_sessions = true`;
other accounts retained their existing backend configuration. The native tunnel
reused the existing Slurm SSH identity and compute-node known-hosts conventions.

Prior application artifacts and user configuration were backed up before the
trial. This trial does not remove the compatibility limitations above. To stop
routing new Codex chats through mcodex, retain the configured nodes and set
`mcodex_new_sessions = false`, then reload the hub through its normal supervisor.
Existing native session bindings and their history must be retained.

On the primary test node, the private socket and stable runtime generation were
checked across repeated bridge polls. An authenticated request through the
deployed hub created a new native thread, received native acceptance, and
rendered the expected assistant reply; the verification chat was then archived.
The private `~/.local/bin/mcodex` entry point invoked the phone-aware launcher
while shared canonical launchers remained unchanged. Initial daemon startup on
a second node failed during SQLite initialization and was not claimed healthy;
no conversation database was removed or recreated.

Live checks found and fixed two startup issues: bridge health polls now use the
managed executable identified by the private batch health metadata, rather than
rerunning the terminal wrapper; hub startup submits once and then only probes
that allocation, reporting exit/replacement instead of resubmitting silently.
The cluster's owned app directory was hardened to `0700`. Derived catalog cache
records remain private and atomic but no longer issue an unnecessary filesystem
sync for every cache entry.

## Node availability during selection

New-chat and unpinned terminal selection now check Slurm node state before
reusing allocations. Drained, down, reserved, unresponsive, and unknown nodes are
excluded even if they have a pending job or stale descriptor. Eligible ready
allocations are reused first, followed by starting jobs. Otherwise free capacity
wins over a pending job on a full node; eligible pending allocations are reused
before submitting another on equally available capacity. Busy eligible nodes can
still queue work when neither node has free capacity. cnode04 breaks equal ties.

Explicit history bindings stay on their selected node. Existing queued jobs on
unavailable nodes are preserved, and the phone status includes the node state,
scheduler reason, and explanation that the conversation stays on that node.
An explicit request for a new allocation on an unavailable node is refused.
The helper rechecks availability under the node's allocation lock before submit.

### Live text and work updates

The adapter accumulates app-server text deltas into message snapshots and forwards
those snapshots immediately. Exposed reasoning summaries, plans, command activity,
and tool output use the same transcript controls as other agents. It does not
invent reasoning when the daemon supplies none.

Legacy `thread/read` uses synthetic message IDs and can omit work items. While a
turn streams, its live message IDs are authoritative for display. On completion,
the saved message snapshot replaces those live aliases by turn membership, never
by matching text. Live work items are retained separately, including across hub
replay. A reconnect initially restores saved messages; the current turn switches
to live output when new native message events arrive, and its complete saved
messages are restored when the turn finishes. This also avoids appending a delta
twice when a history read overtakes queued notifications.

Regression checks: `test/codex-app-server-shim.py`, `test/transcript-order.mjs`,
and `test/streaming-client-browser.mjs`. The browser test checks that successive
partial text is visible before message completion for both Pi snapshot and delta
protocol shapes.

### Stable activity presentation (2026-10-24)

Canonical message replacement retains the ordered presentation slots of live
messages instead of appending all saved messages after the tool activity. Role
metadata and ordered membership from older logs support replay without comparing
message text or changing delivery acceptance. Native IDs remain the reconciliation
keys. Exposed reasoning survives completion notifications with empty bodies, and
turn completion settles activity whose item completion was missed. Interrupted
calls are labelled stopped. Native thinking disclosures retain their identity when
finished, and only the current activity group narrates the live turn.

Validation includes a replay of the affected conversation and the built PWA in
Chrome: commentary/tool/answer order and an expanded activity disclosure survive
canonical replacement; streaming remains incremental. Focused regressions live in
`test/activity-render-state.mjs`, `test/native-client.mjs`,
`test/codex-app-server-shim.py`, and `test/streaming-client-browser.mjs`.

### Resume startup health fix (2026-10-24)

A trial job targeting the secondary node's saved home while the primary node was
active exposed that the generated batch service merged daemon-version stderr into
its JSON health file. A stale-temp-directory warning made bridge startup fail
with JSONDecodeError. The generated service now keeps diagnostics in the batch
log and writes only stdout to the private health file. Strict bridge JSON
validation is unchanged. `test/mcodex-launcher-routing.py` exercises the actual
warning/redirection and checks JSON parsing and 0600 permissions. Replacing the
private service copy atomically allowed the replacement allocation to reach
private-socket readiness.

### Adapter recovery and reconnects (2026-10-25)

An adapter that exits while its session is live is reopened after 1 s, 5 s and
30 s. Its last stderr line, typically the startup refusal, is shown as the
session's status. If it still cannot start, the session becomes History with
that reason. An adapter that stayed up for a minute gets a fresh set of
attempts. A daemon turn keeps the session busy until the reopened adapter
reports it, because the turn outlives its subscriber. Resuming an archived
session that reopens a still-running adapter sends `reattach`, which cancels
the detach the archive requested.

Idle phone sessions reconnect after a tunnel drop while their allocation is
still running (heartbeat `expiresAt` in the future, not released), so approvals
requested by terminal turns still reach the phone. These background
reconnects run `mcodex-ensure.py --probe` only and never submit. A probe that
finds no allocation stops the rebuild until the next message. A wait for an
allocation stops after 30 minutes, or as soon as no conversation on that node
needs it. The queued job is left for mcodex to reuse.

The bridge restarts the runner only after three consecutive failed
`daemon version` checks, or when the daemon identity changes. The runner stops
all adapters within one shared 5 s grace period, so the bridge's 15 s wait
never orphans an adapter that still holds its journal lock.

The catalog scans the compute homes named by the hub's `--compute` argument
(the host's `mcodex_nodes`) plus the login copy. Ownership accepts exactly
those nodes. Deploy the hub and the cluster helpers together: an older catalog
rejects `--compute`. A rollout appended to during a read is read up to the size
it had when reading began. Only a replaced or rewritten file still refuses an
owner decision. History rows show their durable pin. Continuing an unowned
thread lets the hub choose among compute copies instead of sending the newest
copy, which may be a login one. A `session_start` with a `threadId` runs on the
thread's pinned or newly claimed node.

Regression checks: `test/mcodex-native-lifecycle.mjs`,
`test/mcodex-startup-failure.mjs`, `test/mcodex-bridge-supervision.py`,
`test/codex-history-catalog.py`, `test/codex-app-server-shim.py`,
`test/codex-ownership.mjs`, `test/mcodex-native.mjs` and
`test/mcodex-handshake.mjs`.

Follow-up safety fixes: automatic adapter reopen attempts also remain probe-only,
including when the connection drops during asynchronous preparation. They cannot
submit an idle replacement allocation. After native prompt dispatch, unexpected
transport, acknowledgement, or acceptance-journal errors report **Delivery
unconfirmed** and retain the pending submission across adapter restarts. Failure
to persist the initial pending record prevents dispatch entirely.

Catalog summaries and normalized histories now use the same initial byte
snapshot. Concurrent growth is accepted only after verifying the unchanged
prefix hash; a write during that verification retries the read. This prevents a
same-inode rewrite that also grows the file from hiding divergent history.

### Composer context usage

Native Codex sessions use the same context ring and details popup as Pi sessions.
The adapter maps `thread/tokenUsage/updated` into the shared stats format using
`last.totalTokens` and `modelContextWindow`. Cumulative usage, cache subtotals,
and reasoning subtotals are not added to the latest request's total.

Usage updates refresh the ring during a turn, including terminal-origin turns.
Before the first reading, after an adapter restart, after a model change, or
when Codex omits its context limit, the indicator waits for fresh telemetry.
Compaction clears the previous count until a new usage reading arrives. A hub
reconnect queries the surviving adapter's latest snapshot. No prompt is sent to
obtain usage, and the indicator updates at Codex's reporting cadence.

### Native subagents in the session tree

Codex subagents reuse the existing Atom/Pi child-session tree, activity cards,
conversation view, and parent backlink. Discovery uses native `subAgentActivity`
and `collabAgentToolCall` items, corroborated against the child's recorded parent
thread. Tool completion only completes the interaction; the child's own native
turn state determines whether its session is working.

Each view subscribes to the existing thread in the parent's home. Opening or
reconnecting a view only probes the existing allocation, never submits compute,
and does not send a prompt. Nested children retain their hierarchy. Archive and
removal detach the view without interrupting native work; parent replay does not
recreate a removed view. Removed view bindings remain in the parent's metadata.

Live disposable-thread checks on managed Codex 0.162.1 confirmed that
`thread/read` and `thread/resume` work for native v2 subagents, including child
completion events. These children report `canAcceptDirectInput: false`;
`turn/start` and `turn/steer` both reject with “direct app-server input is not
allowed for multi-agent v2 sub-agents”. `turn/interrupt` succeeds, but does not
necessarily resolve the parent's wait immediately. The initial UI therefore
offers viewing and reconnecting only; send instructions through the parent.
The hub and adapter both enforce the view's read-only status.

Independent handoff of a child or a discovered subagent tree is disabled: the
current handoff implementation migrates one thread, not the complete tree.
Regression coverage includes `test/native-subagent-registry.mjs`,
`test/native-subagent-client.mjs`, `test/native-subagent-browser.mjs`, and the
adapter tests.

### Subagent transcript boundaries

A Codex child view hides inherited parent turns, using shared native turn IDs
from the validated parent thread (including paginated history), not text or file
timestamps. The adapter retains that classification in its journal and reports it
in native state. The hub filters previously logged inherited items before replay,
history folding, and lazy activity reads; the client also removes them from an
already open transcript. Scrolling back cannot restore them. Neither the native
rollout nor the hub log is deleted. The parent backlink remains the way to read
the earlier conversation. Child-owned turns remain visible even if they repeat
exactly the same text as a parent message.

### Branch review corrections (2026-10-25)

Viewing a conversation and restoring an interrupted view after a hub restart
only probe existing compute. Explicit sends/resumes can request allocation
startup; if one joins a background probe that reports no allocation, it retries
with its own startup authorization. Handoff completion reconnects unfenced
views on both nodes using probe-only startup, including unrelated conversations.

An explicit native `thread/start` refusal clears the creation journal flag;
transport loss keeps it uncertain. Prompt failures before the runner write are
reported as not sent. Lost acknowledgements after a write remain unconfirmed.

Deferred archive detach opens are attach-only and retain the native binding
environment. Removing an unreachable native view leaves a private durable
cleanup record under `stateDir/native-detaches`. Cleanup reattaches only to a
surviving adapter and sends detach; it never creates an adapter, submits compute,
interrupts native work, or removes native history. Native acknowledgement or
proof the adapter ended clears the record. Pending cleanup retries on startup,
reconnection and the supervisor tick, independently of the deleted chat record.

History verification accepts further appends while hashing the original prefix,
without caching a growing file. Prefix mismatches, replacements, truncations,
and observed same-size rewrites are still rejected. Ownership reads share a
bounded cache keyed by file identity, size and nanosecond modification/change
times; locked writes still reload the file. Handoff probes use the configured
partition and the internal host's job name.

Replay clears a completed handoff from the composer. Missing legacy context
telemetry is unavailable; explicit native null-token snapshots remain waiting.
Rendering compares item fields and immutable argument references rather than
serializing historical message/tool bodies on every redraw, while still
detecting same-length text changes.

Regression coverage includes `test/native-review-regressions.mjs`, the adapter,
catalog, ownership, handoff and context tests, and the real-browser streaming,
send-order, activity, connection-popover and subagent tests. These corrections
were built and tested locally; they do not enable or deploy Claude integration.
