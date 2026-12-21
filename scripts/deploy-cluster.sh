#!/usr/bin/env bash
# Deploy the cluster-side pieces of agent-remote.
#
#   ./scripts/deploy-cluster.sh <ssh-alias> [options]
#
# Copies runner.py, the Codex adapter, the history readers and the agent
# extensions, and makes sure a Pi the compute nodes can actually execute is in
# place.
#
# Options:
#   --runner-only        update and validate runner.py only; leave agents,
#                        extensions and relay credentials unchanged
#   --partition <name>   partition for the compute-node verification job
#   --cpus <n>, --mem <size>, --account <name>
#                        resources for that job, where the site requires them,
#                        and for the config block printed at the end
#   --job-name <name>    the host's job_name (default: remote); the verification
#                        job is <name>-deploy-check, so no hub ever adopts it
#   --agent-path <path>  use this Pi (or another Pi-family build) on the cluster
#                        instead of autodetecting
#   --codex <path>       use this codex binary on the cluster instead of autodetecting
#   --no-codex           neither look for Codex nor verify it
#   --with-mcodex        install development-gated native daemon helpers too;
#                        does not change mcodex launchers or enable phone access
#   --mcodex-python <path>
#                        Python >=3.9 for those helpers (default: python3)
#   --install-agent      install Pi into ~/.agent-remote/pi on the cluster, with a
#                        private Node there when the cluster's is too old
#   --pi-version <v>     the Pi release --install-agent installs (default: 0.85.1)
#   --from <dir>         install from this local checkout's packages/coding-agent
#                        instead of the npm registry
#   --binary <path>      install this prebuilt single-file build as ~/.agent-remote/bin/pi
#   --reverse            set up the cluster-side key for transport = "reverse"
#                        (compute nodes that accept no inbound connection)
#   --no-extension       skip the extensions (model catalogue, LLM proxy, agent sessions)
#   --agent-config-dir <name>
#                        install extensions into ~/<name>/agent/extensions instead
#                        of ~/.pi; repeat for each build that reads its own
#   --dry-run            print what would happen
#
# Nothing here is destructive to the user's own agent setup: each extension is
# inert unless the hub sets its environment variable, and an existing Pi is
# detected and reused rather than overwritten.

set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

# The same pins as scripts/install.sh and scripts/install-pi.py: an agent that
# differs between the hub and the cluster is a bug report nobody can reproduce.
PI_PACKAGE="@earendil-works/pi-coding-agent"
PI_VERSION="${AGENT_REMOTE_PI_VERSION:-0.85.1}"
NODE_VERSION="24.20.0"
NODE_MIN="22.19.0"

HOST=""
AGENT_PATH=""
CODEX=""
WITH_CODEX=1
WITH_MCODEX=0
MCODEX_PYTHON=python3
PARTITION=""
CPUS=""
MEM=""
ACCOUNT=""
JOB_NAME="remote"
FROM_DIR=""
INSTALL_AGENT=0
BINARY=""
WITH_EXTENSION=1
AGENT_DIRS=()
REVERSE=0
RELAY_KEY='$HOME/.ssh/id_mobile_agent_relay'
DRY_RUN=0
RUNNER_ONLY=0

while [[ $# -gt 0 ]]; do
	case "$1" in
		# --atom-cli is this flag's name from before Pi was the default agent.
		--agent-path|--atom-cli) AGENT_PATH="$2"; shift 2 ;;
		--codex)         CODEX="$2"; shift 2 ;;
		--partition)     PARTITION="$2"; shift 2 ;;
		--cpus)          CPUS="$2"; shift 2 ;;
		--mem)           MEM="$2"; shift 2 ;;
		--account)       ACCOUNT="$2"; shift 2 ;;
		--job-name)      JOB_NAME="$2"; shift 2 ;;
		--no-codex)      WITH_CODEX=0; shift ;;
		--with-mcodex)   WITH_MCODEX=1; shift ;;
		--mcodex-python) MCODEX_PYTHON="$2"; shift 2 ;;
		--install-agent) INSTALL_AGENT=1; shift ;;
		--pi-version)    PI_VERSION="$2"; shift 2 ;;
		--from)          FROM_DIR="$2"; INSTALL_AGENT=1; shift 2 ;;
		--binary)        BINARY="$2"; INSTALL_AGENT=1; shift 2 ;;
		--reverse)       REVERSE=1; shift ;;
		--no-extension)  WITH_EXTENSION=0; shift ;;
		# Pi ships the models the old catalogue fragment used to add. Still
		# accepted, so an existing invocation does not stop parsing here.
		--no-models)     shift ;;
		--agent-config-dir) AGENT_DIRS+=("$2"); shift 2 ;;
		--dry-run)       DRY_RUN=1; shift ;;
		--runner-only)   RUNNER_ONLY=1; shift ;;
		-h|--help)       awk 'NR == 1 { next } /^#/ { sub(/^# ?/, ""); print; next } { exit }' "$0"; exit 0 ;;
		*)
			if [[ -z "$HOST" ]]; then HOST="$1"; shift
			else echo "unexpected argument: $1" >&2; exit 2; fi ;;
	esac
