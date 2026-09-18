#!/usr/bin/env bash
# Log the hub's agent into a provider, from your laptop, in one command.
#
#   ./scripts/hub-login.sh <ssh-alias-of-the-hub>
#
# The problem this solves: pi's `/login` completes OAuth by redirecting a
# browser to a fixed loopback port on the machine pi runs on. On a VPS there is
# no browser, and the redirect has nowhere to land. Forwarding those exact ports
# from the laptop makes the laptop's browser hit the VPS's callback server, so
# the login finishes on the machine that will hold the credential.
#
#   anthropic     127.0.0.1:53692  ->  http://localhost:53692/callback
#   openai-codex  127.0.0.1:1455   ->  http://localhost:1455/auth/callback
#
# Both are constants in pi, which is what makes forwarding them possible at all.
# OpenRouter is the exception — it listens on an ephemeral port chosen per run,
# so it cannot be pre-forwarded; read the port out of the URL pi prints and open
# a second `ssh -L <that-port>:127.0.0.1:<that-port>` alongside this one.
#
# Nothing is stored on the laptop. The credential is written on the hub, to
# ~/.pi/agent/auth.json, and refreshed there afterwards with no tunnel.
#
# Options:
#   --pi PATH        pi on the hub (default: ~/.agent-remote/bin/pi)
#   --port PORT      forward an extra port (repeatable)
#   --check [PROV]   don't open a session; report whether the hub can already
#                    authenticate (default provider: anthropic)
#   --dry-run        print the ssh command instead of running it

set -euo pipefail

HOST=""
PI="~/.agent-remote/bin/pi"
PORTS=(53692 1455)
CHECK=""
DO_CHECK=0
DRY_RUN=0

usage() { sed -n '2,30p' "$0"; }

while (($#)); do
	case "$1" in
		--pi)      PI="${2:?--pi needs a value}"; shift 2 ;;
		--port)    PORTS+=("${2:?--port needs a value}"); shift 2 ;;
		--check)   DO_CHECK=1
		           if [[ "${2-}" != "" && "${2-}" != --* ]]; then CHECK="$2"; shift 2; else CHECK="anthropic"; shift; fi ;;
		--dry-run) DRY_RUN=1; shift ;;
		-h|--help) usage; exit 0 ;;
		*) if [[ -z "$HOST" ]]; then HOST="$1"; shift
		   else echo "hub-login: unexpected argument: $1" >&2; exit 2; fi ;;
	esac
done

[[ -n "$HOST" ]] || { echo "usage: $0 <ssh-alias> [--check [provider]] [--pi PATH]" >&2; exit 2; }

say()  { printf '  %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die()  { printf '\033[31mhub-login: %s\033[0m\n' "$*" >&2; exit 1; }

if ((DO_CHECK)); then
	# Machine-readable, and it refreshes an expired token as a side effect —
	# which is itself the thing worth knowing: refresh works without the tunnel.
	exec ssh "$HOST" "$PI auth check --provider $CHECK --json"
fi

# A port already in use locally is the failure that costs an hour: ssh prints
# one warning line, continues, and the browser then talks to whatever else is
# listening. Refuse instead.
port_busy() { (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && exec 3>&- && return 0 || return 1; }
for p in "${PORTS[@]}"; do
	port_busy "$p" && die "port $p is already in use on this machine — close it, or the OAuth redirect will hit the wrong server"
done

FORWARDS=()
for p in "${PORTS[@]}"; do FORWARDS+=(-L "$p:127.0.0.1:$p"); done

printf '\n\033[1mLogging in the agent on %s\033[0m\n' "$HOST"
say "forwarding  ${PORTS[*]}"
say "in pi:      type /login, pick a provider, open the URL it prints in THIS laptop's browser"
say "then:       /quit — the credential stays on $HOST"
printf '\n'

if ((DRY_RUN)); then
	printf '  [dry-run] ssh -t %s %s %q\n' "${FORWARDS[*]}" "$HOST" "$PI"
	exit 0
fi

# -t because pi's login is a TUI; without a pty it never draws the selector.
exec ssh -t "${FORWARDS[@]}" "$HOST" "$PI"
