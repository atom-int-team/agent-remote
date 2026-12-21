# Cross-node Codex handoff

Implemented as a development feature, disabled by default. Enable
`mcodex_handoff = true` on the public `[hosts.lab]` for a controlled deployment
trial with fresh guarded allocations; complete the acceptance checks below
before general rollout. Disabling it hides new moves but leaves recovery of pending moves
available. Existing exec and Pi sessions retain their backends.

The conversation has a durable owner independent of its Remote Agent chat
record. A move changes that owner after verifying an offline import. It never
shares a live SQLite database, copies WAL files between running daemons, submits
an allocation, or sends a continuation prompt.

## Behavior

Details offers **Move to active mcodex node** for an idle conversation. The
destination must already have a healthy allocation. Remote Agent detaches its
idle subscriptions on both nodes; native terminal clients must be closed. If
any loaded thread, queued submission or unresolved work remains, maintenance
refuses the move. Running native work is never intentionally interrupted.

On reconnect, automatic movement is considered only when the original node has
no allocation and another node is already ready. It uses the same guarded
transfer. It does not create a second allocation just to copy the conversation.
The first subsequent interaction attaches to the destination. A successful move
does not by itself start a turn.

During a move the composer is disabled and Details retains progress or the
specific failure. **Retry** recovers a prepared import or finishes activation.
An interrupted partial export/import may instead require **Keep on original
node**, which restores the destination backup before reopening writes. Once
ownership switches, only activation may be retried; rollback is no longer offered.

## Storage and coordination

- `mcodex-handoff.py` serializes transactions on the single designated login
  host. Its journal and immutable private bundles live under
  `~/.agent-remote/handoffs/<transaction>/`.
- Node workers run on the actual source/destination machines. They require the
  allocation lifetime lock, an exclusive client admission lock, and private
  maintenance markers. An expired allocation can be recovered by node SSH under
  the same locks, without submitting a job. A different replacement allocation
  owning that home causes a refusal requiring operator recovery.
- The terminal guard and phone adapter hold shared admission locks for their
  client lifetimes. A fresh allocation attests the installed guard before
  handoff can stop a live daemon. Installing the guard into an older allocation
  is insufficient. See [guard installation](mcodex-client-guard.md).
  The generated batch service must receive `MCODEX_HANDOFF_ENABLED=1` to attest
  the guard; without it normal phone allocations retain their existing behavior
  and refuse handoff. This is separate from the hub's UI setting.
- Export uses SQLite backup on the source node after shutdown. Import writes
  only the selected thread into the destination's separate databases, retaining
  other threads. The private bundle contains full database recovery snapshots;
  treat it as sensitive conversation data, not a shareable export.
- The importer supports the reviewed **managed Codex 0.162.1** schema only.
  Attachments, dynamic tools, delegation links and unsupported auxiliary state
  fail closed. This is not a generic migration tool for future Codex versions.
  Diagnostic rows in the known `logs_2.sqlite/logs` table are not transferred;
  other thread-linked auxiliary tables remain checked.
- Native resume/read/queue checks use the daemon's managed executable with both
  `CODEX_HOME` and SQLite storage explicitly scoped. No `turn/start` is issued.
  A disposable isolated probe confirmed that 0.162.1 resume changes three
  bookkeeping timestamps and appends a settings event. The importer checks that
  these are the only changes, then restores them before exact verification.
  Any substantive change fails closed. Source and target resolved permissions,
  model and effort must also match.
- Hub ownership has preparing/activating phases; the cluster has its own
  transaction-bound owner record. Adapter attachment and writes reject a moving
  thread or an obsolete owner home. Journal rebinding requires the committed
  handoff ID and preserves accepted and unconfirmed submission evidence.

The source snapshot remains preserved. As with pre-existing duplicate histories,
this release does **not** prevent someone manually continuing an old copy from
the native terminal history picker. The ownership fence prevents that through
Remote Agent. Direct execution of the managed binary or the unguarded backup
wrapper bypasses client admission and is unsupported during maintenance.

## Acceptance before enablement

Local coverage includes import/rollback/commit recovery, held locks and private
paths, version/schema refusal, selective history preservation, digest mismatches,
stale ownership publication, lost acknowledgements, journal migration and UI
fencing. Run:

```sh
npm run typecheck
python3 test/mcodex-handoff-store.py
python3 cluster/tests/test_mcodex_handoff.py
python3 test/mcodex-client-guard.py
python3 test/codex-app-server-shim.py
python3 test/mcodex-launcher-routing.py
node test/mcodex-handoff.mjs
node test/mcodex-handoff-registry.mjs
node test/native-handoff-client.mjs
```

During the controlled deployment trial, exercise a disposable thread on the installed
managed daemon through the real hub and fresh guarded allocations. Verify:

1. Native resume preserves full history and resolved model/effort/permissions;
   native initialization does not invalidate the exact stored-history checks.
2. An open terminal client or busy thread refuses transfer without stopping work.
3. Close all clients, move both directions, reconnect, and submit exactly one
   explicit test prompt. No prompt occurs during either move.
4. Lose the transfer and acknowledgement responses separately; restart the hub
   and adapter; verify recovery offers the right action without duplicate writes.
5. Expire an allocation during maintenance, then finish or roll back through
   node-local recovery. Verify unrelated conversations survive every case.
6. Confirm private permissions and fences across startup, failure and cleanup.

An isolated test on cnode05 with the installed 0.162.1 binary completed export,
import, native resume/read, sealing, exact verification and commit. It used
same-node read-only SQLite backups and private temporary homes, issued no
prompts and removed its temporary files. The isolated test does not replace real hub/fresh-allocation checks.
General rollout remains gated on the full failure-injection checklist above. Build matched artifacts with
`scripts/package-mcodex-release.py`; installing the helpers does not install the
terminal guard, restart allocations, or enable the feature.

## Personal lab deployment trial (2026-10-24)

The matched hub/client and private cluster helpers were deployed for the
operator's lab account. Both old idle allocations were retired through mcodex;
fresh allocations attested the private client guard. Other hub accounts retain
the default disabled setting.

A disposable legacy-history thread moved cnode04 → cnode05 → cnode04 through
the actual WebSocket/hub path. Both moves retained the native thread ID, exact
verified history and resolved settings, and started zero turns. The initial
explicit prompt produced one native acceptance and one completed turn; multiple
user-message snapshots were revisions of the same native item.

Live acceptance exposed and fixed: the trusted /home alias in maintenance
mailbox paths, an idle check for loaded paginated histories, read-only browser
attachment during a pending move, and the adapter-startup/maintenance race.
Refused transactions were explicitly rolled back before another attempt; the
client admission fence prevented maintenance from stopping an attached client.
Full selected-thread history validation remains required.

The deployment does not enforce a cluster-wide allocation singleton. Explicit
terminal node choices can still create allocations on both nodes. Automatic
conversation movement is used when the former allocation is absent and another
node is ready. Lost-response and expiry-during-maintenance cases have local
regression coverage; a complete live fault-injection campaign is still required
for general rollout.

After the round trip, the idle cnode04 allocation was stopped via mcodex.
Reopening the same chat automatically transferred it to the sole cnode05
allocation, with zero turn starts and no replacement cnode04 job. After a hub
restart and reconnect, one explicit continuation prompt produced exactly one
native acceptance, one user turn, and one completed answer. Private socket
permissions, helper checksums, and hub/client checksums were checked after
publication.
