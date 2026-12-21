#!/usr/bin/env bash
# Sync this working tree to the VPS, install exact dependencies, build the PWA
# and hub, then restart the hub. Uncommitted and untracked source files are
# included because rsync reads the working tree rather than Git.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
VPS_HOST="${AGENT_REMOTE_VPS_HOST:-}"
VPS_DIR="${AGENT_REMOTE_VPS_DIR:-}"
AGENT_CONFIG_DIRS="${AGENT_REMOTE_AGENT_CONFIG_DIRS:-}"
DELETE=true
DRY_RUN=false
SKIP_INSTALL=false
NO_RESTART=false

usage() {
	cat <<'EOF'
Usage: scripts/sync-vps.sh [options]

Sync the current working tree to the VPS, then run npm ci, build the client and
hub, and restart the hub. On a multi-user VPS (docs/multi-user.md) the built
tree is published to /opt/agent-remote/app and every agent-remote@ instance is
restarted instead.

Options:
  --host SSH_ALIAS   VPS SSH alias (required, or set AGENT_REMOTE_VPS_HOST)
  --dir PATH         absolute project path on the VPS
                     (default: agent-remote in that account's home directory)
  --delete           remove non-excluded VPS files absent from this checkout
                     (default; makes source-file deletions deploy correctly)
  --no-delete        keep VPS-only files instead of making a source mirror
  --dry-run          show what rsync would change; do not build or restart
  --skip-install     skip npm ci (use only when package-lock.json is unchanged)
  --no-restart       sync and build, but leave the running hub alone
  -h, --help         show this help

Environment equivalents: AGENT_REMOTE_VPS_HOST and AGENT_REMOTE_VPS_DIR.
AGENT_REMOTE_AGENT_CONFIG_DIRS (space-separated) overrides the agent config
directories for extension sync. By default, sync covers .pi and directories
inferred from configured history_dirs, on local and remote hosts. The bundled
Codex shim and its model catalog are synchronized too.

Only the currently checked-out working tree is synced. Commits that exist only
on another branch are not included until that branch is checked out or merged.
EOF
}

while (($#)); do
	case "$1" in
		--host)
			[[ $# -ge 2 ]] || { echo "--host needs a value" >&2; exit 2; }
			VPS_HOST="$2"
			shift 2
			;;
		--dir)
			[[ $# -ge 2 ]] || { echo "--dir needs a value" >&2; exit 2; }
			VPS_DIR="$2"
			shift 2
			;;
		--delete) DELETE=true; shift ;;
		--no-delete) DELETE=false; shift ;;
		--dry-run) DRY_RUN=true; shift ;;
		--skip-install) SKIP_INSTALL=true; shift ;;
		--no-restart) NO_RESTART=true; shift ;;
		-h|--help) usage; exit 0 ;;
		*) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
	esac
done

[[ -n "$VPS_HOST" ]] || {
	echo "sync-vps: name the VPS with --host SSH_ALIAS (or set AGENT_REMOTE_VPS_HOST)" >&2
	exit 2
}
[[ "$VPS_HOST" =~ ^[A-Za-z0-9._-]+$ ]] || {
	echo "invalid SSH alias: $VPS_HOST" >&2
	exit 2
}

for command in ssh rsync; do
	command -v "$command" >/dev/null || { echo "sync-vps: $command is required" >&2; exit 1; }
done

# Default to ~/agent-remote for whichever account the alias logs in as, asked of
# the VPS itself rather than guessed from this machine's username.
if [[ -z "$VPS_DIR" ]]; then
	VPS_DIR="$(ssh "$VPS_HOST" 'printf "%s" "$HOME"')/agent-remote" || {
		echo "sync-vps: could not reach $VPS_HOST to find its home directory" >&2
		exit 1
	}
fi
[[ "$VPS_DIR" == /* && "$VPS_DIR" != "/" ]] || {
	echo "the VPS directory must be an absolute path other than /" >&2
	exit 2
}

remote_quote() {
	# Avoid Bash 3.2's replacement-string quoting differences (macOS).
	local rest="$1"
	printf "'"
	while [[ "$rest" == *"'"* ]]; do
		printf '%s%s' "${rest%%\'*}" "'\"'\"'"
		rest="${rest#*\'}"
	done
	printf "%s'" "$rest"
}
echo "Syncing $REPO_DIR/ -> $VPS_HOST:$VPS_DIR/"
$DELETE && echo "Remote deletion is enabled for non-excluded files."

ssh "$VPS_HOST" "mkdir -p -- $(remote_quote "$VPS_DIR")"

rsync_args=(
	--archive
	--compress
	--human-readable
	--itemize-changes
	--exclude=/.git/
	--exclude=/.agents/
	--exclude=/.codex/
	--exclude=/node_modules/
	--exclude=/.dist-prev/
	--exclude=/.overwritten-notifications/
	--exclude=/packages/client/dist/
	--exclude=/packages/hub/dist/
	--exclude='__pycache__/'
	--exclude='*.pyc'
	--exclude='*.tsbuildinfo'
	--exclude=/.env
	--exclude=/.env.*
	--exclude='*.log'
)
$DELETE && rsync_args+=(--delete-delay)
$DRY_RUN && rsync_args+=(--dry-run)

rsync "${rsync_args[@]}" -- "$REPO_DIR/" "$VPS_HOST:$VPS_DIR/"

if $DRY_RUN; then
	echo "Dry run complete; nothing was built or restarted."
	exit 0
fi

remote_steps="set -euo pipefail; cd -- $(remote_quote "$VPS_DIR"); export PATH=\"\$HOME/.local/node/bin:\$PATH\";"
if ! $SKIP_INSTALL; then
	remote_steps+=" npm ci;"
fi
remote_steps+=" npm run build;"
# Deployment is incomplete unless the agents see the same tool contracts.
# Synchronize before publishing/restarting; failure leaves the running hub alone.
sync_args=""
for dir in $AGENT_CONFIG_DIRS; do sync_args+=" --agent-config-dir $(remote_quote "$dir")"; done
if ! $NO_RESTART; then remote_steps+=" python3 scripts/sync-workflow-extensions.py$sync_args;"; fi
if ! $NO_RESTART; then
	# Two deployments, one command. Where /opt/agent-remote/app exists the hubs
	# are systemd instances running from a shared read-only tree, and restarting
	# "the" hub is meaningless — publish once and restart each of them, through
	# the one sudo command scripts/vps-bootstrap.sh authorised. Otherwise this is
	# the single-user install the README describes, and restart-hub.sh is right.
	remote_steps+=' if [ -d /opt/agent-remote/app ]; then sudo -n /usr/local/sbin/agent-remote-publish; else ./scripts/restart-hub.sh; fi;'
fi

ssh "$VPS_HOST" "bash -lc $(remote_quote "$remote_steps")"

if $NO_RESTART; then
	echo "Sync and build complete; the running hub was not restarted."
else
	echo "Sync, client build, hub build, and restart complete."
fi
