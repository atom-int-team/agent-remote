#!/usr/bin/env bash
# Can this Slurm cluster host a runner = "slurm" agent? See docs/clusters.md.
#
#   ./scripts/probe.sh <ssh-alias> [--partition mpi] [--binary /path/to/agent] [--keep-job]
#
# Emits a PASS/FAIL/SKIP line per check plus raw detail, and exits non-zero if a
# load-bearing check fails.  Everything runs through the alias in ~/.ssh/config;
# no hostnames are baked in.

set -uo pipefail

HOST=""
PARTITION="mpi"
BINARY=""
KEEP_JOB=0
JOB_MINUTES=6

while [[ $# -gt 0 ]]; do
	case "$1" in
		--partition) PARTITION="$2"; shift 2 ;;
		--binary)    BINARY="$2";    shift 2 ;;
		--keep-job)  KEEP_JOB=1;     shift ;;
		-h|--help)
			sed -n '2,12p' "$0"; exit 0 ;;
		*)
			if [[ -z "$HOST" ]]; then HOST="$1"; shift; else echo "unexpected arg: $1" >&2; exit 2; fi ;;
	esac
done

if [[ -z "$HOST" ]]; then
	echo "usage: $0 <ssh-alias> [--partition NAME] [--binary PATH] [--keep-job]" >&2
	exit 2
fi

SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=15 -o StrictHostKeyChecking=accept-new)
FAILED_CRITICAL=0
JOB_ID=""
NODE=""

hr()   { printf '\n%s\n' "────────────────────────────────────────────────────────────"; }
pass() { printf '  \033[32mPASS\033[0m  %s\n' "$*"; }
fail() { printf '  \033[31mFAIL\033[0m  %s\n' "$*"; }
skip() { printf '  \033[33mSKIP\033[0m  %s\n' "$*"; }
info() { printf '        %s\n' "$*"; }
head2(){ hr; printf '%s\n' "$*"; }

# Run a command on the login node.
lab() { ssh "${SSH_OPTS[@]}" "$HOST" "$@"; }

# Run a command on the allocated compute node, hopping through the login node.
#
# The compute node is NOT in ~/.ssh/config, so OpenSSH falls back to the LOCAL
# username for the final hop. That fails wherever the local and cluster
# usernames differ, and the failure looks exactly like pam_slurm_adopt refusing
# the connection. Always address the node as <remote-user>@<node>.
cnode() { ssh "${SSH_OPTS[@]}" -J "$HOST" "${USER_REMOTE}@${NODE}" "$@"; }

cleanup() {
	if [[ -n "$JOB_ID" && "$KEEP_JOB" -eq 0 ]]; then
		printf '\ncancelling probe job %s\n' "$JOB_ID"
		lab "scancel $JOB_ID" >/dev/null 2>&1
	elif [[ -n "$JOB_ID" ]]; then
		printf '\nleaving probe job %s running (--keep-job)\n' "$JOB_ID"
	fi
}
trap cleanup EXIT

printf 'agent-remote Phase 0 probe\n'
printf 'host=%s partition=%s date=%s\n' "$HOST" "$PARTITION" "$(date -u +%Y-%m-%dT%H:%M:%SZ)"

# ── 0. reachability ────────────────────────────────────────────────────────────
head2 "0. SSH reachability + login-node facts"
if LOGIN_INFO=$(lab 'echo "$(hostname) $(whoami)"; uname -r; ldd --version 2>/dev/null | head -1; python3 --version 2>&1' 2>&1); then
	pass "ssh $HOST works"
	while IFS= read -r l; do info "$l"; done <<<"$LOGIN_INFO"
else
	fail "cannot ssh to $HOST"
	info "$LOGIN_INFO"
	exit 1
fi

USER_REMOTE=$(lab 'echo $USER' 2>/dev/null | tr -d '[:space:]')
if [[ -n "$USER_REMOTE" ]]; then
	info "remote user: $USER_REMOTE (local: $(whoami))"
	[[ "$USER_REMOTE" != "$(whoami)" ]] && info "local and cluster usernames differ — compute-node hops must use ${USER_REMOTE}@<node>"
else
	fail "could not determine the remote username"
	exit 1
fi

# ── 1. partitions ──────────────────────────────────────────────────────────────
head2 "1. Partitions (sinfo)"
if SINFO=$(lab "sinfo -o '%P %l %D %t %c %m'" 2>&1); then
	pass "sinfo works"
	while IFS= read -r l; do info "$l"; done <<<"$SINFO"
	if grep -qE "^${PARTITION}\*?[[:space:]]" <<<"$SINFO"; then
		pass "partition '$PARTITION' exists"
		info "$(grep -E "^${PARTITION}\*?[[:space:]]" <<<"$SINFO" | head -5)"
	else
		fail "partition '$PARTITION' not found in sinfo output"
		FAILED_CRITICAL=1
	fi
