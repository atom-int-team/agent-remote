#!/usr/bin/env bash
# Restart the agent-remote hub on the machine where this checkout lives.
#
# The PWA client has no separate process: `npm run build` writes its static
# files, and this hub serves them. Run this after building both workspaces.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
STATE_DIR="${AGENT_REMOTE_STATE_DIR:-$HOME/.agent-remote}"
PID_FILE="$STATE_DIR/hub.pid"
LOG_FILE="${AGENT_REMOTE_HUB_LOG:-$STATE_DIR/hub.log}"
# A hub the installer put under systemd belongs to systemd. Killing its process
# here and starting another would race Restart=always for the port, so the
# restart goes to the service that owns it.
if command -v systemctl >/dev/null 2>&1; then
	if systemctl --user is-active --quiet agent-remote.service 2>/dev/null \
		&& [[ "$(systemctl --user show agent-remote.service -p WorkingDirectory --value 2>/dev/null)" == "$REPO_DIR" ]]; then
		echo "This hub runs as the systemd user service agent-remote.service; restarting it there."
		systemctl --user restart agent-remote.service
		if systemctl --user is-active --quiet agent-remote.service; then
			echo "agent-remote.service is running"
			exit 0
		fi
		echo "restart-hub: agent-remote.service did not come back; see journalctl --user -u agent-remote -n 40" >&2
		exit 1
	fi
	instance="agent-remote@$(id -un).service"
	if systemctl is-active --quiet "$instance" 2>/dev/null; then
		echo "restart-hub: this hub runs as $instance, which an administrator restarts:" >&2
		echo "  sudo systemctl restart $instance" >&2
		exit 1
	fi
fi

NODE_BIN="${AGENT_REMOTE_NODE:-$HOME/.local/node/bin/node}"
# The installer's private Node, when it downloaded one.
[[ -x "$NODE_BIN" ]] || NODE_BIN="$STATE_DIR/node/bin/node"

if [[ ! -x "$NODE_BIN" ]]; then
	NODE_BIN="$(command -v node || true)"
fi
if [[ -z "$NODE_BIN" || ! -x "$NODE_BIN" ]]; then
	echo "restart-hub: node was not found; set AGENT_REMOTE_NODE" >&2
	exit 1
fi
if [[ ! -f "$REPO_DIR/packages/hub/dist/index.js" ]]; then
	echo "restart-hub: packages/hub/dist/index.js is missing; run npm run build first" >&2
	exit 1
fi

mkdir -p -- "$STATE_DIR"

# Optional secrets and process settings. This is deliberately outside the
# checkout, so rsync never overwrites it. Write plain KEY=value lines — the form
# systemd's EnvironmentFile= reads too, so one file serves both ways of
# starting the hub — for example:
#   ANTHROPIC_API_KEY=...
#   AGENT_REMOTE_HUB_ARGS=--unsafe-bind
# Everything it sets is exported to the hub.
if [[ -f "$STATE_DIR/hub.env" ]]; then
	set -a
	# shellcheck disable=SC1090
	source "$STATE_DIR/hub.env"
	set +a
fi

# No --unsafe-bind unless asked for: the hub refuses a non-loopback bind without
# it, and that refusal is a safety interlock worth keeping by default.
HUB_ARGS="${AGENT_REMOTE_HUB_ARGS:-}"

is_our_hub() {
	local pid="$1" comm cwd args
	[[ "$pid" =~ ^[0-9]+$ && -r "/proc/$pid/comm" ]] || return 1
	read -r comm < "/proc/$pid/comm" || return 1
	[[ "$comm" == "node" ]] || return 1
	cwd="$(readlink -f -- "/proc/$pid/cwd" 2>/dev/null || true)"
	[[ "$cwd" == "$REPO_DIR" ]] || return 1
	args="$(tr '\0' ' ' < "/proc/$pid/cmdline" 2>/dev/null || true)"
	[[ "$args" == *"packages/hub/dist/index.js"* ]]
}

pids=()
if [[ -r "$PID_FILE" ]]; then
	read -r saved_pid < "$PID_FILE" || true
	if is_our_hub "${saved_pid:-}"; then
		pids+=("$saved_pid")
	fi
fi

# Adopt the currently deployed process on the first run, before a pid file
# exists. Checking comm, cwd and argv avoids killing an unrelated Node service.
for proc in /proc/[0-9]*; do
	pid="${proc##*/}"
	if is_our_hub "$pid"; then
		seen=false
		for known in "${pids[@]}"; do
			[[ "$known" == "$pid" ]] && seen=true
		done
		$seen || pids+=("$pid")
	fi
done

if ((${#pids[@]})); then
	echo "Stopping agent-remote hub (${pids[*]})..."
	kill -TERM "${pids[@]}"
	for _ in {1..50}; do
		alive=()
		for pid in "${pids[@]}"; do
			kill -0 "$pid" 2>/dev/null && alive+=("$pid")
		done
		((${#alive[@]} == 0)) && break
		sleep 0.2
	done
	if ((${#alive[@]})); then
		echo "Hub did not stop after 10 seconds; killing ${alive[*]}..." >&2
		kill -KILL "${alive[@]}"
	fi
fi

cd -- "$REPO_DIR"
echo "Starting agent-remote hub; log: $LOG_FILE"
# HUB_ARGS is intentionally word-split: it is an operator-controlled argument
# string in ~/.agent-remote/hub.env, not input from a request.
# shellcheck disable=SC2086
nohup setsid "$NODE_BIN" packages/hub/dist/index.js $HUB_ARGS >> "$LOG_FILE" 2>&1 < /dev/null &
new_pid=$!
printf '%s\n' "$new_pid" > "$PID_FILE"

sleep 2
if ! is_our_hub "$new_pid"; then
	echo "restart-hub: the new hub exited; inspect $LOG_FILE" >&2
	tail -n 30 -- "$LOG_FILE" >&2 || true
	exit 1
fi

echo "agent-remote hub is running as PID $new_pid"
