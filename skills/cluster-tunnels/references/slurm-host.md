# Standing up a `runner = "slurm"` host

Read this when the user asks for the **agent itself to run on the cluster**,
inside a Slurm allocation, rather than on the VPS reaching the cluster over SSH.
[SKILL.md](../SKILL.md) covers that second case and hands off here for this one.

This is an installation, not an inspection. It writes files on the cluster,
edits the hub's config and restarts the hub — which drops every live session
that hub is serving. Do it when the user asks for it. Adding an SSH host,
selecting a cluster, or asking the agent to submit a job is not that request:
an ordinary VPS session already reads cluster files and runs `sbatch` over SSH.

The honest test of "done" is one sentence: **a session on that host takes a
real turn, on a compute node, and the model answers.** Everything below exists
to make that true, and nothing short of it should be reported as ready.

## 0. What the request already authorizes

"Set up an allocation host on `<cluster>`" authorizes the whole of it, in the
user's own files. Do not stop to re-ask for each step: check SSH, deploy the
cluster side into **your own** cluster home, write the `[hosts.<name>]` block in
**your own** state directory, place a credential by the route the user picked,
verify, and report. Carry that authorization forward across a wake-up or a
resumed session of **this conversation**. A new conversation starts without it:
the credential route, the exposure and the restart are chosen again, even when a
report under `$AGENT_REMOTE_STATE_DIR/cluster-setup/` records an earlier yes.
Quote what the report says, so the question takes one answer.

Come back to the user for exactly four things: a credential route they have not
chosen in this conversation (§3), an exposure they have not accepted in it
(below), the hub restart when you are running on that hub (§4), and anything
outside their own files — the root-owned application tree, another person's
home, a site policy exception.

**Earlier attempts are context, not a plan.** If `cluster-setup/<alias>/` holds
reports, or the cluster holds a previous install or a reset's backups, say what
you found and ask whether to reuse it or start clean. Do not restore a backup on
your own initiative: a user who reset the host is often testing exactly the path
from nothing.

**Never end a setup with nothing delivered.** If one step is blocked, finish
every step that is not, then name the single remaining action and who has to
take it. A staged config block plus a verified cluster-side deploy is a useful
outcome; an abandoned task with a paragraph of reasoning is not.

One blocker is common enough to name here: the runner's control port
authenticates nobody, so on a shared node or under `transport = "reverse"`
standing this host up also opens command execution as the cluster account.
Assess it with [runner-control-auth.md](runner-control-auth.md) — and note that
assessing it is a step in this install, not an exit from it. Where the
assessment comes back *not exposed* (exclusive nodes over `proxyjump`), record
the evidence and **continue the setup**. Where it comes back exposed, put the
three options to the user — exclusive allocation, the patch, or accepting the
risk — and continue with whichever they choose.

---

## 1. What has to be true, and who supplies it

| Piece | Where it lives | Supplied by |
| --- | --- | --- |
| Non-interactive SSH to the login node | the hub's `~/.ssh/config` | already done, or [SKILL.md](../SKILL.md) §2 |
| A partition and account the user may run in | the site | **ask the user** — never guess |
| SSH from login node to a held compute node, or a way around it | the site | `probe.sh`, then `transport` |
| `python3` ≥ 3.6 on compute nodes, and `runner.py` under `$HOME` | the cluster | `deploy-cluster.sh` |
| An agent binary that runs on a *compute* node | the cluster | `deploy-cluster.sh`, or the site's own install |
| **Model credentials the agent can actually use there** | hub *or* cluster | §3 — nothing supplies this by default |
| `[hosts.<name>]` with `runner = "slurm"` | the hub's live `config.toml` | you, §4 |
| A hub restart | systemd on the VPS | you, §4 |

The sixth row is the one that gets skipped. `deploy-cluster.sh` copies
`runner.py`, the history adapters, the agent extensions and the model
catalogue. **It copies no credential, and neither does anything else in this
repository.** The Pi accounts UI writes to the VPS's own `~/.pi/agent/auth.json`
and stops there. So unless the hub proxies the model traffic (§3A), a freshly
deployed cluster host reaches the point of spawning an agent that cannot
authenticate, and every turn fails in a way that reads like a broken install.