else
	fail "sinfo failed — is this a Slurm cluster?"
	info "$SINFO"
	FAILED_CRITICAL=1
fi

# ── 1b. login node memory cap ──────────────────────────────────────────────────
head2 "1b. Login-node limits (context for the 80 MB cap)"
LIMITS=$(lab 'ulimit -a 2>&1; echo "--- cgroup ---"; cat /sys/fs/cgroup/memory.max 2>/dev/null || cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || echo "no cgroup memory limit readable"' 2>&1)
while IFS= read -r l; do info "$l"; done <<<"$LIMITS"

# ── 2. submit an allocation and find the node ─────────────────────────────────
head2 "2. Submit a short allocation to '$PARTITION' (LOAD-BEARING)"
SBATCH_CMD="sbatch --parsable -J ma-probe -p ${PARTITION} -n 1 -t 00:0${JOB_MINUTES}:00 --wrap 'sleep $((JOB_MINUTES * 60))'"
# Keep stderr OUT of the job id. `--parsable` puts "<jobid>[;<cluster>]" on
# stdout and nothing else, but plenty of sites write a login banner and sbatch
# writes notices ("The job is starting as part of project: …") to stderr.
# Merging the two produced a job that was submitted, ran, and was never tracked
# or cancelled — reported as "unparseable", which reads like a broken cluster.
SBATCH_ERR="$(mktemp)"
if SBATCH_OUT=$(lab "$SBATCH_CMD" 2>"$SBATCH_ERR"); then
	JOB_ID=$(tr -d '\r' <<<"$SBATCH_OUT" | sed -n 's/^\([0-9][0-9]*\).*/\1/p' | head -n1)
	if [[ "$JOB_ID" =~ ^[0-9]+$ ]]; then
		pass "sbatch accepted — job $JOB_ID"
		[[ -s "$SBATCH_ERR" ]] && while IFS= read -r l; do info "$l"; done <"$SBATCH_ERR"
	else
		fail "sbatch printed no job id on stdout"
		info "stdout: $(tr -d '\n' <<<"$SBATCH_OUT")"
		[[ -s "$SBATCH_ERR" ]] && info "stderr: $(tr '\n' ' ' <"$SBATCH_ERR")"
		JOB_ID=""
		FAILED_CRITICAL=1
	fi
else
	fail "sbatch failed"
	info "stdout: $(tr -d '\n' <<<"$SBATCH_OUT")"
	[[ -s "$SBATCH_ERR" ]] && info "stderr: $(tr '\n' ' ' <"$SBATCH_ERR")"
	JOB_ID=""
	FAILED_CRITICAL=1
fi
rm -f "$SBATCH_ERR"

if [[ -n "$JOB_ID" ]]; then
	info "waiting for RUNNING (up to 180 s)…"
	for _ in $(seq 1 60); do
		LINE=$(lab "squeue -j $JOB_ID -h -o '%T %N'" 2>/dev/null | tr -s ' ')
		STATE=$(awk '{print $1}' <<<"$LINE")
		NODE=$(awk '{print $2}' <<<"$LINE")
		[[ "$STATE" == "RUNNING" && -n "$NODE" ]] && break
		[[ -z "$STATE" ]] && break
		sleep 3
	done
	if [[ "$STATE" == "RUNNING" && -n "$NODE" ]]; then
		pass "job RUNNING on node '$NODE'"
	else
		fail "job never reached RUNNING (last state: '${STATE:-gone}') — queue may be full"
		info "$(lab "squeue -j $JOB_ID -h -o '%T %r'" 2>&1)"
		NODE=""
		FAILED_CRITICAL=1
	fi
fi

# ── 3. ssh to the held compute node ───────────────────────────────────────────
head2 "3. SSH into the held compute node via ProxyJump (LOAD-BEARING)"
if [[ -z "$NODE" ]]; then
	skip "no allocated node"
	FAILED_CRITICAL=1
else
	if OUT=$(cnode 'hostname; echo "user=$(whoami)"' 2>&1); then
		pass "ssh -J $HOST ${USER_REMOTE}@${NODE} works — pam_slurm_adopt permits it"
		while IFS= read -r l; do info "$l"; done <<<"$OUT"
	else
		fail "ssh -J $HOST ${USER_REMOTE}@${NODE} REFUSED — use transport = \"reverse\" (docs/clusters.md)"
		info "$OUT"
		FAILED_CRITICAL=1
	fi
