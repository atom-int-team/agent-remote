# First-pass discovery

Start with the selected alias and the user's stated purpose. Resolve paths
from the environment supplied by the hub; do not assume where the checkout
lives or use the administrator's account.

The following Bash example runs **on the VPS**. It gathers only login-node
facts and uses a fresh SSH connection, so an existing multiplexed connection
cannot conceal revoked credentials. If no alias was selected, have the user
select/register one before running it.

```bash
target=${AGENT_REMOTE_TARGET_CLUSTER:?Select a cluster for this conversation}
case "$target" in
  ''|[!a-zA-Z0-9]*|*[!a-zA-Z0-9._-]*) printf '%s\n' 'Invalid cluster alias' >&2; exit 2 ;;
esac

# Only connection metadata; do not print the complete SSH config/environment.
ssh -G "$target" | awk '$1 ~ /^(hostname|user|port|proxyjump|identityfile)$/ {print}'

ssh -T -o BatchMode=yes -o ConnectTimeout=15 \
  -o ServerAliveInterval=10 -o ServerAliveCountMax=2 \
  -o StrictHostKeyChecking=yes -o ClearAllForwardings=yes \
  -o ControlMaster=no -o ControlPath=none "$target" 'sh -s' <<'REMOTE'
LC_ALL=C
export LC_ALL
printf 'location=login-node\n'
printf 'host='; hostname
printf 'user='; id -un
printf 'uid='; id -u
printf 'home=%s\n' "$HOME"
uname -srm
if command -v getconf >/dev/null 2>&1; then getconf GNU_LIBC_VERSION 2>/dev/null || true; fi
if command -v python3 >/dev/null 2>&1; then python3 --version 2>&1; fi
if command -v ssh >/dev/null 2>&1; then ssh -V 2>&1; fi
ulimit -a
for file in /sys/fs/cgroup/memory.max /sys/fs/cgroup/memory/memory.limit_in_bytes; do
  if [ -r "$file" ]; then printf '%s=' "$file"; cat "$file"; fi
done
for tool in sbatch squeue sinfo scancel qsub qstat bsub bjobs srun scontrol; do
  command -v "$tool" 2>/dev/null || true
done
if command -v timeout >/dev/null 2>&1 && command -v sinfo >/dev/null 2>&1; then
  timeout 15 sinfo -h -o '%P %a %l %D %t' || true
fi
if command -v module >/dev/null 2>&1; then module -t list 2>&1 || true; fi
if command -v findmnt >/dev/null 2>&1; then findmnt -n -T "$HOME" -o TARGET,FSTYPE || true; fi
REMOTE
```

Run this through a bounded tool call; stop a hung operation by its own handle.
The commands do not intentionally write cluster files or allocate resources;
site login hooks and SSH audit logs may still run. An unavailable command is
an unknown capability, not evidence that the site has no such capability.
Readable `ulimit`/cgroup files are context, not proof of every site policy.

Classify a failed connection before taking another action:

| Evidence | Next step |
| --- | --- |
| DNS error, timeout, connection refused | Check endpoint, VPS reachability, VPN/jump-host/source-IP requirements. Do not generate replacement keys. |
| Unknown host key | Ask the user to press **Finish setup** on the alias in Hosts; it shows the fingerprint for them to confirm. Do not collect fingerprints in chat. |
| Changed host key | Stop and report it. Do not remove a known-hosts entry just to silence the error. |
| SSH reaches authentication but rejects credentials | Check account/key registration and the hub's SSH agent. Offer the existing key-only/portal flow; password login is optional. |
| Login works; compute SSH fails | Confirm the allocated node, remote username, key selection and site policy before choosing a reverse route. |
| Scheduler absent or unfamiliar | Pi can still use ordinary SSH. Slurm deployment scripts do not establish PBS/LSF/SGE support. |

Compute facts require execution **inside an allocation**. Do not infer GPU,
libc, CPU ISA, memory limit, shared-home visibility, provider egress or
compute-to-login routing from the login node. For an authorized active probe:

1. Reuse a suitable allocation only if its owner and workload allow the test;
   otherwise specify one bounded job and the site-required account/QOS in the
   plan. Queue waiting is not an SSH failure.
2. Capture only the scheduler's parsable stdout as the job ID, validate it,
   and retain stderr separately. Record the ID immediately. On uncertain
   submission, find that operation's unique job name before submitting again.
3. Resolve the assigned node from that job. Use the **remote** username and
   explicitly selected identity for a second SSH hop; an `IdentityFile` in
   the login alias's block does not automatically apply to the compute host.
4. Read the compute-node facts with location/job/node labels. Verify shared
   storage only with an agreed operation-owned marker, not by assuming that
   identical `$HOME` strings mean shared filesystems.
5. Cancel only that probe job and check its state. Report a cleanup failure.

The legacy `probe.sh` can provide evidence for its supported Slurm/ProxyJump
case after its side effects are in scope. Always pass the discovered partition.
It cannot prove a reverse route, it can write known-host entries, and its
hardcoded 300 MB memory test is not appropriate for every allocation. Inspect
the local script before reusing it; do not silently edit the shared copy to
fit a cluster.