## 2. Order of operations

Each step proves something the next one assumes. Do not reorder them to save a
minute; a failure in step 4 that is really a step 2 problem costs an hour.

```bash
ALIAS=mycluster     # the ssh_alias, already working non-interactively
PART=normal         # the partition the USER named, not a guess

ssh -o BatchMode=yes "$ALIAS" 'sinfo -h -o "%P %a %l %D %T" | head'
ssh -o BatchMode=yes "$ALIAS" 'sacctmgr -nP show assoc user=$USER format=Account,Partition,QOS'
```

1. **Discovery** — [discovery.md](discovery.md). Login-node facts only, no
   writes. Confirm Slurm exists at all, which partitions the account may use,
   and whether `$HOME` is shared (it must be; `/tmp` is node-local almost
   everywhere and a runner writing there is invisible from the login node).
2. **Decide partition, account, QOS, cpus, mem, walltime** with the user. The
   allocation holds a node for a shell, not for computation — 1–2 CPUs and a
   couple of GB. Real work is `sbatch`ed separately.
3. **Probe** — `scripts/probe.sh "$ALIAS" --partition "$PART"`. It submits a
   short job, SSHes to the allocated node and tests both forward directions.
   Know its limits before you lean on it: it assumes Slurm, defaults to `mpi`,
   has **no account or QOS flag**, and does not test reverse transport. If the
   site requires `--account`, the probe cannot express it — verify the
   equivalent by hand with one `sbatch` rather than reporting a false failure.
   Its "ssh to a held compute node" check is the load-bearing one: if that is
   refused, this design needs `transport = "reverse"`, not a retry.
4. **Deploy** — `scripts/deploy-cluster.sh "$ALIAS" --partition "$PART"`, with
   the resources from step 2 (`--cpus`, `--mem`, `--account`) so its short
   verification job fits the site's rules, and `--job-name` for the host's
   allocations. Add `--reverse` where the node takes no inbound connection,
   `--agent-path` for an agent that is already installed, `--agent-config-dir`
   when that agent is not Pi itself (§4), and `--no-codex` when Codex is not
   wanted. Run it with `--dry-run` first and show the user what it will write.
   Run the script as shipped: if it cannot express what this site needs, report
   the missing option rather than patching a copy. It is not destructive to an
   existing interactive setup: every extension is inert unless the hub sets its
   environment variable.
5. **Credentials** — §3. Decide *before* writing config, because the decision
   changes what goes in it.
6. **Config and restart** — §4.
7. **Verify** — §5. A turn on a compute node, or it is not ready.

## 3. Credentials: the decision that has to be made on purpose

Two routes, and the choice belongs to the user because it decides where their
provider secret ends up.

### A. The hub holds the key (`[llm] proxy = true`)

The hub injects a placeholder `ANTHROPIC_API_KEY=agent-remote-proxied-key` and
`AGENT_REMOTE_LLM_PROXY=http://127.0.0.1:<port>` into the agent's environment,
and substitutes the real key on the way out. The cluster stores nothing worth
stealing, and compute nodes with no outbound internet still work. This is the
right answer for an **API-key** provider.

Three things make it silently not work:

- **The redirect is done by an extension, not an environment variable.**
  `agent-remote-llm-proxy.js` is installed by `deploy-cluster.sh` into
  `~/.pi/agent/extensions` only. A differently named build reads a different
  directory — `~/.<name>/agent` — so without `--agent-config-dir .<name>` the
  extension is absent, nothing redirects, and the agent quietly runs on
  whatever credentials it finds. This is an easy mistake to make with a
  renamed build.
- **`api_key_env` must be set in the hub's environment.** Under systemd that is
  the unit's environment, not your login shell. Unset, the proxy forwards
  without a key and every turn fails upstream.
