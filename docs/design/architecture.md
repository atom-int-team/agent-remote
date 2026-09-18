# Architecture, and why it is this shape

A record of the decisions the system is built on, written from the original
implementation plan. What each component does today is
[../protocol.md](../protocol.md); how to deploy it is the
[user documentation](../README.md).

## The problem

Standing on a train, open a web app, pick a machine, and get a chat session with
an agent *actually running on that machine*, with full filesystem access — so it
can read a working directory, summarise results, write an input file and submit a
job that mirrors an existing one.

Two properties mattered more than any feature, and they drove everything else:

1. **The session survives connection loss.** A phone loses signal constantly. The
   agent must keep working, and reconnecting must replay exactly what was missed.
2. **Somebody other than the author can install it.** The end state is a public
   repository where anyone with an account somewhere can stand up their own
   instance. So: config-driven, safe defaults, no hardcoded hostnames.

## Three components

```
   phone (PWA)  ──HTTPS/WSS──▶  HUB  ──ssh──▶  RUNNER  ──stdio──▶  agent
```

The **hub** is the always-on part: it serves the app, authenticates, owns the
session registry and an append-only event log with sequence numbers, supervises
allocations, and optionally proxies model traffic. The **runner** is one
dependency-free Python file that spawns one agent child per session and bridges
JSONL both ways. The **agent** is any CLI satisfying
[../protocol.md](../protocol.md) §3.

| Decision | Why |
|---|---|
| The agent runs **on the target machine**, not on the hub | `read`/`edit`/`grep`/`find` are local-filesystem tools. Running on the hub would force everything through `ssh <host> '…'` — no exact-match edits, no real grep, a round trip per operation, and quoting hell. |
| On a cluster, the agent runs **inside an allocation**, not on the login node | Login nodes are policed; a memory cap of ~100 MB kills a modern agent process outright. The login node stays useful as a relay: `sbatch` and `squeue` are tiny, and `sshd` forwards the tunnel. |
| The runner is **Python 3 stdlib** | Guaranteed present on essentially any compute node. No build step, no runtime install, one file to copy. |
| The hub owns an **event log with sequence numbers** | The whole reconnect story. The agent must not be coupled to a live socket. |
| The hub supervises allocations, rather than jobs resubmitting themselves | The hub is the always-on component, and `sbatch` from a login node is cheap. It also avoids needing `sbatch` from inside a job, which some sites disable. |
| **LLM traffic can tunnel back to the hub** | Compute nodes often have no outbound internet — and independently of that, the key never lands on shared storage. |
| Children **survive client disconnect** | The phone is not a participant in the session's lifetime. |

## Rejected alternatives

- **The agent in the browser.** Wrong topology: it cannot survive the phone
  locking, and the far-side filesystem is not reachable from a browser.
- **The agent on the hub, driving everything over SSH.** See the table above.
  This is still available deliberately — as
  [SSH targets](../remote-hosts.md#ssh-targets) — but as a *different* thing,
  not as the default.
- **A terminal multiplexer around the agent.** Wrapping a JSONL protocol in a
  pty adds mangling risk for no benefit; the runner owns the child directly.
- **A multi-tenant hub.** See [multi-user.md](multi-user.md).

## Two transports, one abstraction

Reaching an agent inside an allocation has two shapes, and which one a site
permits is not knowable in advance:

- **`proxyjump`** — the hub opens `ssh -J <login> <node>` with a forward for the
  control channel. Simplest, and works wherever `pam_slurm_adopt` permits the
  hop.
- **`reverse`** — the *allocation* opens `ssh -R` back to the login node and the
  hub forwards to that port. Needed where a compute node accepts no inbound
  connection at all. More robust in general; it needs a cluster-side key, and it
  puts a relay port on a shared login node, which is a real exposure
  ([../../SECURITY.md](../../SECURITY.md)).

Everything above the host abstraction — the session registry, the event log, the
WebSocket layer — knows nothing about SSH, Slurm or compute nodes, which is what
made adding the second transport a local change.

## Sequence numbers, and why there are two

Two independent, per-session, monotonic counters: one assigned by the hub for
hub→client messages, one by the runner for runner→hub lines. Because they are
independent, the hub can restart without the client noticing a gap, and the SSH
tunnel can be re-dialled without the transcript acquiring one. Confusing them is
the easiest way to break resume, so they are named differently everywhere.

## What the phases delivered

The build was sequenced so each step ended in something demonstrable:

1. **Hub and PWA, agent spawned locally.** No cluster involved — it proves the
   hard parts in isolation: token auth, the event log, streaming, and reconnect
   with no gaps and no duplicates.
2. **The Slurm runner.** `runner.py`, the job template, endpoint publication on a
   shared filesystem, queue status surfaced to the phone as `queued` rather than
   as a hang.
3. **The LLM proxy**, so the key never reaches the far side, streaming SSE
   through without buffering.
4. **Durability**: heartbeats, a replacement allocation submitted before walltime
   with a warm handover, and an idle timeout that gives a node back.
5. **Mobile polish and the install story** — because for an open-source project
   the install story *is* the product.

Later work — a second agent, the control plane, watches and notifications, the
file route — is recorded in the other files here.

## The constraint that shaped the most

One cluster's login nodes killed anything over ~100 MB RSS. That single fact
forced the agent into an allocation, made the runner a stdlib Python file,
motivated the hub supervising allocations from outside, and is why
`deploy-cluster.sh` verifies the agent on a *compute* node rather than where it
is convenient. Sites differ; the design keeps the cheap path available
(`runner = "login"`) without assuming it.
