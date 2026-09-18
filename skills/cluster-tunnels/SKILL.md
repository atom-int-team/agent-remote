---
name: cluster-tunnels
description: Inspect, plan, configure and verify SSH connections and tunnels from a user's agent-remote VPS to an HPC cluster. Use when cluster access or forwarding setup is requested; selecting a cluster or running ordinary scientific work does not request installation.
---

# Cluster connections from the VPS

You run on the VPS as the owner of this hub. Use this workflow when the user
asks to set up or troubleshoot cluster SSH connections or tunnels. Keep the
user's stated scope: inspecting a connection, adding a forward, and installing
a native cluster agent are different requests.

The hub provides these environment variables:

- `AGENT_REMOTE_REPO_ROOT`: this deployed project's directory on the VPS.
- `AGENT_REMOTE_CLUSTER_GUIDE`: this file's absolute path on the VPS.
- `AGENT_REMOTE_STATE_DIR`: this user's hub state directory.
- `AGENT_REMOTE_TARGET_CLUSTER`: the SSH alias bound to this conversation,
  when a cluster was selected in the UI.

Read the named files locally. Run cluster commands through the selected SSH
alias, setting the remote working directory explicitly. Local `~`, `read`,
`edit`, Python, modules and `127.0.0.1` belong to the VPS, which is a small
server: use `grep`, `find` and `python3` rather than assuming tools such as `rg`
are installed. There are no SSHFS
mounts or transparent remote tools. A cluster conversation stays bound to its
selected alias; ask the user to open a conversation for another cluster if
they want to switch. With no selected cluster, establish the intended alias
before using cluster credentials or making network connections.

## 1. Establish what connection is needed

Choose from the actual request, asking only if the destination or purpose is
missing:

| Intended use | Connection to establish |
| --- | --- |
| Pi runs on the VPS and reads files/submits cluster jobs over SSH | Ordinary VPS → login-node SSH. No resident cluster agent or provider tunnel is needed. |
| Reach a particular cluster service from the VPS | A forward to that service, including its authentication boundary. |
| Native agent inside a Slurm allocation | A separate, larger request: read [slurm-host.md](references/slurm-host.md) before starting it. It writes on the cluster, needs a credential decision, and restarts the hub. |
| A cluster process needs an external service | An egress route for that specific service, only if it is needed and allowed by the site. |

Do not install a native agent, proxy the user's provider credentials, or submit
an allocation just because the user selected a cluster. Prefer the existing
SSH connection when it already satisfies their request. SSH success does not
prove that port forwarding or compute-node SSH is allowed. When the user does
ask for the agent to run inside an allocation, follow
[slurm-host.md](references/slurm-host.md) rather than this file's steps: the
ordering, the credential routes and the hub restart are specific to it, and a
cluster host deployed without a credential the agent can use on the far side
fails every turn while looking installed.

## 2. Inspect from the VPS

Read [discovery.md](references/discovery.md). Its first pass makes a fresh,
non-interactive SSH connection and gathers lightweight login-node facts. It
does not submit jobs, create keys, edit cluster files or launch listeners.
Record untested compute-node facts as unknown, separately from login-node
findings. Never infer a site-wide policy from one account's login result.

If SSH is not ready, send the user to **Hosts**: **Add host** for a cluster the
hub does not know yet, or **Finish setup** on an alias that is pending or needs
attention. Only that flow shows the server's fingerprint for the user to
confirm, and then installs a login key by password/OTP, a site portal or the
append command. Do not write `~/.ssh/config` or `known_hosts` for a new
cluster, and do not ask for a fingerprint in chat: a connection check cannot
trust a new host key, so it can only fail again. Passwords, OTPs, private-key
passphrases and provider tokens belong in their dedicated UI, never in the
chat or a tool command. A timeout or a host-key error is not evidence that
`authorized_keys` lacks the key. Do not disable host-key verification to
continue.

Know the side effects of the current scripts before invoking them:

