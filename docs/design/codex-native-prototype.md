# Managed Codex app-server compatibility probe

Tested 2026-10-23 against the existing managed **0.162.1** daemon on `cnode04`,
using its generated experimental protocol schema. No daemon, allocation, or hub
was restarted. No deployment or global config change was performed. Model input,
settings changes, steer, interrupt, queue changes, and archive touched only newly
created disposable threads with cwd `/tmp`. Existing threads received no input.

The [official app-server documentation](https://developers.openai.com/codex/app-server)
describes the initialize, thread, turn, notification and approval protocol. The
results below are observations of this installed daemon; schema availability did
not guarantee that its storage backend implemented a method.

## Reproduce

```sh
python3 test/codex-app-server-live.py --counts-only --all-node-counts
python3 test/codex-app-server-live.py --run --node cnode04
python3 -m unittest discover -s cluster/tests -p test_codex_app_server.py
```

The live script is opt-in, makes actual model calls, archives its own test threads,
and closes only its SSH/proxy children. It connects through `ssh lab`, then
`ssh cnode04`, to the managed `codex app-server proxy --sock …` endpoint.
A fresh-proxy handshake never requires credentials in the script or its output.

## Observed behavior

| Check | Result |
| --- | --- |
| Managed proxy transport | Raw RFC6455 WebSocket bytes over stdio; **not JSONL** |
| Initialize version | `codex-tui/0.162.1` |
| Ordinary terminal CLI (separately measured) | `~/.local/lib/codex-official/bin/codex --version`: `codex-cli 0.162.1`; matching today does not make it the protocol source |
| Inherited model / effort / tier | `gpt-6.1-sol` / `medium` / `priority` |
| Inherited approval policy / reviewer | `on-request` / `auto_review` |
| Inherited sandbox at existing `/tmp` cwd | `workspaceWrite`, network disabled, empty additional writable roots |
| Inherited sandbox at new unfamiliar cwd | `readOnly`, network disabled, active profile `:read-only`; reviewer `auto_review`, policy `on-request` retained |
| Default history mode | `paginated` |
| Fresh thread metadata read | `thread/read {threadId}` succeeds before the first turn |
| Fresh thread full history | `thread/read includeTurns:true` and `thread/turns/list` fail `-32600`, not materialized before first user message; queue/list succeeds empty |
| Second client resumes before first turn | Fails `-32600`, `no rollout found for thread id` for both ephemeral and durable threads |
| Default paginated thread resumes after first turn | Fails `-32601`, `list_turns is not supported yet` |
| Explicit disposable `historyMode:"legacy"` | Supports the operations below |
| Two proxies on one legacy thread | Both receive `turn/completed` |
| Conversation settings | `thread/settings/update` effort change appears on the other subscriber and survives proxy disconnect/reconnect |
| Duplicate `clientUserMessageId` | Returns the same active turn ID **but appends two userMessage items** |
| Native queue | `thread/queue/add`, `/list`, `/delete` succeed; `thread/queue/changed` reaches both subscribers |
| Queue response shape | `queuedSubmission` has `id`, `clientUserMessageId`, `input`; list uses `data` |
| Steer | `turn/steer` accepts `expectedTurnId` and returns `turnId` |
| Interrupt | `turn/interrupt` on own active turn succeeds; replay shows `interrupted` |
| Last subscriber disconnect | Closing both proxies leaves own active turn running; reconnect/resume replays it as `completed` |
| History replay | Legacy `thread/turns/list`, `itemsView:"full"`, ascending order returns stable turn/item IDs |
| Benign inaccessible-path approval probe | Completed; no automatic-review events were observed |
| Daemon restart / delivery across restart | **Unverified**; shared daemon intentionally left running |
| Guardian denial and override | **Unverified**; the harmless fixture did not elicit a guardian denial |

A separate permission-inheritance probe created the owned empty directory
`/tmp/agent-remote-unfamiliar-dax3jiz3`. A read-only check confirmed that its exact
path was absent from the node's config without printing config content. Starting
a disposable legacy thread there, with all permission fields omitted, resolved
to `on-request`, `auto_review`, and `readOnly` with network disabled, unlike the
existing `/tmp` cwd's `workspaceWrite` policy. No model prompt or tool ran. The
proxy was closed and the empty directory removed. The adapter must preserve this
cwd-dependent policy rather than impose a fixed workspace sandbox.

The approval fixture uses only `sudo -n cat` on an unpredictable, deliberately
nonexistent `/root/agent-remote-prototype-…-does-not-exist` path. It does not search,
read another path, or write files. Absence of review events is not evidence that
automatic review is disabled or that an override would work.

## Integration consequences

1. Managed proxy clients must use `Rpc(..., websocket=True)`. A private standalone
   `codex app-server` retains JSONL transport. The binary transport validates the
   upgrade, masks client frames, handles fragmentation/control frames and bounded
   lengths, and dispatches events separately from the response reader.
2. Preserve inherited approval, reviewer and sandbox settings. New phone threads
   can explicitly request legacy history for this release. Existing paginated
   threads require a clear compatibility error; silently rewriting their history
   contract or restarting the shared daemon is not validated.
3. A fresh thread has a native ID before its rollout can be resumed. Persist this
   identity promptly. Do not create another thread after an ambiguous creation or
   resume failure. The ownership index supports a provisional empty pin and seals
   it when the first real rollout appears.
4. The daemon's client message ID does **not** provide exactly-once submission.
   Keep a durable journal, serialize submissions, and treat an unacknowledged
   write as delivery unknown. Never automatically resend across connection or
   daemon generations. Reconcile native items and queue state first.
5. Reconnect using the same owner home and native thread ID. Proxy lifetime and
   daemon thread lifetime are separate. The prototype validates proxy disconnect
   survival; it does not validate daemon restart survival.
6. Guardian denials should remain visible without claiming that an override is
   supported. A new user-requested turn can be distinguished from an override.

## Read-only cutover snapshot

Before live test input, the managed catalogs reported:

| Node | Loaded threads | Active threads | Pending approval threads |
| --- | ---: | ---: | ---: |
| cnode04 | 0 | 0 | 0 |
| login-node | 0 | 0 | 0 |
| cnode05 | Unavailable | Unverified | Unverified |

On cnode05 the expected shared managed binary was absent. Its ordinary wrapper
also refused operation outside an `agent` allocation. No override was applied,
and no daemon was started. The snapshot therefore does **not** establish that
all possible sources are safe to restart or cut over. Counts exclude transcripts,
titles, paths and input from existing conversations.

## Private Unix transport prototype

A separate, temporary runner was exercised on cnode04 through a strict-checking
OpenSSH jump via the verified login alias. The compute-node host key was read
from the login account's existing trusted `known_hosts` entry and copied into a
private temporary local file. No host checking was disabled, and the existing
allocation runner was neither contacted nor replaced.

The temporary runner bound only a node-local Unix socket. Its directory was
mode 0700; its socket and atomic endpoint descriptor were mode 0600. Inspection
of that runner's own `/proc/<pid>/fd` socket inodes against the TCP and TCP6
LISTEN tables found **no TCP listeners**. A local Unix listener, also mode 0600
inside a private directory, forwarded directly to the remote Unix socket with
`ssh -L local_socket:remote_socket`, `StreamLocalBindMask=0177`, and
`StreamLocalBindUnlink=no`.

The test completed a runner `hello` exchange and checked the announced runtime
identity and generation. It then opened the actual staged adapter against the
managed daemon and waited for the runner's agent-readiness handshake, followed
by an explicit adapter `get_state` response. The response reported the managed
version, authoritative node home, and inherited model, effort, approval policy,
reviewer, and sandbox. No prompt or model/settings update was sent. The initial
attempt exposed the fresh-thread `includeTurns:true` failure described above;
the successful repeat used the narrowly scoped “not materialized” fallback to a
metadata-only read. Other full-history failures remain errors.

Only the test's own runner, adapter and SSH forwarding processes were stopped.
Its local and node-local temporary files were removed, and the remote socket's
absence was verified before directory removal. The native test thread had no
user turn or materialized rollout. The shared daemon and existing conversations
were left running.

This proves same-user Unix forwarding, permissions, process-owned TCP absence,
runner protocol readiness, and actual adapter initialization for a fresh legacy
thread on this daemon. It does **not** prove access denial from another UID,
since no safe second-user test context was available. It also does not validate
daemon replacement, cross-generation turn delivery, paginated attachment,
real approval denial/override, or deployment of the production bridge. Those
limits remain rollout gates rather than implied successes.

## Restored approval response channel limit

Pending native request cards are persisted with their exact method, parameters,
thread/turn identity, and daemon generation. A browser reload can reuse the live
adapter's response channel. After an adapter/proxy restart, persisted cards are
restored **read-only** until a fresh native request replay confirms the response
channel. A matching numeric request ID alone is insufficient: replies require
the current generation and the observed request turn. Foreign or unscoped
subscriber requests are ignored; unsupported requests for this thread remain
visible with an instruction to answer in mcodex. Neither case sends an automatic
error, decline, or cancellation to the daemon.

Actual daemon reissue behavior for a pending approval after proxy replacement
has not been demonstrated. Actionable pending-approval restoration therefore
remains a rollout gate. Persisted display and fail-closed replies are covered by
fake-RPC tests; those tests do not establish that the daemon reissues requests.
The browser tests additionally verify that native token/model/queue updates
preserve the same question DOM and the user's unfinished answer.

## Managed version compatibility contract

Managed attachment is explicitly allowlisted to the observed **0.162.1** release.
The adapter first checks that the selected proxy binary matches the bridge's
expected daemon version, then requires that version in its compatibility set.
An unknown upgrade fails before RPC initialization with instructions to continue
using mcodex and review the generated schemas and native compatibility probes.
The development allowlist is not a general stability claim and does not remove
the rollout gates above. Extending it requires fresh evidence for framing,
read/resume/history mode, settings, requests and turn/queue behavior. Standalone
private-server test mode does not use this managed-version gate.

## Four-home real history catalog smoke

A read-only smoke on the login node staged only `codex-history-catalog.py` and
`codex-threads.py` in an owned private `/tmp` directory, then ran the real catalog
against the base home and the cnode04, cnode05 and login-node homes with
Python **3.12.9**. The temporary directory was removed afterward. Output contained
only these aggregates; no titles, transcript text, or thread IDs were printed.

| Measurement | Result |
| --- | ---: |
| Unique threads | 213 |
| Owned | 49 |
| Unowned | 66 |
| Conflict | 97 |
| Browse-only | 1 |
| Grouped threads with multiple independent source copies | 163 |
| Wall time | 41.474 s |
| Peak resident memory | 51,308 KiB (about 50.1 MiB) |

All reported source homes and hardlink-alias homes were canonical. The cnode04
home matched the absolute home returned by the managed daemon's initialize
response. The run was bounded by a 55-second wall timeout, a 45-second CPU limit,
a 96 MiB resident-memory watchdog, and 80 MiB additional virtual-memory allowance
after interpreter imports. An earlier fixed 128 MiB virtual-address limit was too
small for the Conda interpreter's mappings and failed during imports; this was
not a catalog-data memory failure.

The measured full scan is too expensive to repeat before every message: 41 seconds
approaches the history SSH timeout. A production cache should reuse fingerprints
of unchanged files, with size/mtime serving only as cache invalidation signals;
substantive record sequences must remain authoritative for ownership. These
measurements do not validate a cache, and none was installed during this smoke.

Each live adapter connection also assigns a fresh request-generation token,
combining the daemon generation with a new random identifier. Request cards
carry this token; native lifecycle state continues to carry the daemon
generation. Reusing the same native request ID and turn after a proxy restart
cannot authorize an old browser card, even when the daemon itself did not
restart. Restored cards retain their old token and remain read-only until a
fresh native replay replaces them.

## Catalog cache implementation

The catalog now caches each file's summary, normalized substantive-record digests,
activity timestamp and ordinal boundary. The default location is the canonical
home's private `~/.agent-remote/codex-history-cache`; tests can select
`CODEX_HISTORY_CACHE_DIR`. Records are written atomically with mode `0600` inside
a validated owned `0700` directory. Symlinks, unsafe ancestors and nonprivate
cache entries are rejected. Concurrent identical writes use separate temporary
files and can safely replace one another.

The signature includes device, inode, size, nanosecond mtime and nanosecond ctime.
Those fields only invalidate cached derived data; ownership still compares the
substantive-record sequences. A same-size rewrite that preserves mtime is caught
by ctime. A file that changes during parsing raises an explicit retry error
instead of contributing a mixed snapshot to an ownership decision. Targeted
read/inspect/status calls skip unrelated UUID-suffixed rollout filenames, while
still checking hand-renamed files whose IDs require their metadata. Inspect uses
the cached ordinal boundary.

Twenty filesystem fixtures pass, including cache hits that avoid parsing,
same-size rewrites with preserved mtime, moving-file rejection, private modes,
symlink rejection, corrupt-cache recovery, concurrent duplicate cache writes, and
compact list summaries that omit per-record evidence while inspect retains it.

A bounded real cold/warm cache follow-up did not produce timing: its SSH command
exceeded the local deadline, and a later representative-sample attempt could not
even start the selected Conda interpreter within 15 seconds. Basic SSH remained
reachable. The full staged fixture was subsequently confirmed absent, and empty
sample directories were cleaned. No production cache was installed. Real warm
latency therefore remains unverified; the earlier full uncached measurement is
the only complete production-data timing.

The planned aggregate first-divergence diagnostic was blocked by the same remote
responsiveness issue before it read sample data. The 97 conflict classifications
must remain conservative: current evidence does not establish whether every
branch reflects substantive independent activity or whether a previously unknown
migration-only field contributes. No conflict was automatically collapsed, and
explicit source selection remains required.

## Authorized trial deployment follow-up

During the later authorized trial, the deployed reader initially rejected its
cache path. Directory metadata identified the exact blocker: the owned
`~/.agent-remote` directory was `0775`; the canonical home and BeeGFS ancestors
were `0755`. The app directory was explicitly hardened to `0700` and its cache
created as `0700`. The strict validator was retained. The opt-in installer now
checks ownership and refuses symlinks before applying those private modes; its
functional regression also verifies that a symlink target is untouched.

One subsequent deployed compact LIST exceeded its 45-second bound under the
reported BeeGFS congestion and returned no page. To reduce unnecessary shared
filesystem commits, derived cache records now flush and close before atomic
publication without a per-entry fsync. Missing or corrupt derived caches are
recomputed; durable ownership and submission journals retain their durability
checks. The updated catalog helper was deployed atomically and its checksum
verified. A focused regression forbids fsync in the derived cache writer while
still checking private atomic cache output. Further live browsing checks were
held until the native runtime completed its startup/readiness checks.

After runtime readiness and its separate disposable-turn exercise completed, the
coordinated deployed browsing check succeeded. It did not send native input or
choose a history owner. Only aggregate results were printed:

| Deployed operation | Result | Wall time including SSH |
| --- | --- | ---: |
| Initial compact LIST with 45-second remote bound | Timed out; no page | 50.003 s local deadline |
| Authorized 55-second follow-up after partial cache fill | 5 threads, all owned, `hasMore:true`, 4,463 bytes | 50.892 s |
| Fully warm compact LIST | Same 5-thread page, `hasMore:true`, 4,463 bytes | 13.771 s |
| Targeted inspect from returned page | Owned source evidence and valid ordinal boundary | 0.791 s |

LIST source summaries omitted the per-record digest arrays; targeted inspect
retained them for ownership validation. The deployed history path is functional
within the hub's 60-second SSH limit once usable cache data exists. Initial
latency remains close to that limit, and warm browsing still took about 14
seconds during the reported BeeGFS congestion. This establishes a slow but
working trial behavior, not an instant-response performance guarantee. No more
catalog scans were launched after this bounded verification.

## Deployed bridge trial

The deployed phone-enabled bridge was then exercised on cnode04, using the
published allocation descriptor rather than a separate temporary runner.
Strictly verified stream-local SSH forwarding, exact descriptor/hello identity,
node-local directory mode 0700, socket mode 0600, and absence of TCP listeners on
the bridge runner were confirmed again. The deployed native adapter initialized
using its **default** submission journal under the canonical home directory and
reported inherited native settings. A fresh disposable legacy thread accepted a
native start and steer; its native history confirmed completed output.

For a deterministic Stop check, another disposable thread was explicitly asked
to execute only the harmless `sleep 30` command with its inherited approval and
sandbox policies. The native `commandExecution` item was observed running before
Stop targeted that exact turn. The interrupt RPC succeeded, native state became
`interrupted`, and explicit Continue became available. No permission or settings override was used. The test command did not modify
files, and no prompt was automatically retried. Only the
test adapters and their exact journal files were removed, and the disposable
threads were archived. The batch-owned bridge and shared daemon stayed running.

Fast text-only turns had previously finished before Stop could interrupt them;
the daemon correctly rejected those stale attempts with “no active turn.” They
were not counted as active-turn Stop validation. The repeatable smoke tool is
`test/mcodex-live-smoke.py`; use an existing ready descriptor and
`--exercise --sleep-tool` for the deterministic check. It does not submit jobs
or restart allocations. Pending-request replay, real guardian denial/override,
different-UID socket access, alternate-node readiness, and allocation-expiry
recovery remain outside this particular live trial's evidence.

The root agent then verified the complete live hub WebSocket history path:
`codex_history_list` returned **20 entries with 20 unique thread IDs in 6.725
seconds**. This confirms the browser-facing hub response rather than only the
cluster helper. No transcript or title content is included in this evidence.

The final trial also exercised a real inherited-policy `sleep 30` tool on its own
disposable thread: the observed native turn was in progress, Stop acknowledged
that exact turn, the turn became interrupted, and Continue appeared. The own
thread was subsequently archived. This closes the earlier trial race where the
short turn had completed before Stop could arrive; no adapter code change was
needed for the final verification.