fi

# ── 4. TCP forwarding ─────────────────────────────────────────────────────────
head2 "4. AllowTcpForwarding on the compute node"
if [[ -z "$NODE" ]]; then
	skip "no allocated node"
else
	# -L: start a listener on the compute node with python3, forward a local port to it,
	#     and read a magic string through the tunnel.
	LPORT=$(python3 - <<'PY'
import socket
s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()
PY
)
	REMOTE_PORT=$(( 40000 + RANDOM % 20000 ))
	REMOTE_SERVER="python3 -c \"import socket;s=socket.socket();s.setsockopt(1,2,1);s.bind(('127.0.0.1',${REMOTE_PORT}));s.listen(4);c,_=s.accept();c.sendall(b'MA_TUNNEL_OK');c.close()\""
	ssh "${SSH_OPTS[@]}" -J "$HOST" -L "${LPORT}:127.0.0.1:${REMOTE_PORT}" -N -f \
		-o ExitOnForwardFailure=yes -o ControlMaster=no "${USER_REMOTE}@${NODE}" 2>/tmp/ma-probe-Lerr &
	# The -f above backgrounds ssh itself; run the server separately.
	cnode "$REMOTE_SERVER" >/dev/null 2>&1 &
	SERVER_PID=$!
	sleep 4
	GOT=$(python3 - "$LPORT" <<'PY'
import socket, sys
try:
    s = socket.create_connection(("127.0.0.1", int(sys.argv[1])), timeout=8)
    print(s.recv(64).decode(errors="replace"))
except Exception as e:
    print(f"ERR {e}")
PY
)
	if [[ "$GOT" == *MA_TUNNEL_OK* ]]; then
		pass "-L local forward through the compute node works"
	else
		fail "-L local forward failed: $GOT"
		info "$(cat /tmp/ma-probe-Lerr 2>/dev/null)"
		FAILED_CRITICAL=1
	fi
	kill "$SERVER_PID" 2>/dev/null
	pkill -f "L ${LPORT}:127.0.0.1:${REMOTE_PORT}" 2>/dev/null

	# -R: expose a local listener to the compute node, curl it from there.
	RPORT=$(python3 - <<'PY'
import socket
s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1]); s.close()
PY
)
	python3 - "$RPORT" >/tmp/ma-probe-http.log 2>&1 <<'PY' &