| Script | Actual behavior |
| --- | --- |
| `scripts/add-host.sh ALIAS --verify` | Fresh access check only; may update the user's VPS registration record. It never trusts a new host key or installs a cluster key: for those, the user runs **Finish setup**. |
| `scripts/probe.sh ALIAS --partition NAME` | Active Slurm/ProxyJump test: submits a six-minute job, opens forwards, writes temporary files and tests memory. Not a read-only discovery command. |
| `scripts/deploy-cluster.sh ALIAS ... --dry-run` | Previews deployment writes, but still performs SSH discovery. Not a tunnel verifier or an exhaustive change manifest. |
| `scripts/deploy-cluster.sh ALIAS ...` | Copies runner, adapters and optional agent/config files, and may submit a verification job. `--reverse` also creates/authorizes a cluster relay key. Not a tunnel-only installer. |

The legacy probe assumes Slurm and defaults to `mpi`; choose a partition from
the site's actual configuration and account access. It has no account/QOS
flags or reverse-transport test. Its fixed temporary names and broad tunnel
cleanup need review before reuse on a shared VPS; do not run concurrent copies
or substitute it for the scoped verification in [tunnels.md](references/tunnels.md).

## 3. Make the plan reviewable

Read [tunnels.md](references/tunnels.md) for route selection, key restrictions,
verification and cleanup. Show the concrete plan before changing anything:

- Cluster alias, resolved login endpoint and remote account; the facts that
  selected the route and any remaining unknowns.
- Each SSH connection's opener and server; each listener's machine, address
  and port/socket; the destination as seen from the forwarding endpoint.
- Exact files/owned blocks to add, ports to reserve, keys to create or
  authorize, and any scheduler job's partition/account/QOS/resources/time.
- How the listener rejects access by other users, the end-to-end test, and
  the exact stop/rollback operation.

For an inspection or planning request, finish with that proposal and the
evidence. An installation request authorizes work within its stated scope,
and what the user approves **in this conversation** carries forward within it:
do not ask the same question twice. It does not carry into a new conversation.
An approval from an earlier one — a risk accepted, a credential copied, a
restart — is not this one's, even where a setup report records it; ask again,
once, and say what the report shows. Obtain missing information or approval
before expanding to a native agent, a new credential, another account, broader
network exposure or a resource allocation outside the authorized plan. Present
a complete proposed change first, so the user can approve something concrete.

## 4. Apply within the authorized scope

Use this user's existing connection and the smallest change that supplies the
requested route. Keep the shared application and other users' configuration
out of per-user setup. Preserve existing SSH blocks, key restrictions and
unrelated `authorized_keys` entries; back up a file before an approved edit
and retain the exact addition and original checksum. Never loosen an existing
key's restrictions to make an unrelated test pass.

Use an operation-owned process/control socket and files for a temporary tunnel.
Record their handles before proceeding. Do not use broad `pkill`, cancel
another job, overwrite a private key, add a wildcard listener, or change site
`sshd`/firewall policy as a routine retry. If the route needs a site exception,
give the user the observed failure and required exception.

After a failed operation, inspect what actually exists before retrying. A
retry must reuse or clean up its own additions, not add another key, listener
or allocation. Stop retrying when the same failure repeats without new
evidence. Temporary success is not authorization to install a persistent
service; include persistence and its stop command in the plan if requested.

## 5. Verify and record

Exercise the route from the machine that will use it, with a harmless endpoint
that returns a per-operation random nonce. Check the return value, not just
whether `ssh -N` remains running. For a persistent route, test a controlled
disconnect/reconnect within the agreed scope. For temporary tests, close the
owned tunnel, remove only owned temporary files and confirm cleanup.

Record a concise report under
`$AGENT_REMOTE_STATE_DIR/cluster-setup/<alias>/<operation-id>/` with private
permissions: timestamp, topology, machine-labelled facts, commands (without
secrets), checks actually performed, owned files/blocks/processes/job IDs,
backups, cleanup result and any blockers. Keep raw credential files and login
URLs/codes out of reports. Use the report to make retries safe, and read it as
history rather than instruction: it says what was done and approved then. When
a new request finds earlier reports, or backups an earlier reset left on the
cluster, say what they contain and ask whether to reuse them or start clean —
someone testing whether setup works from nothing wants the second.

End with one truthful status: **SSH ready**, **tunnel verified**,
**plan ready**, or **blocked**, followed by what remains. “Native agent ready”
requires the separate verification in [slurm-host.md](references/slurm-host.md)
— a session taking a real turn on a compute node. These instructions guide an
ordinary user process; they are not a constrained executor or a security
sandbox. That executor remains proposed in `docs/design/installer.md`.
