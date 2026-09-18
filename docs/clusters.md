# Running the agent on an HPC cluster

This page is for running the agent on a shared computing cluster that uses the
**Slurm** job queue — the kind universities and research labs have. It's the
setup with the most moving parts. If your agent runs on the hub itself or on an
ordinary SSH machine ([remote-hosts.md](remote-hosts.md)), you can skip this
page entirely.

New words? See the [glossary](glossary.md#clusters).

**Part 1 — Setting it up**
- [How it works](#how-it-works)
- [What you need](#what-you-need)
- [Step 0: Make the cluster reachable](#step-0-make-the-cluster-reachable)
- [Step 1: Test the cluster](#step-1-test-the-cluster)
- [Step 2: Install the cluster side](#step-2-install-the-cluster-side)
- [Step 3: Decide where the model key lives](#step-3-decide-where-the-model-key-lives)
- [Step 4: Add the host and restart](#step-4-add-the-host-and-restart)
- [Step 5: Check that it really works](#step-5-check-that-it-really-works)

**Part 2 — Good to know**
- [SSH keys for the hub](#ssh-keys-for-the-hub)
- [Faster connections](#faster-connections)
- [How the hub looks after your allocation](#how-the-hub-looks-after-your-allocation)

**Part 3 — Special cases**
- [When SSH to a compute node is blocked](#when-ssh-to-a-compute-node-is-blocked)
- [Agent releases that are too old to know a model](#agent-releases-that-are-too-old-to-know-a-model)

**Part 4 — [Troubleshooting](#troubleshooting)**

---

# Part 1 — Setting it up

## How it works

Think of a cluster as a big shared office building:

- **The login node is the reception desk.** Everyone comes in through it, and
  it's strictly policed: anything heavy running there gets thrown out. On the
  cluster this project was built on, any program using more than about 100 MB
  of memory is killed — even just asking an agent for its version.
- **Compute nodes are the workrooms.** You can't just walk into one; you book
  it through **Slurm**, the booking office. A booked room is an **allocation**.
- **Every booking has a time limit**, the **walltime**.

agent-remote uses the building like this. **The hub books a workroom for the
agent, and the agent works inside it.** The reception desk (login node) is only
used for small things: booking rooms (`sbatch`, `squeue`) and letting the
hub's SSH connection through.

Because the agent sits on the cluster, next to your files, it can read a
calculation folder, summarise the results, write an input file and submit a
new job modelled on an old one — all as ordinary local work.

```
   your browser
        │  HTTPS
        ▼
   ┌──────────────────────────────────────────────────────┐
   │  HUB — always on: a small server or your desktop     │
   │   the web app · password check · conversation log    │
   │   books and renews allocations · optional key proxy  │
   └──────────────────────────────────────────────────────┘
        │  SSH through the login node to the compute node
        │    one tunnel carries your messages
        │    another (optional) carries model traffic back to the hub
        ▼
   ┌──────────────────────────────────────────────────────┐
   │  RUNNER — on a compute node, inside an allocation    │
   │   runner.py: one Python file, no extra packages      │
   │   one agent per conversation                         │
   │   agents keep running when you disconnect            │
   └──────────────────────────────────────────────────────┘
```

## What you need

**On the hub** (a server or any always-on machine that can reach the cluster):

- Node.js 20 or newer.
- **An SSH key that logs into the login node by itself** — `ssh <alias>` must
  connect with no password and no two-factor prompt.
- An API key for your model provider — unless the agent logs in on the cluster
  itself ([step 3](#step-3-decide-where-the-model-key-lives)).

**On the cluster:**

- **Python 3.6 or newer on the compute nodes**, for `runner.py`. It uses only
  Python's standard library, so there's nothing to `pip install`.
- **An agent program that runs on a compute node.** Step 2 can install one.
- **The same home folder (`$HOME`) on login and compute nodes.** Most clusters
  work this way.
- **SSH from the login node into a compute node you've booked.** Most sites
  allow this (via a Slurm module called `pam_slurm_adopt`), along with SSH
  tunnels (`AllowTcpForwarding`). If your site doesn't, there's an
  [alternative](#when-ssh-to-a-compute-node-is-blocked).

You don't have to check these by hand: `scripts/probe.sh` does it in step 1.

> **Read [SECURITY.md](../SECURITY.md) before you start.** The runner doesn't
> check who is talking to it. On a compute node that only you are using, that's
> fine. But on a node shared with other users — or with the
> [reverse setup](#when-ssh-to-a-compute-node-is-blocked), which opens a port on
> the login node everyone uses — other people on the cluster could run commands
> as your account. Make that choice on purpose.

## Step 0: Make the cluster reachable

Everything below assumes that `ssh <alias>` already works **from the hub**,
without asking for anything. If it doesn't, first follow
[Registering the machine](remote-hosts.md#registering-the-machine) — **Add
Host** in the app, or `scripts/add-host.sh`. That only makes the cluster
reachable; it doesn't install anything there.

**A reachable cluster is already useful on its own.** Pi on the hub can work on
it over SSH without any of the steps below — see
[SSH targets](remote-hosts.md#ssh-targets). The rest of this page is for running
the agent *on* the cluster.

## Step 1: Test the cluster

```bash
./scripts/probe.sh mycluster --partition normal
```

It books a short test job, connects to the compute node it gets, tests SSH
tunnels in both directions, and checks Python, available memory and internet
access. Each check prints **PASS**, **FAIL** or **SKIP**, and the script ends
with an error if something essential failed.

Know its limits:

- **It really books a job** and opens temporary network ports. It's a live test,
  not a read-only look around.
- **The default partition is `mpi`**, so pass `--partition` with yours.
- **It has no option for an account or QOS.** If your site requires
  `--account`, a failure may be caused by that alone. Check by submitting one
  job by hand with `sbatch`.
- **It doesn't test the [reverse setup](#when-ssh-to-a-compute-node-is-blocked).**

**If the "SSH to a held compute node" check fails, running it again won't help.**
Your site blocks that connection: go to
[When SSH to a compute node is blocked](#when-ssh-to-a-compute-node-is-blocked).

## Step 2: Install the cluster side

Preview first, then run it for real:

```bash
./scripts/deploy-cluster.sh mycluster --partition normal --dry-run
./scripts/deploy-cluster.sh mycluster --partition normal
```

It copies `runner.py` and a few helper files to the cluster (the Codex adapter,
tools for browsing old conversations, agent extensions), finds Pi and Codex
there, and tests both **on a compute node** — the only place the result means
anything.

Useful options:

| Option | What it does |
|---|---|
| `--install-agent` | Installs Pi into `~/.agent-remote/pi` on the cluster, plus a private Node if the cluster's is older than 22.19. `--pi-version` picks the release. |
| `--agent-path <path>` | Use a Pi you already have on the cluster. |
| `--codex <path>` | Use a Codex from an unusual location. |
| `--no-codex` | Leave Codex out. |
| `--binary <path>` | Install a prebuilt single-file Pi. |
| `--cpus`, `--mem`, `--account`, `--job-name` | Resources and name for the short test job, when your site requires them. They're also copied into the settings block the script prints at the end. |
| `--no-extension` | Skip the agent extensions. |
| `--agent-config-dir .<name>` | For a Pi-family build under another name, which keeps its settings in `~/.<name>` instead of `~/.pi`. Repeat for each build. |
| `--reverse` | Set up the [reverse connection](#when-ssh-to-a-compute-node-is-blocked). |
| `--dry-run` | Show what would happen. |

Good to know:

- **Your own agent setup stays untouched.** The extensions do nothing unless the
  hub switches them on, so the agent you run by hand behaves as before.
- **If the login node limits memory, it may kill the installation itself** (Pi
  is installed with `npm install`). Then install from inside an allocation, or
  install Pi yourself and pass `--agent-path`.
- **Using a different agent altogether?** The script has little to do for you.
  Copy `cluster/runner.py` to `~/.agent-remote/bin/runner.py` on the cluster
  yourself, and point `command` for that agent at its program.

## Step 3: Decide where the model key lives

**Decide this before writing the settings**, because it changes what goes into
them. You have two options.

### Option A: the hub holds the key — `[llm] proxy = true`

The cluster never sees your real key. The agent gets a fake placeholder key, and
its requests travel back through an SSH tunnel to the hub, which swaps in the
real key on the way out.

**Choose this when** you use an **API key**, and especially when compute nodes
**have no internet access** — then it's the only option.

**Three things make it quietly not work:**

- **The redirection is done by an agent extension**, which step 2 installs into
  the agent's settings folder. A Pi-family build under another name reads a
  *different* folder — pass `--agent-config-dir` in step 2. Otherwise nothing is
  redirected, and the agent silently uses whatever credentials it finds on the
  cluster.
- **The key must be in the hub's environment**, under the name given by
  `api_key_env`. For a systemd service that means `~/.agent-remote/hub.env`,
  not your `.bashrc`.
- **The setting applies to every host, not just the cluster.** A host that had
  its own working login also gets the fake key.

### Option B: the agent logs in on the cluster — `[llm] proxy = false`

The agent uses its own credential file on the cluster, in its settings folder
under `$HOME`. The home folder is shared, so a login done on the login node is
visible on compute nodes too.

**Choose this when** your access is a **subscription or a browser sign-in**
(OAuth) rather than an API key. There's no key the hub could add.

**Sign in on the cluster itself rather than copying a credential file there:**

- A copied sign-in drifts apart: each copy renews itself separately.
- Logging out anywhere cancels it for every copy.
- An API key on shared university storage is exposed to far more people than
  one on your own server.

Either way, keep the credential file readable only by you (mode 0600, in a 0700
folder), and never print its contents into a chat or your shell history.

## Step 4: Add the host and restart

Add the host to `~/.agent-remote/config.toml` on the hub. `deploy-cluster.sh`
prints a ready-made block you can paste:

```toml
[hosts.mycluster]
runner      = "slurm"         # the agent runs inside a Slurm allocation
ssh_alias   = "mycluster"     # the name from ~/.ssh/config — nothing else about the address goes here
partition   = "normal"
cpus        = 1               # the allocation just holds a node for the agent;
mem         = "2G"            # real computations go in their own jobs
walltime    = "24:00:00"
default_cwd = "~/"
# account      = "..."                     # if your site requires one
# sbatch_extra = ["--qos=short"]           # any other sbatch options

[hosts.mycluster.agents.pi]
command = ["~/.agent-remote/bin/pi", "--mode", "rpc"]
```

Then **restart the hub** — it reads the settings only when it starts. Changes to
`cpus`, `mem` or `walltime` apply from the *next* allocation, not to one already
running.

**Adding a second host on the same cluster** (for a bigger partition, say)? Give
it its own `job_name`. The hub recognises its allocations by name, and two hosts
with the same name would grab each other's allocation.

## Step 5: Check that it really works

Go through these in order, and stop at the first one that fails:

```bash
ssh mycluster "squeue -u \$USER -n remote -o '%i %T %N %L'"   # should reach RUNNING
ssh mycluster 'tail -n 40 ~/.agent-remote/logs/job-*.log'     # the allocation's log
```

1. **The allocation reaches `RUNNING`** on a compute node.
2. **The hub shows the host as connected**, not stuck on `queued`.
3. **In a chat on that host, ask the agent to run `hostname`.** The answer must
   be a compute node's name, not the login node's.

**Only step 3 proves it works.** It shows that your message reached the agent,
the agent ran a command on a compute node, and the answer came back.

---

# Part 2 — Good to know

## SSH keys for the hub

**Give the hub its own new SSH key** rather than copying one you use elsewhere,
and limit what it may do in the cluster's `~/.ssh/authorized_keys`:

```
from="<hub-ip>,<login-node-internal-ip>",no-agent-forwarding,no-X11-forwarding <key>
```

Two details matter. Getting either wrong produces a plain
`Permission denied (publickey)`, which looks as if the key isn't installed at
all:

- **`from=` must include the login node too, not just the hub.** The hub reaches
  a compute node *through* the login node, so that second connection comes from
  the login node's internal cluster address. Find it with
  `ssh <alias> hostname -I`, or leave `from=` out.
- **Never add `no-port-forwarding`.** The hub works entirely through SSH
  tunnels, and that option forbids them.

**A key with a non-standard file name needs no extra setup.** The hub looks up
which key your SSH config uses for the login node (`ssh -G <alias>`) and uses
the same key for the hop to the compute node.

## Faster connections

The hub checks the login node regularly. By default, every check opens a new
SSH connection and logs in again, which is slow. Let SSH keep one connection
open and reuse it, in the hub's `~/.ssh/config`:

```
Host mycluster
    ControlMaster auto
    ControlPath ~/.ssh/cm-%r@%h:%p
    ControlPersist 10m
```

## How the hub looks after your allocation

Once it runs, you mostly don't have to think about allocations. Here's what
happens behind the scenes:

- **Idle rooms are given back.** If nobody uses the host for
  `idle_timeout_minutes` (120 by default) and no reply is unfinished, the runner
  exits and the allocation is released. Your next message books a new one and
  waits in the queue.
- **Bookings are renewed before they run out.** `renew_before_minutes` (15 by
  default) before the walltime ends, the hub books a replacement allocation and
  moves your sessions over, so you don't wait in the queue at that moment.
- **…but only while you're using the host.** Renewals and reconnections happen
  only if an agent is in the middle of a reply, or someone sent a message within
  `idle_grace_minutes` (30 by default). A chat merely left open in a browser
  doesn't count, so an unused allocation is allowed to expire.
- **The allocation barely uses its resources, on purpose.** It exists to give the
  agent a place to run, not to compute. Real computations must be submitted as
  their own jobs with `sbatch` — and the agent is told this.
- **Your other jobs are safe.** The hub only ever touches jobs named with the
  host's `job_name` (`remote` by default), never all of your jobs.
- **"No allocation" in the Hosts panel is normal**, not an error: it just means
  nothing is booked right now.

---

# Part 3 — Special cases

## When SSH to a compute node is blocked

Some sites don't let you connect to a compute node, even one you've booked. The
node may reject the key the login node accepts, or a firewall may block
everything except the login node's SSH port.

Then the connection is **turned around**: instead of the hub reaching into the
compute node, the compute node reaches *out* to the login node, and the hub
meets it there. In `config.toml`, set `transport = "reverse"` for the host.

```
hub  ──ssh -L localport:127.0.0.1:<relayport>──▶  LOGIN NODE
                                                     ▲
                                                     │ ssh -R <relayport>:127.0.0.1:<runnerport>
                                                     │ (opened BY the allocation)
                                                  COMPUTE NODE — runner.py, the agent
```

Set it up with:

```bash
./scripts/deploy-cluster.sh mycluster --partition normal --reverse
```

**Before relying on it:**

- **This puts an open port on the login node, which every cluster user shares.**
  That's exactly the risk described in [SECURITY.md](../SECURITY.md). Read it
  before choosing this route.
- **The key `--reverse` creates is limited, but not fully locked down.**
  `--reverse` creates a relay key *on the cluster* with the
  `restrict,port-forwarding` options. Those options **don't** stop the key from
  running commands. For a key that can only forward ports, it also needs a
  suitable forced command, and the options should be checked against your
  site's OpenSSH version — see
  [OpenSSH's authorized-key options](https://man.openbsd.org/sshd.8#AUTHORIZED_KEYS_FILE_FORMAT).
- **Test the whole route yourself.** The script only tests the relay on the
  login node. Separately check that the compute node can reach the login node,
  and that the full path from the hub works.

How it fits together, if you're curious:

- **`runner.py` opens the tunnel, not the job script.** SSH chooses the port on
  the login node, so only whoever opens the tunnel knows it. The runner opens
  it, writes the port into its endpoint file for the hub to read, and updates
  the file whenever it reopens the tunnel — so the two can never disagree.
- **Model traffic takes two hops** when the hub holds the key: the hub makes its
  key proxy available on the login node, and the job forwards it from there to
  the compute node.

## Agent releases that are too old to know a model

An agent's list of known models is usually fixed when that version is
**released**. Providers keep adding newer models, and an older agent doesn't
know them. Starting the agent with a newer `--model` may still work, but the
app's model list and model switching use that built-in list — so the newer model
neither appears nor can be selected.

What to do:

- **For Codex models:** the model-catalogue extension from step 2 asks your
  installed Codex which models your account can use, and adds the ones missing
  from the release.
- **For other models:** add the model to the agent's own
  `~/.pi/agent/models.json` on the cluster, or install a newer agent release.

**A running session keeps the list it started with.** The list is read when the
agent starts, so a new session — or the next allocation renewal — picks up the
change.

---

# Part 4 — Troubleshooting

## Troubleshooting

Problems that aren't specific to clusters are in
[troubleshooting.md](troubleshooting.md).

### `Permission denied (publickey)` when connecting to a compute node

**Why:** almost always the *username*, not a Slurm restriction. Compute nodes
aren't listed in your `~/.ssh/config`, so SSH uses your **local** username for
the last hop — which may not be your cluster username.

**Fix:** the hub picks the right username by itself. When testing by hand, write
it explicitly: `ssh -J mycluster <clusteruser>@node21`.

### The same error, even though the login node works

**Why:** the second hop, from the login node to the compute node, fails. Either
`from=` in `authorized_keys` lists only the hub's address, or the key has a
non-standard file name.

**Fix:** see [SSH keys for the hub](#ssh-keys-for-the-hub).

### The allocation "left the queue before running", and there's no job log

**Why:** Slurm does **not** expand `$HOME` or any other variable inside
`#SBATCH` lines in a job script. It takes them literally, fails to create the log
file, and kills the job before it runs — and the missing log is the very thing
that would have told you.

**Fix:** in your own job scripts, pass log paths on the `sbatch` command line
(`--output`, `--error`) instead. The hub already does this for its allocations.

### The runner starts, but the hub never finds it

**Why:** the runner writes an endpoint file telling the hub where to connect.
It must be on the **shared** filesystem. `/tmp` is separate on each node, so a
file written there is invisible from the login node.

**Fix:** keep it under `$HOME`.

### `<agent> --version` gets killed on the login node

**Why:** the login node limits memory, as expected on many clusters. This is
exactly why the agent runs inside an allocation.

**Fix:** nothing to fix. Only the check on a compute node counts.

### The agent starts but never answers

**Why:** almost always a wrapper script. If `command` points at a script that
does something before starting the real agent — `module load`,
`conda activate`, opening a tunnel — the first message waiting for the agent can
get lost. The runner guards against this: it keeps asking the agent whether it's
ready and holds messages until it is. After 180 seconds you get an error naming
the wrapper, rather than silence.

**Fix:** make the wrapper quick, and start the agent at the end with `exec`.
Wrapper scripts are otherwise fine, and often exactly what you need.

### Sessions stay on `queued`

**Why:** the partition is full, and your allocation is waiting in line.

**Fix:** `squeue -u $USER -n remote` shows the reason. Ask for less (`cpus`,
`mem`), or use a partition with a shorter queue.

### `remote port forwarding failed for listen port 8787`

**Why:** something on that compute node already uses the key proxy's port —
another hub, or another session of yours.

**Fix:** stop the other user of the port, or change `proxy_port`. With
`[llm] proxy = false` this port isn't used at all.

### With `transport = "reverse"`: the session connects, then keeps dropping with `ECONNRESET`

**Why:** the tunnel from the compute node to the login node died, and
everything reaches the node through it.

**Fix:** usually none — the runner reopens the tunnel and publishes the new
port, and the hub picks it up on its next try. The job log on the cluster,
`~/.agent-remote/logs/job-<jobid>.log`, shows both, in lines starting with
`relay:`.

### Replies arrive in one lump instead of word by word

**Why:** something between the hub and the model provider holds the reply back
until it's complete.

**Fix:** if you put a proxy in front of the hub's key proxy, add
`proxy_buffering off;` to it.