- **`[llm] proxy` is deployment-wide.** It is not a per-host key, and it
  defaults to **true** when the `[llm]` table is absent. Every host except the
  hub's own synthesized Pi host (`shared-pi` or `hub`) gets the placeholder. So turning it on to serve the
  cluster also hands the placeholder to a host that had working credentials of
  its own, and turning it off to protect that host removes the cluster's only
  route to a key. If one hub genuinely needs both, say so plainly rather than
  half-configuring it.

### B. The agent authenticates on the cluster (`[llm] proxy = false`)

Required whenever the credential is a **subscription / OAuth login** rather
than an API key: there is no key for the hub to inject. Then the agent needs
its own credential file on the cluster, at `~/<config-dir>/agent/auth.json`
where `<config-dir>` is that build's own (`.pi` for Pi itself;
codex uses `~/.codex/auth.json`). `$HOME` is shared, so a file written from the
login node is what the compute node reads.

Get it there by one of these, in preference order, and only with the user's
explicit go-ahead for that specific choice:

1. **A credential the site already publishes.** Some sites or research groups
   keep shared credentials with their own install/reauth commands. Use that
   command; do not hand-copy around it.
2. **Sign in on the cluster**, so no second copy of the credential exists. The
   OAuth callback lands on a fixed loopback port on the machine running the
   login, which means forwarding that port out to a browser — the same trick
   `scripts/hub-login.sh` uses for the VPS, with one more hop. Run it where the
   agent runs: a login node under a memory cap will kill the attempt, and that
   says nothing about the credential.
3. **Copy the hub's `auth.json`**, accepting what a copy costs (below).

Whatever the route, the file's invariants are not optional — the hub's own
credential bridge refuses anything looser, and so should you:

```bash
ssh -o BatchMode=yes "$ALIAS" 'umask 077; mkdir -p ~/.pi/agent'
# then place auth.json as mode 0600, owned by the user, not a symlink
ssh -o BatchMode=yes "$ALIAS" 'ls -ln ~/.pi/agent/auth.json; stat -c %a ~/.pi/agent'
```

Never read the file's contents into the conversation, a tool argument that gets
logged, a shell history or a setup report. Move it as bytes; verify by mode,
ownership and the agent's own status command, not by looking at the token.

**What a copy costs, and the user must hear it before choosing it:**

- **An OAuth credential is refreshed in place.** Two machines refreshing one
  credential drift apart, and the cluster's copy goes stale — re-copying is
  then a routine chore, which is exactly why sites that share credentials ship
  a `reauth` command.
- **Logout revokes at the provider.** One `logout` against a shared credential
  signs out everybody who holds a copy of it.
- **An API key on a cluster `$HOME` is a stored secret on shared storage**,
  with a far wider blast radius than the VPS. That is what route A is for —
  prefer it for API keys instead of copying one onto the cluster.

### One more shared-filesystem hazard

Where `$HOME` is a network filesystem without coherent cross-node locking,
**all agent processes sharing one config directory must run on one node.** Two
processes on two nodes each believe they hold the lock and corrupt the agent's
history databases — Codex's SQLite under `~/.codex` is the usual casualty. Pin
the allocation to a single-node partition where the site offers one, and warn
the user if they also run the same agent interactively on another node.

## 4. The config is on the VPS, and it is read once

The live per-user config is `$AGENT_REMOTE_STATE_DIR/config.toml` — normally
`/home/<user>/.agent-remote/config.toml`. The copy in a repo checkout is an
example, and a workstation's own `~/.agent-remote/config.toml` is a different
hub entirely; editing either changes nothing that runs on the cluster.

```toml
[hosts.mycluster]
runner      = "slurm"
ssh_alias   = "mycluster"    # the SSH config is the host registry; nothing else here
partition   = "normal"
cpus        = 1
mem         = "2G"
walltime    = "24:00:00"
default_cwd = "~/"
# transport    = "reverse"                        # only where the node takes no inbound connection
# sbatch_extra = ["--account=myproject"]          # only if the site requires it

[hosts.mycluster.agents.pi]
command = ["~/.agent-remote/bin/pi", "--mode", "rpc"]
```