import http.server, socketserver, sys
class H(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        body = b"MA_REVERSE_OK"
        self.send_response(200); self.send_header("Content-Length", str(len(body))); self.end_headers()
        self.wfile.write(body)
    def log_message(self, *a): pass
socketserver.TCPServer.allow_reuse_address = True
with socketserver.TCPServer(("127.0.0.1", int(sys.argv[1])), H) as s:
    s.serve_forever()
PY
	HTTP_PID=$!
	REMOTE_RPORT=$(( 40000 + RANDOM % 20000 ))
	RGOT=$(ssh "${SSH_OPTS[@]}" -J "$HOST" -R "${REMOTE_RPORT}:127.0.0.1:${RPORT}" \
		-o ExitOnForwardFailure=yes -o ControlMaster=no "${USER_REMOTE}@${NODE}" \
		"curl -sS --max-time 8 http://127.0.0.1:${REMOTE_RPORT}/ 2>&1 || python3 -c \"import urllib.request;print(urllib.request.urlopen('http://127.0.0.1:${REMOTE_RPORT}/',timeout=8).read().decode())\" 2>&1" 2>&1)
	if [[ "$RGOT" == *MA_REVERSE_OK* ]]; then
		pass "-R reverse forward into the compute node works (LLM tunnel is viable)"
	else
		fail "-R reverse forward failed — LLM proxy tunnel will not work as designed"
		info "$RGOT"
		FAILED_CRITICAL=1
	fi
	kill "$HTTP_PID" 2>/dev/null
fi

# ── 5. compute node facts ─────────────────────────────────────────────────────
head2 "5. Compute node: python3, glibc, memory, egress"
if [[ -z "$NODE" ]]; then
	skip "no allocated node"
else
	FACTS=$(cnode 'echo "python3: $(python3 --version 2>&1)"; echo "glibc:   $(ldd --version 2>/dev/null | head -1)"; echo "kernel:  $(uname -r)"; echo "arch:    $(uname -m)"; echo "memtotal:$(awk "/MemTotal/ {print \$2/1024\" MB\"}" /proc/meminfo)"; echo "cgroup:  $(cat /sys/fs/cgroup/memory.max 2>/dev/null || cat /sys/fs/cgroup/memory/memory.limit_in_bytes 2>/dev/null || echo unknown)"' 2>&1)
	while IFS= read -r l; do info "$l"; done <<<"$FACTS"
	PYV=$(grep -oP 'python3: Python \K[0-9]+\.[0-9]+' <<<"$FACTS")
	if [[ -n "$PYV" ]]; then
		pass "python3 $PYV present on the compute node"
	else
		fail "no python3 on the compute node — runner.py cannot run"
		FAILED_CRITICAL=1
	fi

	# Memory headroom: can a process inside the allocation exceed 80 MB RSS?
	head2 "5b. Memory headroom inside the allocation (does the 80 MB cap follow us?)"
	MEMTEST=$(cnode 'python3 -c "
import sys, resource
buf = bytearray(300 * 1024 * 1024)
for i in range(0, len(buf), 4096): buf[i] = 1
print(\"rss_kb=%d\" % resource.getrusage(resource.RUSAGE_SELF).ru_maxrss)
" 2>&1' 2>&1)
	if [[ "$MEMTEST" == *rss_kb=* ]]; then
		RSS_KB=$(grep -oP 'rss_kb=\K[0-9]+' <<<"$MEMTEST")
		pass "allocated 300 MB inside the allocation (peak RSS ${RSS_KB} kB) — the 80 MB cap is login-node only"
	else
		fail "could not allocate 300 MB on the compute node"
		info "$MEMTEST"
		FAILED_CRITICAL=1
	fi

	head2 "5c. Outbound egress from the compute node (informational)"
	EGRESS=$(cnode "curl -sS -o /dev/null -w '%{http_code}' --max-time 10 https://api.anthropic.com/v1/models 2>&1" 2>&1)
	if [[ "$EGRESS" =~ ^[0-9]{3}$ ]] && [[ "$EGRESS" != "000" ]]; then
		info "HTTP $EGRESS — direct egress WORKS. The LLM tunnel stays mandatory anyway (keeps the key off cluster storage)."
	else
		info "no direct egress ($EGRESS) — the LLM tunnel is REQUIRED. Expected."
	fi
fi

# ── 6. binary compatibility ───────────────────────────────────────────────────
head2 "6. agent binary compatibility on the compute node"
if [[ -z "$BINARY" ]]; then
	skip "no --binary given (pass a single-file agent build to check it runs on a compute node)"
elif [[ ! -f "$BINARY" ]]; then
	fail "binary not found: $BINARY"
elif [[ -z "$NODE" ]]; then
	skip "no allocated node"
else
	info "copying $(du -h "$BINARY" | cut -f1) to $HOST:~/.agent-remote/probe-agent …"
	if scp "${SSH_OPTS[@]}" -q "$BINARY" "$HOST:.agent-remote-probe-agent" 2>&1; then
		lab 'chmod +x ~/.agent-remote-probe-agent' >/dev/null 2>&1
		VER=$(cnode '~/.agent-remote-probe-agent --version 2>&1 | head -3' 2>&1)
		if [[ "$VER" == *[0-9]* && "$VER" != *"error"* && "$VER" != *"not found"* && "$VER" != *GLIBC* ]]; then
			pass "binary runs on the compute node: $VER"
		else
			fail "binary does not run on the compute node"
			info "$VER"
			FAILED_CRITICAL=1
		fi
		lab 'rm -f ~/.agent-remote-probe-agent' >/dev/null 2>&1
	else
		fail "scp of the binary failed"
	fi
fi

# ── 7. login-node relay footprint ─────────────────────────────────────────────
head2 "7. Slurm client footprint on the login node (must fit the ~80 MB cap)"
FOOT=$(lab 'for b in sbatch squeue scancel sinfo; do p=$(command -v $b 2>/dev/null); if [ -n "$p" ]; then echo "$b -> $p ($(du -h "$p" 2>/dev/null | cut -f1))"; else echo "$b -> MISSING"; fi; done' 2>&1)
while IFS= read -r l; do info "$l"; done <<<"$FOOT"
if grep -q MISSING <<<"$FOOT"; then
	fail "some Slurm client binaries are missing on the login node"
	FAILED_CRITICAL=1
else
	pass "sbatch/squeue/scancel/sinfo all present on the login node"
fi

hr
if [[ "$FAILED_CRITICAL" -eq 0 ]]; then
	printf '\033[32mAll load-bearing checks passed.\033[0m This cluster can run transport = "proxyjump", the default.\n'
	printf 'Next: scripts/deploy-cluster.sh, then the [hosts.*] block docs/clusters.md describes.\n'
	exit 0
else
	printf '\033[31mOne or more load-bearing checks failed.\033[0m See docs/clusters.md — a refused compute-node hop means transport = "reverse".\n'
	exit 1
fi