done
[[ ${#AGENT_DIRS[@]} -eq 0 ]] && AGENT_DIRS=(.pi)

if [[ -z "$HOST" ]]; then
	echo "usage: $0 <ssh-alias> [--partition NAME] [--cpus N] [--mem SIZE] [--job-name NAME] [--install-agent] [--agent-path PATH] [--codex PATH | --no-codex]" >&2
	exit 2
fi

# These go into remote command lines and into the printed config, so they are
# held to the shapes Slurm and the config accept rather than quoted after the fact.
refuse() { echo "$1" >&2; exit 2; }
[[ -z "$CPUS" || "$CPUS" =~ ^[1-9][0-9]*$ ]] || refuse "--cpus takes a whole number (got \"$CPUS\")"
[[ -z "$MEM" || "$MEM" =~ ^[1-9][0-9]*[KMGT]?$ ]] || refuse "--mem takes a Slurm size such as 1G or 2048M (got \"$MEM\")"
[[ -z "$ACCOUNT" || "$ACCOUNT" =~ ^[A-Za-z0-9._-]+$ ]] || refuse "--account takes letters, digits, dot, dash and underscore (got \"$ACCOUNT\")"
[[ "$JOB_NAME" =~ ^[A-Za-z0-9._-]+$ ]] || refuse "--job-name takes letters, digits, dot, dash and underscore (got \"$JOB_NAME\")"
[[ "$MCODEX_PYTHON" =~ ^[A-Za-z0-9_./+-]+$ ]] || refuse "--mcodex-python takes a simple executable path"
for DIR in "${AGENT_DIRS[@]}"; do
	[[ "$DIR" =~ ^\.[A-Za-z0-9_-][A-Za-z0-9._-]*$ ]] || refuse "--agent-config-dir takes a dot-directory name in \$HOME, such as .pi (got \"$DIR\")"
done

SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=15)
say()  { printf '  %s\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
bad()  { printf '  \033[31m✗\033[0m %s\n' "$*"; }
step() { printf '\n\033[1m%s\033[0m\n' "$*"; }

run_remote() {
	if [[ "$DRY_RUN" -eq 1 ]]; then printf '  [dry-run] ssh %s %q\n' "$HOST" "$1"; return 0; fi
	ssh "${SSH_OPTS[@]}" "$HOST" "$1"
}

copy() {
	local src="$1" dest="$2"
	if [[ "$DRY_RUN" -eq 1 ]]; then printf '  [dry-run] scp %s %s:%s\n' "$src" "$HOST" "$dest"; return 0; fi
	scp "${SSH_OPTS[@]}" -q "$src" "$HOST:$dest"
}

# runner.py expands ~ in an agent's argv but not $HOME, so config gets the ~ form.
toml_path() { sed 's|^\$HOME/|~/|' <<<"$1"; }

# Options for the hop to a compute node, which is addressed as <user>@<node> and
# so matches no Host block: neither the alias's key nor its host-key settings
# apply. The keys come from `ssh -G`, as the hub takes them (identityArgsFor in
# packages/hub/src/ssh.ts), and node host keys are trusted on first use in the
# hub's own file — reached through the login node, which is strictly verified —
# never in the user's ~/.ssh/known_hosts.
node_ssh_opts() {
	local state="${AGENT_REMOTE_STATE_DIR:-$HOME/.agent-remote}" file
	[[ -d "$state" ]] || { mkdir -p "$state" && chmod 700 "$state"; }
	NODE_SSH_OPTS=(-o StrictHostKeyChecking=accept-new -o "UserKnownHostsFile=$state/known_hosts_nodes")
	while read -r file; do
		file="${file/#\~/$HOME}"
		# `ssh -G` lists the built-in defaults too; pass only keys that exist.
		[[ -f "$file" ]] && NODE_SSH_OPTS+=(-i "$file")
	done < <(ssh -G "$HOST" 2>/dev/null | awk '$1 == "identityfile" { print $2 }')
}
NODE_SSH_OPTS=()

# Installs Pi on the login node, as the cluster user: `bash -s -- SPEC NODE_VERSION
# NODE_MIN`. A private Node rather than a module or a distro package, because Pi
# needs a newer one than most HPC images carry, and one under ~/.agent-remote
# cannot break anything else on the account. The launcher names that Node, so the
# agent works from a batch job whose PATH has none.
read -r -d '' INSTALL_PI <<'SCRIPT'
set -eu
SPEC="$1"; NODE_VERSION="$2"; NODE_MIN="$3"
PREFIX="$HOME/.agent-remote"
version_ge() { [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" = "$2" ]; }
NODE=""
for c in "$PREFIX/node/bin/node" "$(command -v node 2>/dev/null || true)"; do
	[ -n "$c" ] && [ -x "$c" ] || continue
	if version_ge "$("$c" -v 2>/dev/null | sed 's/^v//')" "$NODE_MIN"; then NODE="$c"; break; fi
done
if [ -z "$NODE" ]; then
	case "$(uname -m)" in
		x86_64|amd64) ARCH=x64 ;;
		aarch64|arm64) ARCH=arm64 ;;
		*) echo "no Node >= $NODE_MIN here, and no prebuilt one for $(uname -m)" >&2; exit 1 ;;
	esac
	echo "fetching Node v$NODE_VERSION"
	rm -rf "$PREFIX/node.partial"
	mkdir -p "$PREFIX/node.partial"
	# .tar.gz, not .tar.xz: plenty of cluster images have no xz.
	curl -fsSL "https://nodejs.org/dist/v$NODE_VERSION/node-v$NODE_VERSION-linux-$ARCH.tar.gz" \
		| tar -xz -C "$PREFIX/node.partial" --strip-components=1
	# A Node built for a newer glibc unpacks fine and fails only when run.
	"$PREFIX/node.partial/bin/node" -v >/dev/null \
		|| { echo "Node v$NODE_VERSION does not run on this image (glibc too old?)" >&2; exit 1; }
	rm -rf "$PREFIX/node"
	mv "$PREFIX/node.partial" "$PREFIX/node"
	NODE="$PREFIX/node/bin/node"
fi
NODE_BIN="$(cd "$(dirname "$NODE")" && pwd)"
PATH="$NODE_BIN:$PATH"
export PATH
cd "$HOME"
mkdir -p "$PREFIX/pi" "$PREFIX/bin"
npm install -g --prefix "$PREFIX/pi" "$SPEC" --no-audit --no-fund
TARGET="$(readlink -f "$PREFIX/pi/bin/pi")"
cat > "$PREFIX/bin/pi" <<LAUNCHER
#!/bin/sh
# Written by scripts/deploy-cluster.sh. pi, with the Node it needs, whatever PATH is.
PATH="$NODE_BIN:\$PATH"
export PATH
exec "$NODE_BIN/node" "$TARGET" "\$@"
LAUNCHER
chmod 755 "$PREFIX/bin/pi"
echo "$PREFIX/bin/pi with Node $("$NODE_BIN/node" -v)"
SCRIPT

step "agent-remote → $HOST"

# ── 0. reachability and remote identity ───────────────────────────────────────
# Keep ssh's diagnostics on stderr.  Some older clusters print locale warnings
# before the command runs; folding stderr into stdout made those warnings part of
# REMOTE_USER and produced an invalid compute-node login such as
# "warning:...alice@node04".
if ! REMOTE_USER=$(ssh "${SSH_OPTS[@]}" "$HOST" 'id -un' | tail -n 1 | tr -d '[:space:]') || [[ -z "$REMOTE_USER" ]]; then
	bad "cannot ssh to '$HOST' — is it in ~/.ssh/config and does key auth work?"
	exit 1
fi
ok "ssh $HOST works (remote user: $REMOTE_USER)"
if [[ "$REMOTE_USER" != "$(whoami)" ]]; then
	say "note: local user is $(whoami); compute-node hops will use ${REMOTE_USER}@<node>"
fi

# ── 1. runner.py ──────────────────────────────────────────────────────────────
step "1. runner.py"
run_remote 'mkdir -p $HOME/.agent-remote/bin $HOME/.agent-remote/logs' >/dev/null
# Validate a temporary upload before atomically replacing the installed runner.
# Existing allocations keep their loaded code; new jobs see a complete file.
if [[ "$RUNNER_ONLY" -eq 1 ]]; then
	TEMP_RUNNER=".agent-remote/bin/runner.py.deploy-$$"
	if ! copy "$REPO_ROOT/cluster/runner.py" "$TEMP_RUNNER" ||
		! run_remote "python3 -c \"import ast;ast.parse(open('$TEMP_RUNNER','rb').read())\" && chmod 755 '$TEMP_RUNNER' && mv -f '$TEMP_RUNNER' .agent-remote/bin/runner.py"; then
		run_remote "rm -f '$TEMP_RUNNER'" >/dev/null
		bad "runner-only deployment failed; installed runner was not replaced"
		exit 1
	fi
	ok "runner-only deployment complete; running allocations are unchanged"
	exit 0
fi

if copy "$REPO_ROOT/cluster/runner.py" '.agent-remote/bin/runner.py'; then
	run_remote 'chmod +x $HOME/.agent-remote/bin/runner.py' >/dev/null
	ok "installed ~/.agent-remote/bin/runner.py"
else
	bad "could not copy runner.py"
	exit 1
fi

# The codex pieces and the history readers. Which agent runs is the hub's
# decision, per session, so these are always installed — exactly like runner.py.
CLUSTER_TOOLS=(model-catalog.py codex-rpc-shim.py codex-threads.py pi-threads.py)
for TOOL in "${CLUSTER_TOOLS[@]}"; do
	if copy "$REPO_ROOT/cluster/$TOOL" ".agent-remote/bin/$TOOL"; then
		run_remote "chmod +x \$HOME/.agent-remote/bin/$TOOL" >/dev/null
		ok "installed ~/.agent-remote/bin/$TOOL"
	else
		bad "could not copy $TOOL"
		exit 1
	fi
done
say "the shim drives codex sessions; the history readers list Codex and Pi conversations"

if [[ "$DRY_RUN" -eq 0 ]]; then
	PYV=$(run_remote 'python3 -c "import sys;print(\"%d.%d\" % sys.version_info[:2])" 2>&1')
	if [[ "$PYV" =~ ^3\.[0-9]+$ ]]; then
		ok "python3 $PYV on the login node"
		# runner.py is written for 3.6+; verify rather than assume.
		#
		# Read BYTES, not text. Python 3.6's open() decodes with the locale's
		# preferred encoding, and an ssh session that forwards no LANG gets
		# ASCII — which fails on the first non-ASCII character in the source and
		# reports it as "does NOT parse". ast.parse takes bytes and honours the
		# file's own coding declaration.
		if run_remote 'python3 -c "import ast;ast.parse(open(\"$HOME/.agent-remote/bin/runner.py\",\"rb\").read())"' >/dev/null 2>&1; then
			ok "runner.py parses under the cluster's python3"
		else
			bad "runner.py does NOT parse under python3 $PYV on $HOST"
			exit 1
		fi
		for TOOL in "${CLUSTER_TOOLS[@]}"; do
			if run_remote "python3 -c \"import ast;ast.parse(open('\$HOME/.agent-remote/bin/$TOOL','rb').read())\"" >/dev/null 2>&1; then
				ok "$TOOL parses under the cluster's python3"
			else
				bad "$TOOL does NOT parse under python3 $PYV on $HOST"
				exit 1
			fi
		done
	else
		bad "no usable python3 on $HOST: $PYV"
		exit 1
	fi
fi

# Native helpers use a separately selected interpreter; legacy Python 3.6
# hosts must continue to install without opting in to this backend.
if [[ "$WITH_MCODEX" -eq 1 ]]; then
	step "1a. mcodex development helpers"
	NATIVE_TOOLS=(codex-app-server-shim.py codex_app_server.py codex-history-catalog.py mcodex-ensure.py mcodex-bridge.py mcodex-handoff.py mcodex-node-maintenance.py mcodex-handoff-store.py mcodex-client-guard.py)
	if [[ "$DRY_RUN" -eq 0 ]]; then
		run_remote "$MCODEX_PYTHON -c 'import sys; assert sys.version_info >= (3,9), \"mcodex requires Python >=3.9\"'" || exit 1
		# Private native caches must not sit below a group-writable app directory.
		run_remote "$MCODEX_PYTHON -c 'import os,stat; path=os.path.expanduser(\"~/.agent-remote\"); os.makedirs(path,mode=0o700,exist_ok=True); info=os.lstat(path); assert stat.S_ISDIR(info.st_mode) and info.st_uid==os.getuid(),\"native app state must be an owned nonsymlink directory\"; os.chmod(path,0o700); cache=os.path.join(path,\"codex-history-cache\"); os.makedirs(cache,mode=0o700,exist_ok=True); info=os.lstat(cache); assert stat.S_ISDIR(info.st_mode) and info.st_uid==os.getuid(),\"native cache must be an owned nonsymlink directory\"; os.chmod(cache,0o700)'" || exit 1
	fi
	for TOOL in "${NATIVE_TOOLS[@]}"; do
		copy "$REPO_ROOT/cluster/$TOOL" ".agent-remote/bin/$TOOL" || exit 1
		run_remote "chmod 700 \$HOME/.agent-remote/bin/$TOOL" >/dev/null || exit 1
		if [[ "$DRY_RUN" -eq 0 ]]; then
			run_remote "$MCODEX_PYTHON -c \"import ast;ast.parse(open('\$HOME/.agent-remote/bin/$TOOL','rb').read())\"" || exit 1
		fi
	done
	say "Native helpers installed only. See docs/mcodex-runtime.md for compatibility gates, matched hub deployment and idle cutover."
fi

# ── 1b. codex ────────────────────────────────────────────────────────────────
step "1b. codex"
CODEX_FOUND=0
if [[ "$WITH_CODEX" -eq 0 ]]; then
	say "skipped (--no-codex)"
else
	if [[ -n "$CODEX" ]]; then
		say "using the path you gave: $CODEX"
	elif [[ "$DRY_RUN" -eq 0 ]]; then
		CODEX=$(run_remote 'for c in "$HOME/.local/bin/codex" "$HOME/bin/codex" "$(command -v codex 2>/dev/null)"; do
			if [ -n "$c" ] && [ -x "$c" ]; then echo "$c"; break; fi
		done' 2>/dev/null | tr -d '[:space:]')
	fi
	if [[ -n "$CODEX" ]]; then
		CODEX_FOUND=1
		if [[ "$DRY_RUN" -eq 0 ]]; then
			CODEX_VER=$(run_remote "timeout 60 $CODEX --version 2>&1 | head -1" 2>/dev/null | tr -d '\r')
			if [[ -n "$CODEX_VER" ]]; then ok "found codex at $CODEX ($CODEX_VER)"
			else ok "found codex at $CODEX"; fi
		else
			say "will verify codex at $CODEX"
		fi
	else
		say "codex was not found; history browsing still works, but direct Codex sessions will not"
	fi
fi

# ── 2. Pi ─────────────────────────────────────────────────────────────────────
step "2. Pi"

if [[ -n "$AGENT_PATH" ]]; then
	say "using the path you gave: $AGENT_PATH"
elif [[ "$DRY_RUN" -eq 0 && "$INSTALL_AGENT" -eq 0 ]]; then
	# Reuse an existing install rather than clobbering it. ~/.agent-remote/bin/pi
	# first: that is where --install-agent puts one, behind a launcher that names
	# its own Node.
	AGENT_PATH=$(run_remote 'for c in "$HOME/.agent-remote/bin/pi" "$HOME/.local/bin/pi" "$HOME/bin/pi" "$(command -v pi 2>/dev/null)"; do
		if [ -n "$c" ] && [ -x "$c" ]; then echo "$c"; break; fi
	done' 2>/dev/null | tr -d '[:space:]')
	if [[ -n "$AGENT_PATH" ]]; then
		# Deliberately not fatal if this fails. On a cluster that clamps
		# login-node memory, `pi --version` is itself OOM-killed (exit 137) —
		# which is not a broken install, it is the very reason this project runs
		# the agent inside an allocation. The compute-node check below is the one
		# that matters.
		VER=$(run_remote "timeout 60 '$AGENT_PATH' --version 2>&1 | head -1" 2>/dev/null | tr -d '[:space:]')
		if [[ "$VER" =~ [0-9]+\.[0-9]+ ]]; then
			ok "found an existing Pi at $AGENT_PATH (version $VER)"
		else
			ok "found an existing Pi at $AGENT_PATH"
			say "could not read its version from the login node — expected where login-node memory is capped"
		fi
	fi
fi

if [[ "$INSTALL_AGENT" -eq 1 && -z "$AGENT_PATH" ]]; then
	if [[ -n "$BINARY" ]]; then
		# A single-file build runs only where glibc is at least as new as the one
		# it was built against, which older HPC images often are not. Prefer the
		# npm install there.
		[[ -f "$BINARY" ]] || { bad "no such binary: $BINARY"; exit 1; }
		say "copying $(du -h "$BINARY" | cut -f1) binary…"
		run_remote 'mkdir -p $HOME/.agent-remote/bin' >/dev/null
		copy "$BINARY" '.agent-remote/bin/pi' || { bad "copy failed"; exit 1; }
		run_remote 'chmod +x $HOME/.agent-remote/bin/pi' >/dev/null
		AGENT_PATH='$HOME/.agent-remote/bin/pi'
		ok "installed the prebuilt binary to ~/.agent-remote/bin/pi"
	else
		SPEC="$PI_PACKAGE@$PI_VERSION"
		if [[ -n "$FROM_DIR" ]]; then
			[[ -d "$FROM_DIR/packages/coding-agent" ]] || { bad "no packages/coding-agent under $FROM_DIR"; exit 1; }
			say "packing $FROM_DIR/packages/coding-agent …"
			if [[ "$DRY_RUN" -eq 0 ]]; then
				# npm pack in a temp dir: this must not write into the source repo.
				PACK_DIR=$(mktemp -d)
				trap 'rm -rf "$PACK_DIR"' EXIT
				( cd "$FROM_DIR/packages/coding-agent" && npm pack --pack-destination "$PACK_DIR" >/dev/null 2>&1 ) \
					|| { bad "npm pack failed — build $FROM_DIR first"; exit 1; }
				TARBALL=$(ls "$PACK_DIR"/*.tgz 2>/dev/null | head -1)
				[[ -n "$TARBALL" ]] || { bad "npm pack produced no tarball"; exit 1; }
				say "uploading $(basename "$TARBALL") ($(du -h "$TARBALL" | cut -f1))…"
				copy "$TARBALL" ".agent-remote/$(basename "$TARBALL")" || { bad "upload failed"; exit 1; }
				# Relative to $HOME, where the installer runs npm. The leading ./
				# keeps npm from reading "a/b" as a GitHub repository.
				SPEC="./.agent-remote/$(basename "$TARBALL")"
			fi
		fi
		say "installing $SPEC into ~/.agent-remote/pi on $HOST (needs Node >= $NODE_MIN; fetches one if not)…"
		if [[ "$DRY_RUN" -eq 1 ]]; then
			printf '  [dry-run] ssh %s bash -s -- %s %s %s\n' "$HOST" "$SPEC" "$NODE_VERSION" "$NODE_MIN"
		elif OUT=$(ssh "${SSH_OPTS[@]}" "$HOST" "bash -s -- $(printf '%q ' "$SPEC" "$NODE_VERSION" "$NODE_MIN")" <<<"$INSTALL_PI" 2>&1); then
			AGENT_PATH='$HOME/.agent-remote/bin/pi'
			ok "installed $(tail -n 1 <<<"$OUT")"
		else
			bad "installing Pi on $HOST failed"
			say "$(tail -n 5 <<<"$OUT")"
			say "a login node that caps memory kills npm (exit 137) — install inside an allocation, or install Pi yourself and pass --agent-path"
			exit 1
		fi
	fi
fi

if [[ -z "$AGENT_PATH" && "$DRY_RUN" -eq 0 ]]; then
	bad "no Pi found on $HOST"
	say "rerun with --install-agent, or install one yourself and pass --agent-path <path>"
	say "continuing: runner.py, the Codex pieces and the extensions do not need it"
fi

# The load-bearing check: it must run on a COMPUTE node, not just the login node.
# glibc and CPU baseline can differ between them.
if [[ "$DRY_RUN" -eq 0 && ( -n "$AGENT_PATH" || "$CODEX_FOUND" -eq 1 ) ]]; then
	step "3. verifying the agents on a compute node"
	# Sized like the host (--cpus/--mem/--account), so a partition that insists on
	# them accepts the check. Named after the host's job_name but never equal to
	# it: the hub adopts an allocation by exact name, and a two-minute check it
	# adopted would end under a live session.
	SBATCH_ARGS="-J $JOB_NAME-deploy-check -N 1 -n 1"
	[[ -n "$PARTITION" ]] && SBATCH_ARGS+=" -p $(printf '%q' "$PARTITION")"
	[[ -n "$ACCOUNT" ]] && SBATCH_ARGS+=" -A $ACCOUNT"
	[[ -n "$CPUS" ]] && SBATCH_ARGS+=" -c $CPUS"
	[[ -n "$MEM" ]] && SBATCH_ARGS+=" --mem=$MEM"
	say "submitting a 2-minute probe allocation${PARTITION:+ to $PARTITION}…"
	# stdout only: --parsable prints the job id there, while a site banner and
	# sbatch's own notices arrive on stderr. Merging them loses the id for a job
	# that was in fact submitted, which then runs untracked to its walltime.
	SUBMIT_ERR="$(mktemp)"
	SUBMIT=$(run_remote "sbatch --parsable $SBATCH_ARGS -t 00:02:00 --wrap 'sleep 110'" 2>"$SUBMIT_ERR")
	JOB=$(tr -d '\r' <<<"$SUBMIT" | sed -n 's/^\([0-9][0-9]*\).*/\1/p' | head -n1)
	if [[ ! "$JOB" =~ ^[0-9]+$ ]]; then
		say "sbatch stdout: $(tr -d '\n' <<<"$SUBMIT")"
		[[ -s "$SUBMIT_ERR" ]] && say "sbatch stderr: $(tr '\n' ' ' <"$SUBMIT_ERR")"
		[[ -z "$PARTITION" ]] && say "this cluster has no default partition — rerun with --partition <name>"
	fi
	rm -f "$SUBMIT_ERR"
	if [[ "$JOB" =~ ^[0-9]+$ ]]; then
		NODE=""
		for _ in $(seq 1 40); do
			LINE=$(run_remote "squeue -j $JOB -h -o '%T %N'" 2>/dev/null | tr -s ' ')
			[[ "$(awk '{print $1}' <<<"$LINE")" == "RUNNING" ]] && NODE=$(awk '{print $2}' <<<"$LINE") && break
			sleep 3
		done
		if [[ -n "$NODE" ]]; then
			# Two ways onto the node, because not every cluster allows the first:
			#  - ssh -J, as <user>@<node>. The node is not in ~/.ssh/config, so
			#    without the username OpenSSH uses the LOCAL one and the node
			#    rejects it with a message that reads exactly like pam_slurm_adopt.
			#  - srun --overlap into our own allocation, for sites where the
			#    node's sshd refuses the login node's own keys. Slower, always works.
			[[ "$REVERSE" -eq 1 ]] || node_ssh_opts
			node_run() {
				if [[ "$REVERSE" -eq 1 ]]; then
					run_remote "timeout 120 srun --jobid=$JOB --overlap -N1 -n1 bash -c $(printf '%q' "$1") 2>&1"
				else
					# Prefer the direct jump, then fall back to Slurm inside the
					# allocation.  Fresh/rotating compute-node host keys and sites
					# with pam_slurm_adopt can reject the jump even though srun works.
					local jump_out
					if jump_out=$(ssh "${SSH_OPTS[@]}" "${NODE_SSH_OPTS[@]}" -J "$HOST" "${REMOTE_USER}@${NODE}" "$1" 2>&1); then
						printf '%s\n' "$jump_out"
					else
						run_remote "timeout 120 srun --jobid=$JOB --overlap -N1 -n1 bash -c $(printf '%q' "$1") 2>&1"
					fi
				fi
			}
			if [[ -n "$AGENT_PATH" ]]; then
				OUT=$(node_run "timeout 90 $AGENT_PATH --version 2>&1 | head -2")
				if [[ "$OUT" =~ [0-9]+\.[0-9]+ ]]; then
					ok "Pi runs on compute node $NODE: $(tr -d '\n' <<<"$OUT")"
				else
					bad "Pi does NOT run on compute node $NODE"
					say "$OUT"
					say "a GLIBC error means its Node is too new for this image — pass --agent-path to a Pi that runs there"
				fi
			fi
			PY=$(node_run 'python3 --version 2>&1')
			ok "compute node python3: $PY"
			if [[ "$CODEX_FOUND" -eq 1 ]]; then
				CODEX_OUT=$(node_run "timeout 90 $CODEX --version 2>&1 | head -2")
				if [[ "$CODEX_OUT" =~ [0-9]+\.[0-9]+ ]]; then
					ok "codex runs on compute node $NODE: $(tr -d '\n' <<<"$CODEX_OUT")"
				else
					bad "codex does NOT run on compute node $NODE"
					say "$CODEX_OUT"
				fi
			fi
		else
			say "probe job never started (queue busy) — skipping the compute-node check"
		fi
		run_remote "scancel $JOB" >/dev/null 2>&1
	else
		say "skipping the compute-node check (this is the check that actually matters — rerun with --partition)"
	fi
fi

# ── 3b. reverse-transport relay key ───────────────────────────────────────────
# Only for clusters whose compute nodes take no inbound connection. There the
# job dials the login node itself, which needs a key the CLUSTER holds — the
# hub's own keys are not involved in a hop that never leaves the cluster.
if [[ "$REVERSE" -eq 1 && "$DRY_RUN" -eq 0 ]]; then
	step "3b. relay key for transport = \"reverse\""
	RELAY_HOST=$(run_remote 'hostname -f' 2>/dev/null | tr -d '[:space:]')
	if [[ -z "$RELAY_HOST" ]]; then
		bad "could not read 'hostname -f' on $HOST — set relay_host in the config yourself"
	else
		ok "compute nodes will dial back to $RELAY_HOST"
	fi

	# restrict,port-forwarding disables pty/agent/X11 forwarding but DOES NOT
	# prohibit command execution. This is not a forwarding-only credential;
	# see skills/cluster-tunnels/references/tunnels.md before relying on it as one.
	#
	# Single-quoted so $HOME and $KEY are the CLUSTER's, not ours.
	SETUP=$(run_remote '
		set -e
		KEY="'"$RELAY_KEY"'"
		mkdir -p $HOME/.ssh && chmod 700 $HOME/.ssh
		if [ -f "$KEY" ]; then
			echo reused
		else
			ssh-keygen -t ed25519 -N "" -C agent-remote-relay -f "$KEY" >/dev/null
			echo generated
		fi
		touch $HOME/.ssh/authorized_keys && chmod 600 $HOME/.ssh/authorized_keys
		BLOB=$(cut -d" " -f2 "$KEY".pub)
		if grep -qF "$BLOB" $HOME/.ssh/authorized_keys; then
			echo already-authorized
		else
			printf "restrict,port-forwarding %s\n" "$(cat "$KEY".pub)" >> $HOME/.ssh/authorized_keys
			echo authorized
		fi
	' 2>&1)
	case "$SETUP" in
		*generated*) ok "generated $RELAY_KEY on $HOST" ;;
		*reused*)    ok "reusing the existing $RELAY_KEY on $HOST" ;;
		*)           bad "could not prepare the relay key: $SETUP" ;;
	esac
	case "$SETUP" in
		*already-authorized*) ok "already in ~/.ssh/authorized_keys" ;;
		*authorized*)         ok "added to ~/.ssh/authorized_keys (restrict,port-forwarding)" ;;
	esac

	# Prove the key can actually open a reverse forward. A key that authenticates
	# but is refused the forward fails later, inside a job, where it reads as
	# "the runner never published an endpoint".
	if [[ -n "$RELAY_HOST" ]]; then
		PROBE=$(run_remote '
			LOG=$(mktemp)
			timeout 12 ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes -o StrictHostKeyChecking=accept-new \
				-o UserKnownHostsFile=$HOME/.agent-remote/known_hosts_relay \
				-i "'"$RELAY_KEY"'" -R 0:127.0.0.1:22 "'"$RELAY_HOST"'" > "$LOG" 2>&1 &
			sleep 6
			cat "$LOG"; rm -f "$LOG"
		' 2>&1)
		if [[ "$PROBE" == *"Allocated port"* ]]; then
			ok "the relay key opens a reverse forward on $RELAY_HOST"
		else
			bad "the relay key could NOT open a reverse forward on $RELAY_HOST"
			say "$(tr -d '\r' <<<"$PROBE" | head -3)"
		fi
	fi
fi

# ── 4. extensions ─────────────────────────────────────────────────────────────
# All three live in the agent's GLOBAL extensions directory and are loaded by
# every run on this account, so each is written to register nothing at all
# unless the hub sets its environment variable. That guard is the only thing
# keeping ordinary interactive use on the cluster unaffected — check it survives
# any edit to any of them.
#
# The directory belongs to the build, not to Pi as such: a Pi-family build
# resolves its state directory from its own package config, so a renamed one
# reads ~/.<its name>/agent rather than ~/.pi/agent. Installing into the wrong
# one fails silently — the LLM proxy is never loaded, and the agent takes turns
# on whatever credentials it already had without noticing the hub was offering
# it a key. Name every directory a build on this account reads with
# --agent-config-dir; a spare copy costs nothing, because each is inert without
# its guard.
if [[ "$WITH_EXTENSION" -eq 1 ]]; then
	step "4. extensions"

	# source file | installed name | the env var that switches it on
	EXTENSIONS=(
		"model-catalog-extension.js|agent-remote-models.js|AGENT_REMOTE_HOST"
		"llm-proxy-extension.js|agent-remote-llm-proxy.js|AGENT_REMOTE_LLM_PROXY"
		"agent-sessions-extension.js|agent-remote-sessions.js|AGENT_REMOTE_CONTROL_URL"
	)
	for DIR in "${AGENT_DIRS[@]}"; do
		run_remote "mkdir -p \$HOME/$DIR/agent/extensions" >/dev/null
		for spec in "${EXTENSIONS[@]}"; do
			IFS='|' read -r SRC DEST GUARD <<<"$spec"
			if copy "$REPO_ROOT/cluster/$SRC" "$DIR/agent/extensions/$DEST"; then
				ok "installed ~/$DIR/agent/extensions/$DEST"
			else
				bad "could not copy $SRC into ~/$DIR"
			fi
		done
	done
	say "each is inert unless its env var is set, so interactive use is unaffected"
fi

# ── done ──────────────────────────────────────────────────────────────────────
step "Done"
# The agent is named after the one build the extensions went to. Declared as
# `pi`, a renamed build is labelled Pi in the app and its saved history is
# looked for in ~/.pi, where it is not.
AGENT_NAME="pi"
if [[ ${#AGENT_DIRS[@]} -eq 1 && "${AGENT_DIRS[0]}" != ".pi" ]]; then
	AGENT_NAME="${AGENT_DIRS[0]#.}"
	AGENT_TOML_PATH="$(toml_path "${AGENT_PATH:-<path to $AGENT_NAME>}")"
else
	AGENT_TOML_PATH="$(toml_path "${AGENT_PATH:-\$HOME/.agent-remote/bin/pi}")"
fi

BLOCK=(
	"[hosts.$HOST]"
	'runner      = "slurm"          # or "login" where that is permitted'
	"ssh_alias   = \"$HOST\""
	"partition   = \"${PARTITION:-<partition>}\""
)
[[ "$REVERSE" -eq 1 ]] && BLOCK+=('transport   = "reverse"        # compute nodes take no inbound connection')
[[ -n "$ACCOUNT" ]] && BLOCK+=("account     = \"$ACCOUNT\"")
[[ "$JOB_NAME" != "remote" ]] && BLOCK+=("job_name    = \"$JOB_NAME\"")
BLOCK+=(
	"cpus        = ${CPUS:-1}"
	"mem         = \"${MEM:-2G}\""
	'walltime    = "24:00:00"'
	"agent       = \"$AGENT_NAME\""
	'default_cwd = "~/"'
	""
	"[hosts.$HOST.agents.$AGENT_NAME]"
)
if [[ "$AGENT_NAME" == "pi" ]]; then
	BLOCK+=("command = [\"$AGENT_TOML_PATH\", \"--mode\", \"rpc\"]")
else
	BLOCK+=(
		"command               = [\"$AGENT_TOML_PATH\", \"--mode\", \"rpc\"]"
		'model_args            = ["--model", "{model}"]'
		'resume_args           = ["--session", "{resume}"]'
		'system_prompt_args    = ["--append-system-prompt", "{system_prompt}"]'
		'model_catalog_command = "agent-remote-models"'
		'history               = "pi"'
		'history_path          = "~/.agent-remote/bin/pi-threads.py"'
		"history_dirs          = [\"~/${AGENT_DIRS[0]}/agent/sessions\"]"
	)
fi
if [[ "$CODEX_FOUND" -eq 1 ]]; then
	BLOCK+=(
		""
		"[hosts.$HOST.agents.codex]"
		"command = [\"python3\", \"~/.agent-remote/bin/codex-rpc-shim.py\", \"--codex\", \"$(toml_path "$CODEX")\", \"--sandbox\", \"workspace-write\"]"
	)
fi
printf '  Add this to ~/.agent-remote/config.toml:\n\n'
printf '    %s\n' "${BLOCK[@]}" | sed 's/^ *$//'
if [[ ${#AGENT_DIRS[@]} -gt 1 ]]; then
	cat <<EOF

  The extensions went to ${AGENT_DIRS[*]}. Each build that reads its own config
  directory is its own agent: declare it under its own name, with history_dirs
  pointing at its sessions — see docs/agents.md.
EOF
fi
cat <<EOF

  And, for a responsive UI, enable SSH connection reuse in ~/.ssh/config:

    Host $HOST
        ControlMaster auto
        ControlPath ~/.ssh/cm-%r@%h:%p
        ControlPersist 10m
EOF
