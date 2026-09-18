# Design: installing this for somebody who is not the author

> **Note, 2026-09-13.** This record predates Pi becoming the default agent. Where it
> names atom-cli, read Pi or another Pi-family build: atom-cli is no longer built
> in, and what is true today is in [agents.md](../agents.md).

> **How to actually install it: [docs/installation.md](../installation.md).**
> This file is the design record for a first-run installer, and an honest
> account of which parts of it are still guesses.

The README's second design property — *somebody other than the author can
install it* — is the one that has never been tested. Every host in this
repository was onboarded by the person who wrote the scripts, against a cluster
those scripts were grown to fit. This document is the plan for making that claim
true, and an honest account of which parts of it are still guesses.

> **Status.** Everything under [Surface A](#surface-a--the-hub) and
> [Surface B](#surface-b--the-cluster) is design, not description. What exists
> today is [`scripts/vps-bootstrap.sh`](../../scripts/vps-bootstrap.sh),
> [`scripts/hub-setup.sh`](../../scripts/hub-setup.sh),
> [`scripts/probe.sh`](../../scripts/probe.sh) and
> [`scripts/deploy-cluster.sh`](../../scripts/deploy-cluster.sh), all driven by
> hand. Interfaces that do not exist yet are marked **(proposed)** at first
> mention. [Local-user isolation](#what-another-unix-user-must-not-be-able-to-do)
> is the exception: it describes shipped behaviour, and it is a gap.

Implemented exceptions to this design document include
[`scripts/install-pi-shared.sh`](../../scripts/install-pi-shared.sh), which
installs one shared Pi program with per-user login in **Settings → Pi accounts**,
and
[`scripts/install-pi.sh`](../../scripts/install-pi.sh): an existing hub owner can
install and configure hub-side Pi without root. See
[Installing Pi yourself](../multi-user.md#installing-pi-yourself) for its scope,
restart behavior and the remaining isolation limitations.

---

## Two surfaces, opposite characters

Installation feels impossible while it is treated as one problem. It is two,
and they have nothing in common but a name:

| | **The hub** | **The cluster** |
|---|---|---|
| Where | a laptop, or a VPS you rent | somebody else's HPC site |
| Variance | Node ≥ 20, a port, a systemd unit | effectively unbounded |
| Knowable in advance | yes | no |
| Right tool | a deterministic installer | a verified agent |
| Honest promise | one command | *the checks tell you what your site can do, and name what it cannot* |

The hub is your software on a machine you chose. There is no reason it is not
one command. The cluster is a machine governed by somebody else's policy, whose
login node may cap memory at 80 MB, whose compute nodes may have no route to the
internet, and which may refuse to let you SSH into an allocation you hold. No
predetermined script covers that, and pretending otherwise is how a stranger's
first run ends in a confident green install that does not work.

Separating them is the whole architecture. Everything below follows from it.

---

## Surface A — the hub

### One command

**(proposed)** `npx agent-remote setup` is the only entry point. It:

- checks Node ≥ 20 and Python 3;
- detects credentials already on the machine — `~/.codex/auth.json`,
  `~/.claude/`, provider keys in the environment — and reports what it found
  rather than asking for anything it can see;
- reads `~/.ssh/config` and offers the aliases it contains;
- asks the one question that actually branches: **does the hub run here, or on
  a VPS?**
- writes `config.toml`, starts the hub, prints the pairing QR.

For the single-machine case that is the entire installation, and it is the case
to ship first.

### Local hub or VPS

```
   LAPTOP HUB                          VPS HUB
   ──────────                          ───────
   npx agent-remote setup              npx agent-remote setup --vps root@host
                                                │
   hub runs here                                │ ssh, from the laptop
   uses the agent already                       ▼
   installed and authenticated          vps-bootstrap.sh + hub-setup.sh
   here                                 hub runs there, under systemd
                                        the laptop is not needed again
```

**The VPS is driven from the laptop, and the user never clones the repository on
it.** `--vps` runs the two existing scripts over SSH. That keeps one entry
point, and it means the VPS install is reproducible from a machine where the
user already has a shell.

**The laptop is not a runtime dependency, and must not become one.** A
laptop-side helper that stays connected so the VPS can borrow its credentials or
its SSH access is a plausible architecture and an explicit non-goal here: the
VPS exists precisely so that nothing depends on a laptop being awake.

### Which agent runs on the hub

This is the detail most likely to be got wrong, because the answer differs by
where the hub is:

| Hub location | Hub agent | Why |
|---|---|---|
| Laptop | whatever was **detected** | already installed, already authenticated, nothing to install |
| VPS | **pi/atom-cli** | nothing is installed there, and pi is the one binary that has to be distributed anyway |

A VPS hub with an agent on it is not a convenience. It is what makes cluster
onboarding work at all — see
[the laptop cannot do this](#why-the-onboarding-agent-must-run-on-the-hub).

**Sizing is unmeasured and must not be published as a number until it is.** The
per-person deployment in [multi-user.md](../multi-user.md) runs one hub process
*and* one agent per account, so whatever the single-user figure turns out to be,
a second account multiplies both. Measure idle and mid-turn RSS for the hub and
for pi, then publish a per-person figure rather than a single one.

### Many people on one VPS

[multi-user.md](../multi-user.md) already describes this and the mechanism is
sound: one unix account and one hub process per person, isolation enforced by
the operating system rather than by code that has to stay correct. What it does
not yet cover is every endpoint those processes expose, which is the next
section.

---

## What another unix user must not be able to do

**The invariant.** No unix user other than the owner may reach inference or
runner control through any endpoint this system exposes — on the hub, on the
login node, or on a compute node. Separate accounts and separate ports do not
satisfy that on their own, because a loopback listener is reachable by every
local account on the machine that holds it.

Three places currently fall short. These describe shipped behaviour, not plan.

**The LLM proxy, hub end.** It binds `127.0.0.1`
([llm-proxy.ts:84](../../packages/hub/src/llm-proxy.ts#L84)) and authenticates
nothing: it strips inbound `authorization` and `x-api-key`
([llm-proxy.ts:43-44](../../packages/hub/src/llm-proxy.ts#L43-L44)) and injects the
owner's real key into whatever arrives. On a shared VPS any local account can
spend a neighbour's key. Binding a unix socket at `~/.agent-remote/llm.sock`,
mode 0600, and letting `ssh -R` forward to it makes file permissions the
boundary — the same mechanism the rest of that design leans on.

**The LLM proxy, cluster end.** The socket fixes only the hub. The forward still
terminates as a loopback TCP port on the compute node, where a shared partition
means other users. Exclusive allocations avoid this; shared ones do not.

**Local runners on the VPS now use private Unix sockets.** The hub creates a
0700 temporary directory and the runner binds a 0600 socket inside it. No TCP
listener is opened for `runner = "local"`, including shared Pi. The socket is
removed when the runner exits. This closes the VPS local-runner gap below.

**Remote runner control ports still need authentication.**
[`handle_conn`](../../cluster/runner.py#L311) dispatches straight to `dispatch()`
with no authentication, and `cmd_open` takes the argv, cwd and environment from
the message it was sent ([runner.py:415](../../cluster/runner.py#L415)). A
connection to that port is therefore arbitrary command execution as the owning
user. The bind is loopback-only and enforced
([runner.py:904](../../cluster/runner.py#L904)), so this is not reachable from the
network — but under `transport = "reverse"` the `ssh -R` relay listener lands on
the **login node's** loopback, and login nodes are multi-user everywhere.

Retaining a TCP endpoint therefore requires authenticating the caller — a
per-allocation shared secret carried on every control message is the cheap
version — or a demonstrated network-isolation boundary. Where a unix socket can
replace the TCP listener it should, but the compute-node and login-node ends
cannot all become sockets, so authentication is the general answer. **This
should be settled before a public release, independently of anything else in
this document**, for remotely installed cluster agents. Hub-side Pi using SSH
targets uses the private local runner described above instead.

---

## Surface B — the cluster

### Why this cannot be one script

Cluster variance feels infinite. It is not: it is a product of a handful of
axes, and most strategies already in this repository are an answer to one of
them.

| Axis | Strategy it selects |
|---|---|
| Login node caps memory | `runner = "slurm"` — the agent never runs on the login node |
| SSH into a held allocation is blocked | `transport = "reverse"` |
| Compute node has no egress | see [routes to the provider](#routes-to-the-provider) — *unresolved for subscriptions* |
| Login node has no egress | the hub supplies every artifact; nothing is fetched on the cluster |
| `$HOME` not shared with compute | endpoint publication has nowhere to live — unsupported |
| Scheduler flavour | Slurm today; anything else is untested |
| CPU architecture, libc, instruction set | which prebuilt agent binary can run at all |

**This table is a hypothesis, not a finding.** It is extrapolated from one
cluster and one site's policy. Treat the axes as the thing to be tested by the
second and third cluster, not as a specification.

### The loop

```
   inspect ──► propose ──► apply ──► verify ──► record
      │           │          │         │          │
   probe the   a config   a plan a   exercise  what was
   site into   and an     constrained the real  placed, and
   a profile   install    executor   agent     how to undo
   (JSON)      plan       applies              or retry it
                  │
                  └── known profile → deterministic planner
                      unknown profile → the agent proposes
```

**inspect.** [`probe.sh`](../../scripts/probe.sh) already answers most of these
questions and prints PASS/FAIL per check. It should additionally emit the
profile as JSON **(proposed)**, because a shape a program can read is what makes
the next stage possible. Alongside it, `agent-remote doctor --json`
**(proposed)** reports the hub's own view — configured hosts, reachable
aliases, agent versions — so an onboarding agent orients by reading structured
state rather than by guessing from scrollback.

**propose.** A planner maps a known profile to a `config.toml` block and an
install plan. For profiles it recognises this is deterministic and no agent is
involved. For profiles it does not, the agent proposes — and the proposal is
shown before it is applied.

**apply.** See [what confines the installer](#what-confines-the-installer). The
agent does not run the install; it produces a plan that a constrained executor
runs.

**verify.** See [what verified means](#what-verified-means). This is the stage
that makes the whole approach defensible.

**record.** An installation record naming every file placed and every line
added, with an undo path. The point is not tidiness: **a retry must be safe.**
An install that half-succeeded and cannot be re-run is worse than one that
failed cleanly, and that is a property of the implementation — instructions
cannot enforce it. Undo must apply only to changes the record owns, and must not
overwrite an edit a human made afterwards.

### The planner and the ratchet

The intended dynamic is that the agent handles only the frontier, and the
frontier shrinks: a cluster the agent works out becomes a profile the planner
recognises, so the next person with that shape of cluster gets a deterministic
install.

**This is a commitment, not a mechanism.** Nothing folds those cases back
automatically. If the transcripts are not read and the mappings not written, the
planner never grows and the architecture quietly degrades into *an agent does
the install, every time, forever*. Budget for the harvesting or do not claim the
ratchet.

### Why the onboarding agent must run on the hub

An agent running on the user's laptop will do the install on the wrong machine,
and will appear to succeed. It generates a keypair — on the laptop. It tests
`ssh lab` — from the laptop, where it already worked. It runs
`deploy-cluster.sh` — from the laptop, installing a runner that the VPS hub
cannot reach, with a key the hub does not hold. Every step reports success and
the hub still cannot connect.

An agent running **on the hub** has the hub's SSH config, the hub's keys, the
hub's network position and the hub's filesystem. The failure mode does not exist
rather than being documented around. On the multi-user VPS it also runs as that
person's own unix account, which bounds it to what that account can already
reach — subject to
[the isolation invariant](#what-another-unix-user-must-not-be-able-to-do) being
satisfied first.

Where the hub is a laptop, the two coincide and none of this matters.

### The hub supplies the cluster's artifacts

The cluster fetches nothing. The hub obtains every artifact — the agent binary,
`runner.py`, the shims and extensions — and copies them over SSH. That removes
the internet from the cluster's side of the install entirely: no npm, no Node,
no package manager, no tunnel opened solely to download something. One of the
three original blockers — *these clusters cannot run npm without being tunnelled
through the VPS* — stops applying to the agent itself.

**It is not the hub's own binary.** Running on the hub is no evidence of
anything about the cluster: a Mac laptop deploying to a Linux cluster, or an
ARM VPS deploying to x86 compute nodes, has nothing useful to send. The hub
downloads and caches a **pinned release artifact selected for the target compute
environment** **(proposed)**, keyed on operating system, CPU architecture, libc
family and version, and — where a build assumes them — instruction-set
extensions. [`deploy-cluster.sh --binary`](../../scripts/deploy-cluster.sh) already
carries a prebuilt to the cluster; what is missing is choosing *which*.

Selection happens from the probe's profile, **before** anything is copied, so a
mismatch reads as "your site needs the older build" rather than as
`GLIBC_2.27 not found` at first spawn. The known instance today is the bun
build's glibc ≥ 2.27 against CentOS 7's 2.17
([deploy-cluster.sh:217](../../scripts/deploy-cluster.sh#L217)) — and HPC is exactly
where old libc lives.

Python 3 on the compute nodes remains a prerequisite that no artifact removes:
`runner.py` and the Codex shim are Python, by design, because that is what a
compute node can be relied upon to have.

### Getting the hub a key onto the cluster

`ssh-copy-id` cannot be assumed: sites disable password auth, require OTP, or
only accept keys registered through an identity portal. Three tiers, and the
third is not optional:

1. **Try what is already there.** The hub's existing keys or agent. On a laptop
   hub this usually just works and no new key is needed.
2. **Interactive install.** The hub runs `ssh-copy-id` and streams the password
   or OTP prompt to the web UI, storing nothing. One modal, once per cluster.
3. **Show the public key.** "Add this to `~/.ssh/authorized_keys` on the
   cluster, or paste it into your site's key portal." Cheap to build, and the
   path a large share of academic sites will actually take.

[clusters.md](../clusters.md#ssh-keys-for-the-hub) covers what that key needs to
allow — in particular that `from=` must list the login node's internal address
too, and that `no-port-forwarding` breaks the entire mechanism.

### What confines the installer

An agent running unrestricted as the user can modify everything that user owns.
A promise to stay within certain paths is an aspiration unless something
enforces it, so the agent produces a **structured plan** and a **constrained
executor** applies it **(proposed)**. The executor is what the write boundary is
a property of.

The boundary is wider than `~/.agent-remote/`, and stating it honestly matters
because two of the paths are security-relevant and already in use today:

| Path | Why | Rule |
|---|---|---|
| `~/.agent-remote/**` on the cluster | binaries, runner, shims, logs, endpoint files | freely writable |
| `~/.ssh/config` | host and jump entries | additive blocks only, never a rewrite |
| `~/.ssh/authorized_keys` | `transport = "reverse"` authorises a relay key here | append one restricted entry, named in the record, explicit confirmation |
| `~/.ssh/id_mobile_agent_relay*` | created on the cluster by `--reverse` | create only; never overwrite an existing key |
| Agent credential files | where a subscription or key is placed | explicit confirmation; see [credentials](#credentials) |
| The agent's own config dir | `models.json` merges | merge, never replace; leave an unparseable file alone |

Anything outside that table is out of scope for the executor, and a plan that
asks for it is a plan a human should read first.

### What "verified" means

The agent's account of whether it worked is not evidence. The exit criterion is
a machine-checked end-to-end run, and it must exercise the **real** agent:
`stub-agent.py` proves the transport and cannot prove that pi authenticates.

The run covers: spawn inside an allocation; a streaming answer; a cancelled
turn; a resumed session; and **a walltime handover**. That last one is the seam
that matters, because when it breaks it does not look broken — it looks like the
agent forgot the conversation, hours later, to a user who has no idea an
allocation was replaced. It also needs two allocations and whatever the queue
imposes between them, so **it completes asynchronously and reports later**; the
initial install must not be held open waiting for it.

**Report per check, and distinguish five outcomes.** Collapsing them is how a
working site gets reported as broken, and how a recoverable mistake gets
reported as an incompatibility:

| Outcome | Meaning | What the user should do |
|---|---|---|
| **Supported** | verified end to end | nothing |
| **Needs action** | recoverable: expired login, wrong partition name, missing key, a transient provider error | the named fix |
| **Waiting** | the scheduler has not run it yet — a busy partition, a QOS or account limit, a held job, drained nodes | the reason the scheduler gave |
| **Not yet verified** | applied, but a check has not completed — typically the handover | nothing; it reports later |
| **Unsupported** | a load-bearing property is absent and no configuration changes that | the named check, with the reason |

A queue wait is not an installation failure, and neither is an expired token.

---

## Agent defaults, per tier

**On the cluster: pi/atom-cli.** Three reasons, in order of weight.

It is a **single binary**, so the install is a copy and needs nothing on the
cluster — no Node, no npm, no egress.

Its **RPC mode holds a warm process**, so a turn costs no process spawn and no
history replay. The alternative is not merely slower, it is structurally slower:
[`codex-rpc-shim.py`](../../cluster/codex-rpc-shim.py#L22) says so in its own
header — *"One process per turn. `codex exec` runs a single turn and exits"* —
which on a compute node means starting a process and replaying a thread against
cold Lustre or GPFS, every message. The observed difference in responsiveness is
what motivates the default; the mechanism above is why it is not a tuning
problem. `codex app-server` is the persistent daemon that would close most of
that gap, and it is marked experimental; if it stabilises, this tier's default
becomes a preference again rather than a necessity.

It can **consume a subscription** the user already has, which removes API-key
provisioning from the first-run path — subject to
[routes](#routes-to-the-provider) and to the
[open licensing questions](#credentials).

**On a laptop hub: whatever was detected.** Claude Code or Codex, already
installed and already authenticated, with no SSH hop and a warm filesystem, so
the per-turn overhead that motivates pi on the cluster is much smaller. Nothing
to install is the main argument.

**The escape hatch has to stay real.** Making pi the default on both the hub and
the cluster concentrates a great deal on one third-party project: one upstream
change to its release cadence, its binary availability or its auth flow breaks
the hub agent, the cluster agent and onboarding at the same time. What keeps
that from being lock-in is [protocol.md](../protocol.md) §3 — three commands in,
eleven events out — and `scripts/stub-agent.py` as its conformance kit. An
escape hatch that is never exercised is not an escape hatch, so §3 conformance
has to stay tested rather than merely documented. Pin the pi versions verified
against a compute node, and mirror those artifacts rather than fetching latest.

---

## Routes to the provider

**Credentials are not a route.** An agent on a compute node with no outbound
internet cannot reach a provider no matter how well authenticated it is. An
earlier draft of the axis table listed "an agent using its own credentials" as
an answer to missing egress; it is not one, and the distinction decides which
deployments the first release can actually claim.

Three arrangements, of which only two are settled:

| Compute-node egress | Auth | Route | Status |
|---|---|---|---|
| Yes | agent's own subscription or key | direct | **works** |
| No | API key held by the hub | `ssh -R` to the hub's LLM proxy, which injects the key | **works** — see [llm-proxy.ts](../../packages/hub/src/llm-proxy.ts) |
| No | agent's own subscription | needs a relay that carries the agent's *own* authenticated traffic | **unresolved** |

The third row is not a corner case: it is *subscription plus no egress*, which is
the combination the pi default and the deferred-API-key decision produce
together. Something has to carry it — a generic authenticated tunnel to the
provider rather than the key-injecting proxy, which is a different mechanism
from the one that exists.

**The first release must state which combinations it supports** rather than
leaving the third row to be discovered by a stranger whose cluster has no
egress. If it ships unresolved, that configuration is *Unsupported* in the table
above, named explicitly, with the two working alternatives offered.

---

## Credentials

**What exists today.** [`llm-proxy.ts`](../../packages/hub/src/llm-proxy.ts) is
API-key only. It strips inbound authorisation and injects one static key
([llm-proxy.ts:103](../../packages/hub/src/llm-proxy.ts#L103)). There is no OAuth
bearer, no refresh, and no per-caller identity.

**What placing a subscription on the cluster means.** The agent's credential
file lands in a home directory on shared institutional storage, inside that
site's backup regime, readable by anything that can read that account's files.
Unlike a purpose-made API key it is not scoped to this host and cannot be
rotated for this host alone — revoking it affects every other place the same
credential is used. **The exact contents and scope of what pi stores should be
established and written down here**, rather than characterised in the abstract;
that determination is a prerequisite for shipping the default, not a footnote.

**Two licensing questions have to be answered before a public default copies
anything.** Whether a provider's terms permit a subscription credential to be
used through a third-party harness at all, and how such use is billed — pi's own
provider documentation indicates Claude access through third-party harnesses is
billed separately from a subscription. Neither is settled by this document, and
a badge in the UI showing where credentials live does not settle them either.
Read the current terms, record the finding here, and let it decide whether
credential copying can be a default, an opt-in, or neither.

**If it does ship, it must be visible rather than silent** — stated at the
moment it happens, and legible afterwards in the Hosts panel, so it is not a
decision made once during install and then forgotten.

**Two ways out, later.** Teach the proxy to carry subscription auth, which would
also resolve the third row of
[routes to the provider](#routes-to-the-provider) and let the cluster store
nothing. Or lean on provider key-generation flows for users with their own
accounts.

For headless hub authentication, a device-code login (completed in a browser
elsewhere) is the mechanism that makes a VPS install clean. **Verify pi supports
one before committing to pi as the VPS hub agent** — without it, the VPS story
degrades to copying credential files onto a rented box, which is harder to
justify than the cluster case because a VPS is more likely to be shared.

---

## Invariants this must not break

**No other unix user reaches inference or runner control.** See
[the section above](#what-another-unix-user-must-not-be-able-to-do). Currently
violated in three places.

**The hub does not rewrite the human's configuration file.** Stated in the
README and true today: [`config.ts`](../../packages/hub/src/config.ts) has no write
path and no watcher. An "add host" button reverses it. If it is reversed, it
must be reversed narrowly — the hub writes **only** to a `hosts.d/` directory it
owns and includes **(proposed)**, never touching `config.toml`, and gains config
reload without a restart. What that preserves is the property that makes the
file safe to hand-edit.

**The SSH config is the host registry — and it is the hub's.** A browser cannot
read the laptop's filesystem and should not try. On a laptop hub the two
configs coincide; on a VPS hub they do not, and the hub's is the one that
matters, because the hub is what opens the connections. An add-host UI therefore
offers the **hub's** aliases plus a form for a new entry, never a picker over
the client's machine.

**No laptop at runtime.**

**§3 stays the coupling surface.** Nothing in the install path may assume pi
beyond a default that a config file can override.

**The install stays legible.** Some sites will object to an automated agent
operating on their cluster regardless of how well it behaves. The user must be
able to see what is about to run before it runs, and what was done after — the
same requirement as [record](#the-loop), arriving from a different direction.

---

## Not decided yet

- **Authentication for the runner control port**, and whether any TCP endpoint
  can be replaced by a unix socket rather than authenticated. Blocking for a
  public release.
- **The subscription-without-egress route**, or an explicit statement that the
  combination is unsupported in the first release.
- **The licensing and billing position** on third-party use of subscription
  credentials, and what pi's credential files actually contain.
- **Whether pi has a headless device login.**
- **The wizard.** Whether "Add host" is a guided flow or a pair of buttons that
  stream `probe.sh` and `deploy-cluster.sh` into the web UI. The cheap version
  wraps the scripts that already exist and teaches us what the flow needs; the
  guided version should not be designed before the second cluster is onboarded
  by hand, because right now n=1 and its requirements are guesses.
- **The capability axes**, as above.
- **Memory sizing**, measured rather than estimated.
- **Who harvests the ratchet**, and how often.

The next thing that turns any of this from reasoning into fact is onboarding a
second cluster by hand with the scripts that exist. **Choose one that challenges
the assumptions rather than one that confirms them** — ideally with compute-node
connectivity unlike the first site's, since that is where the unresolved route
lives. Record the working authentication, transport, artifact and recovery paths
as the first concrete installation recipe, and every place an intervention was
needed. That list is the specification for everything marked **(proposed)**
above.