That agent block is for **Pi itself**. A renamed Pi-family build reads its own
config directory — `~/.<name>/agent`, which its package metadata names — and is
declared under its own name, not as `pi`. Declared as `pi`, the app labels it Pi
and its saved history is looked for in `~/.pi`, where it is not:

```toml
[hosts.mycluster]
# … as above, plus:
agent = "mybuild"

[hosts.mycluster.agents.mybuild]
command               = ["~/.local/bin/mybuild", "--mode", "rpc"]
model_args            = ["--model", "{model}"]
resume_args           = ["--session", "{resume}"]
system_prompt_args    = ["--append-system-prompt", "{system_prompt}"]
model_catalog_command = "agent-remote-models"
history               = "pi"
history_path          = "~/.agent-remote/bin/pi-threads.py"
history_dirs          = ["~/.mybuild/agent/sessions"]
```

Check that directory on the cluster before writing either block; the name of a
wrapper script is not evidence of which build it runs.

`deploy-cluster.sh` prints a block to paste — in the renamed form when
`--agent-config-dir` names one build other than `.pi`. Keep hostnames, ports,
ProxyJump chains and identity files in `~/.ssh/config`, not here.

Adding a **second** host on the same cluster — a bigger partition, say — needs a
distinct `job_name` (it defaults to `remote`). Two hosts sharing one job name
make the hub adopt the wrong allocation, and the symptom is a session that
lands on the other host's node.

Then, and only then:

- The hub loads its config **once, at process start**. Until it restarts,
  nothing you wrote is in effect.
- The restart is the one step that may not be yours to take. A single-user
  install (`scripts/install.sh`) runs the hub as your own user unit; the
  multi-user deployment runs `agent-remote@<user>` under the system manager.
  Find out rather than assume, with checks that restart nothing:

```bash
systemctl --user is-active agent-remote              # active: yours, systemctl --user restart agent-remote
sudo -n -l systemctl restart "agent-remote@$USER"    # listed: the multi-user restart is yours
```

  Where the restart is yours, take it on the terms below, then finish §5
  yourself. Where neither is, **do not** reach for `agent-remote-publish` — it restarts every
  enrolled user's hub, including other people's. Stage everything else, verify
  what can be verified without a restart (the SSH route, the cluster-side
  deploy, the credential, the config block's syntax), and hand back exactly one
  command with the reason it is needed. An administrator can make this
  self-service with one sudoers line pinned to the user's own instance —
  `<user> ALL=(root) NOPASSWD: /usr/bin/systemctl restart agent-remote@<user>.service`
  — which grants nothing new, since the unit already runs as that user.
- A restart interrupts live sessions. Ask before taking one if the user has
  work running.
- **When you run on that hub, the restart ends your own turn.** The process
  answering the user is one of the sessions it stops, and nothing you would say
  after it arrives. So ask in this conversation first, whatever an earlier one
  approved, and finish your reply before the restart happens: start it detached
  and delayed long enough to end your turn — for example
  `systemd-run --user --on-active=30s --timer-property=AccuracySec=1s systemctl --user restart agent-remote`,
  where the accuracy keeps systemd's default one-minute slack off the delay —
  and say in that final reply what will happen and where the result will
  appear. A verification that has to outlive the restart runs in its own
  detached unit and records its result in the operation's report and in the
  session it opens on the new host; name both, because this conversation will
  not hear back.
- Allocation settings land at the **next submission**, not on the running job.
  What is actually running is the deployed `~/.agent-remote/job-<host>.sh` on
  the cluster; read it when the config and the behaviour disagree.

## 5. Verify, then report

In this order, stopping at the first failure:

```bash
JOB=remote          # this host's job_name; "remote" is the parser's default
ssh -o BatchMode=yes "$ALIAS" "squeue -u \$USER -n $JOB -o '%i %T %N %L'"
ssh -o BatchMode=yes "$ALIAS" 'tail -n 40 ~/.agent-remote/logs/job-*.log'
```

1. The allocation reaches `RUNNING` on a node.
2. The hub shows the host connected, not stuck at `queued`.
3. A session on that host takes a turn that calls a tool — `hostname` should
   answer with a compute node, not the login node.
4. The model list and history load, if the user cares about either.

Write the report [SKILL.md](../SKILL.md) §5 asks for, under
`$AGENT_REMOTE_STATE_DIR/cluster-setup/<alias>/<operation-id>/`: what was
installed on the cluster, the config block added, the restart taken, the
credential route chosen (**never the credential**), and what remains.

Report one status. **Native agent ready** requires step 3 above to have
actually happened. Short of that, the truthful answers are *deployed, not
verified*, *plan ready*, or *blocked*, each with the specific next action.

## 6. When the cluster does not cooperate

Diagnose from this table before improvising. Most of these look like a broken
agent and are not.

| Symptom | What it is | Do |
| --- | --- | --- |
| `sinfo`/`sbatch` not found | not a Slurm site, or a login shell without the scheduler in `PATH` | check `PATH` non-interactively; if there is no Slurm, `runner = "login"` may be the honest answer — or stop |
| Partition rejected, or job held on `AssocMaxJobs`/`InvalidAccount` | account or QOS, not the config | ask the user for the account; add `sbatch_extra = ["--account=..."]` |
| Job never leaves `PENDING` | the queue is full | `squeue -u $USER -n <job_name>` gives the reason; smaller `cpus`/`mem`, or another partition |
| Job leaves the queue, no log at all | Slurm does not expand `$HOME` inside `#SBATCH` directives | the hub passes `--output`/`--error` on the command line for this reason; do the same when testing by hand |
| `<agent> --version` killed on the login node (exit 137) | the login-node memory cap — the reason this host type exists | ignore it; only the compute-node check counts |
| `ssh -J` to the held node refused | the site does not allow it | `transport = "reverse"` plus `deploy-cluster.sh --reverse`; do not retry the hop |
| Your own strict `ssh -J` test fails on the node's unknown host key | your test's strictness, not the hub's | the hub trusts node keys on first use, reached through the strictly verified login node, in `$AGENT_REMOTE_STATE_DIR/known_hosts_nodes` (so does `deploy-cluster.sh`); do not add node keys to `~/.ssh/known_hosts` |
| `Permission denied (publickey)` from the node, login node fine | the second hop: `from=` in `authorized_keys` lists only the hub, or a non-default key name | add the login node's internal address; see [docs/clusters.md](../../../docs/clusters.md) |
| Runner starts, hub never finds it | `endpoint.json` on node-local `/tmp` | keep it under `$HOME` |
| No `python3` on the compute node | `runner.py` cannot run | stop and report; there is no workaround here |
| Agent starts, answers nothing | a wrapper script swallowing stdin before `exec` | the runner probes for up to 180 s and then names the wrapper; fix the wrapper, keep it |
| `remote port forwarding failed for listen port 8787` | another hub or session holds the LLM-proxy port on that node | a different `proxy_port`, or find the other holder |
| Turns fail with an auth error | §3 — nobody put a credential where the agent looks, or the placeholder overrode a working one | re-read §3; do not reinstall the agent |
| The port is reachable by other users on the node or login node | the control port authenticates nobody | [runner-control-auth.md](runner-control-auth.md) — assess exposure, then propose; never widen access to finish setup |

Throughout: touch only jobs named by this host's `job_name` — which defaults to
`remote`, whatever `docs/clusters.md` prose says — and never `scancel -u $USER`. Do not hold an allocation while you edit
config; release it and let the next message re-submit. Do not loosen an
existing key's restrictions, add a wildcard listener or `pkill` broadly to get
past a failure. If the same failure repeats with no new evidence, stop and hand
the user the observed error and the exception it needs.

Deeper background for every mechanism above: [docs/clusters.md](../../../docs/clusters.md).
