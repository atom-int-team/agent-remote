#!/usr/bin/env bash
# One person, one machine.
#
#   git clone <this repo> && cd agent-remote && ./scripts/install.sh
#
# Installs the hub and the pi agent for the user who runs it, on the machine it
# runs on, and prints a pairing QR code. It needs no root, shares nothing with
# any other account, and leaves no other machine involved afterwards — the
# laptop you cloned from is not a runtime dependency.
#
# This is NOT the multi-user path. scripts/vps-bootstrap.sh + scripts/hub-setup.sh
# give one hub per unix account behind nginx, with a shared read-only tree under
# /opt. That is an extension of this, installed by root, and it reads nothing
# this script writes. Do not mix the two on one machine.
#
# Options:
#   --expose loopback|tailscale|tls  how the phone reaches the hub
#                                    loopback (default) binds 127.0.0.1 and you
#                                      pair through `ssh -L`; nothing is exposed
#                                    tailscale binds this machine's tailnet
#                                      address — no port opened to the internet
#                                    tls binds every interface and serves its
#                                      own certificate; needs --domain and a cert
#   --domain FQDN                    the name on the certificate, for --expose tls
#   --tls-cert PATH, --tls-key PATH  that certificate (default: a Let's Encrypt
#                                    pair under /etc/letsencrypt/live/<domain>)
#   --port PORT                      hub port (default 8443)
#   --agent pi|none                  install pi, or install the hub alone
#   --agent-path PATH                use a pi that is already on this machine
#   --pi-version V                   which pi to install (default below)
#   --node PATH                      a Node >= 22.19 to use instead of provisioning one
#   --skip-build                     do not npm ci / npm run build (already built)
#   --no-service                     do not install or start the systemd --user unit
#   --dry-run                        print what would happen
#
# Re-running is safe. An existing config.toml, token, pi install or systemd unit
# is left alone and reported rather than rewritten: the token is what your phone
# is paired against, and the config is a file you are expected to hand-edit.

set -euo pipefail

# The hub trusts Pi only when nobody else can write to it. A user-private-group
# umask (002, Ubuntu's default) would make everything created here
# group-writable, and the hub would refuse it.
umask 022

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
STATE_DIR="${AGENT_REMOTE_STATE_DIR:-$HOME/.agent-remote}"

# The hub reads AGENT_REMOTE_STATE_DIR itself (config.ts DEFAULT_STATE_DIR). If
# this install is not in the default place, every way of starting the hub has to
# say so, or it starts against ~/.agent-remote and mints a second token.
STATE_ENV=""
[[ "$STATE_DIR" == "$HOME/.agent-remote" ]] || STATE_ENV="AGENT_REMOTE_STATE_DIR=$STATE_DIR"

# pi is a Node package, not a single binary, and its `latest` moves. Pin it:
# an install that silently changes agent version between two machines is the
# kind of difference that surfaces days later as "it works on mine".
PI_PACKAGE="@earendil-works/pi-coding-agent"
PI_VERSION="${AGENT_REMOTE_PI_VERSION:-0.85.1}"

# pi 0.85 declares engines.node >= 22.19.0; the hub itself only needs >= 20.
NODE_MIN_AGENT="22.19.0"
NODE_MIN_HUB="20.0.0"
NODE_FALLBACK="v24.20.0"   # used only when nodejs.org cannot be asked

EXPOSE="loopback"
DOMAIN=""
TLS_CERT=""
TLS_KEY=""
PORT=""
AGENT="pi"
AGENT_PATH=""
NODE_OVERRIDE=""
SKIP_BUILD=0
NO_SERVICE=0
DRY_RUN=0

usage() { sed -n '2,40p' "$0"; }

while (($#)); do
	case "$1" in
		--expose)      EXPOSE="${2:?--expose needs a value}"; shift 2 ;;
		--domain)      DOMAIN="${2:?--domain needs a value}"; shift 2 ;;
		--tls-cert)    TLS_CERT="${2:?--tls-cert needs a value}"; shift 2 ;;
		--tls-key)     TLS_KEY="${2:?--tls-key needs a value}"; shift 2 ;;
		--port)        PORT="${2:?--port needs a value}"; shift 2 ;;
		--agent)       AGENT="${2:?--agent needs a value}"; shift 2 ;;
		--agent-path)  AGENT_PATH="${2:?--agent-path needs a value}"; shift 2 ;;
		--pi-version)  PI_VERSION="${2:?--pi-version needs a value}"; shift 2 ;;
		--node)        NODE_OVERRIDE="${2:?--node needs a value}"; shift 2 ;;
		--skip-build)  SKIP_BUILD=1; shift ;;
		--no-service)  NO_SERVICE=1; shift ;;
		--dry-run)     DRY_RUN=1; shift ;;
		-h|--help)     usage; exit 0 ;;
		*) echo "install: unexpected argument: $1" >&2; usage >&2; exit 2 ;;
	esac
done

say()  { printf '  %s\n' "$*"; }
ok()   { printf '  \033[32m✓\033[0m %s\n' "$*"; }
warn() { printf '  \033[33m!\033[0m %s\n' "$*"; }
die()  { printf '\n\033[31minstall: %s\033[0m\n' "$*" >&2; exit 1; }
step() { printf '\n\033[1m%s\033[0m\n' "$*"; }
run()  { if ((DRY_RUN)); then printf '  [dry-run] %s\n' "$*"; else eval "$@"; fi; }

case "$EXPOSE" in
	loopback|tailscale|tls) ;;
	*) die "--expose must be loopback, tailscale or tls (got \"$EXPOSE\")" ;;
esac
case "$AGENT" in
	pi|none) ;;
	*) die "--agent must be pi or none (got \"$AGENT\")" ;;
esac
[[ -z "$PORT" ]] && PORT=8443
[[ "$PORT" =~ ^[0-9]+$ ]] || die "--port must be a number (got \"$PORT\")"

# ── 0. Refuse to run on top of the multi-user deployment ─────────────────────
# Both would write a config.toml into this home and both would want the same
# port. Whichever ran second would look installed and serve nothing.
if [[ -d /opt/agent-remote/app && -f "/etc/systemd/system/agent-remote@.service" ]]; then
	die "this machine already runs the multi-user deployment (/opt/agent-remote).
       To add Pi to your existing hub, run scripts/install-pi.sh as yourself.
       To provision a new account/hub, use scripts/hub-setup.sh <name> — see docs/multi-user.md."
fi

step "agent-remote — single-user install"
say "repo        $REPO_DIR"
say "state       $STATE_DIR"
say "exposure    $EXPOSE"

# ── 1. Node ──────────────────────────────────────────────────────────────────
# The agent's requirement is the binding one, and it is newer than most distro
# packages. Provisioning a private Node under the state directory is cheaper
# than arguing with a system package manager, and it cannot break anything else
# on the machine.
version_ge() {  # version_ge A B  → true when A >= B
	[[ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" == "$2" ]]
}
node_version_of() { "$1" -v 2>/dev/null | sed 's/^v//'; }

NODE_MIN="$NODE_MIN_HUB"
[[ "$AGENT" == "pi" ]] && NODE_MIN="$NODE_MIN_AGENT"

NODE_BIN=""
if [[ -n "$NODE_OVERRIDE" ]]; then
	[[ -x "$NODE_OVERRIDE" ]] || die "--node $NODE_OVERRIDE is not executable"
	version_ge "$(node_version_of "$NODE_OVERRIDE")" "$NODE_MIN" \
		|| die "--node $NODE_OVERRIDE is $(node_version_of "$NODE_OVERRIDE"), need >= $NODE_MIN"
	NODE_BIN="$(cd "$(dirname "$NODE_OVERRIDE")" && pwd)"
elif [[ -x "$STATE_DIR/node/bin/node" ]] && version_ge "$(node_version_of "$STATE_DIR/node/bin/node")" "$NODE_MIN"; then
	NODE_BIN="$STATE_DIR/node/bin"
elif command -v node >/dev/null && version_ge "$(node_version_of "$(command -v node)")" "$NODE_MIN"; then
	NODE_BIN="$(cd "$(dirname "$(command -v node)")" && pwd)"
fi

step "1. Node >= $NODE_MIN"
if [[ -n "$NODE_BIN" ]]; then
	ok "$NODE_BIN/node  v$(node_version_of "$NODE_BIN/node")"
else
	command -v curl >/dev/null || die "curl is needed to fetch Node"
	command -v tar  >/dev/null || die "tar is needed to unpack Node"
	# The .tar.gz build, not .tar.xz: minimal cloud images ship gzip but often no
	# xz, and tar reports a missing xz only as a broken pipe halfway through.
	command -v gzip >/dev/null || die "gzip is needed to unpack Node"
	case "$(uname -s)" in Linux) OS=linux ;; Darwin) OS=darwin ;; *) die "unsupported OS $(uname -s)" ;; esac
	case "$(uname -m)" in x86_64|amd64) ARCH=x64 ;; aarch64|arm64) ARCH=arm64 ;; *) die "unsupported CPU $(uname -m)" ;; esac

	NODE_VERSION="$(curl -fsSL --max-time 30 https://nodejs.org/dist/index.json 2>/dev/null \
		| tr '}' '\n' | grep '"lts":"' | grep -o '"version":"v[0-9.]*"' \
		| head -n1 | cut -d'"' -f4 || true)"
	[[ -n "$NODE_VERSION" ]] || { NODE_VERSION="$NODE_FALLBACK"; warn "nodejs.org unreachable; using pinned $NODE_VERSION"; }
	version_ge "${NODE_VERSION#v}" "$NODE_MIN" || die "newest Node LTS is $NODE_VERSION, older than $NODE_MIN"

	TARBALL="node-$NODE_VERSION-$OS-$ARCH.tar.gz"
	say "downloading $TARBALL"
	run "mkdir -p '$STATE_DIR/node'"
	run "curl -fsSL 'https://nodejs.org/dist/$NODE_VERSION/$TARBALL' | tar -xz -C '$STATE_DIR/node' --strip-components=1"
	NODE_BIN="$STATE_DIR/node/bin"
	((DRY_RUN)) || ok "$NODE_BIN/node  v$(node_version_of "$NODE_BIN/node")"
fi
export PATH="$NODE_BIN:$PATH"
NODE="$NODE_BIN/node"
NPM="$NODE_BIN/npm"

# ── 2. Build the hub and the client ──────────────────────────────────────────
step "2. Hub"
if ((SKIP_BUILD)); then
	say "skipped (--skip-build)"
else
	say "npm ci && npm run build   (a few minutes, and ~1 GB of RAM at peak)"
	run "cd '$REPO_DIR' && '$NPM' ci --no-audit --no-fund"
	run "cd '$REPO_DIR' && '$NPM' run build"
fi
((DRY_RUN)) || [[ -f "$REPO_DIR/packages/hub/dist/index.js" ]] \
	|| die "packages/hub/dist/index.js is missing — the build did not finish"
ok "$REPO_DIR/packages/hub/dist/index.js"

# ── 3. The agent ─────────────────────────────────────────────────────────────
# pi and nothing else: no codex, no shim, none of the cluster/ extensions.
# Those are the far side's business and are inert here.
step "3. Agent"
PI_BIN=""
if [[ "$AGENT" == "none" ]]; then
	say "skipped (--agent none) — add an [agents.<name>] block yourself"
elif [[ -n "$AGENT_PATH" ]]; then
	[[ -x "$AGENT_PATH" ]] || die "--agent-path $AGENT_PATH is not executable"
	PI_BIN="$AGENT_PATH"
	ok "using $PI_BIN"
elif [[ -x "$STATE_DIR/pi/bin/pi" ]]; then
	PI_BIN="$STATE_DIR/pi/bin/pi"
	ok "already installed: $PI_BIN ($("$PI_BIN" --version 2>/dev/null || echo version unknown))"
else
	say "npm install -g --prefix $STATE_DIR/pi $PI_PACKAGE@$PI_VERSION   (~440 MB)"
	run "mkdir -p '$STATE_DIR/pi'"
	run "'$NPM' install -g --prefix '$STATE_DIR/pi' '$PI_PACKAGE@$PI_VERSION' --no-audit --no-fund"
	PI_BIN="$STATE_DIR/pi/bin/pi"
	((DRY_RUN)) || ok "$PI_BIN  $("$PI_BIN" --version 2>/dev/null || true)"
fi

# A launcher, not a symlink. pi ships as `#!/usr/bin/env node`, and the PATH a
# non-interactive `ssh host pi` or a systemd unit gets often has no node at all
# — which fails as "env: node: No such file or directory" at spawn, long after
# the install reported success. Naming the interpreter here removes the PATH
# from the equation for the hub, for hub-login.sh, and for you.
if [[ -n "$PI_BIN" ]]; then
	run "mkdir -p '$STATE_DIR/bin'"
	if ((DRY_RUN)); then
		say "[dry-run] would write the launcher $STATE_DIR/bin/pi"
	else
		PI_TARGET="$(readlink -f "$PI_BIN" 2>/dev/null || echo "$PI_BIN")"
		if head -c 2 "$PI_TARGET" 2>/dev/null | grep -q '#!'; then
			cat > "$STATE_DIR/bin/pi" <<EOF
#!/bin/sh
# Written by scripts/install.sh. pi, with the Node it needs, whatever PATH is.
PATH="$NODE_BIN:\$PATH"
export PATH
exec "$NODE" "$PI_TARGET" "\$@"
EOF
		else
			# A self-contained binary needs no interpreter.
			cat > "$STATE_DIR/bin/pi" <<EOF
#!/bin/sh
exec "$PI_TARGET" "\$@"
EOF
		fi
		chmod 755 "$STATE_DIR/bin" "$STATE_DIR/bin/pi"
		ok "launcher    $STATE_DIR/bin/pi -> $PI_TARGET"
	fi
fi

# The manifest is how the hub finds this Pi: it offers a host for it, checks it
# is signed in before starting a chat, and signs it in from Settings → Pi
# accounts. Only Pi installed as its npm package can have one; a self-contained
# binary goes into config.toml instead, the way every Pi did before.
PI_MANIFEST=""
PI_MANIFEST_NEW=0
if [[ -n "$PI_BIN" ]]; then
	if ((DRY_RUN)); then
		say "[dry-run] would write $STATE_DIR/pi/installation.json"
		PI_MANIFEST="$STATE_DIR/pi/installation.json"
	else
		[[ -f "$STATE_DIR/pi/installation.json" ]] || PI_MANIFEST_NEW=1
		if manifest_error="$("$NODE" "$REPO_DIR/scripts/pi-manifest.mjs" "$STATE_DIR" "$NODE" "$STATE_DIR/bin/pi" "$PI_TARGET" 2>&1 >/dev/null)"; then
			PI_MANIFEST="$STATE_DIR/pi/installation.json"
			ok "manifest    $PI_MANIFEST"
		else
			PI_MANIFEST_NEW=0
			warn "no Pi manifest (${manifest_error:-unknown error}) — Pi goes into config.toml instead, and signs in from a terminal"
		fi
	fi
fi

# ── 4. Exposure ──────────────────────────────────────────────────────────────
step "4. How the phone reaches it"
BIND="127.0.0.1"
UNSAFE_BIND=""
TLS_BLOCK=""
case "$EXPOSE" in
	loopback)
		PUBLIC_URL="http://127.0.0.1:$PORT"
		say "127.0.0.1:$PORT — nothing is exposed."
		say "Pair with:  ssh -L $PORT:127.0.0.1:$PORT <this-machine>  then open $PUBLIC_URL"
		;;
	tailscale)
		TS_IP=""
		if command -v tailscale >/dev/null; then
			TS_IP="$(tailscale ip -4 2>/dev/null | head -n1 || true)"
		fi
		[[ -n "$TS_IP" ]] || die "no tailscale IPv4 address — install and \`tailscale up\` first, or use --expose loopback"
		BIND="$TS_IP"
		UNSAFE_BIND=" --unsafe-bind"
		PUBLIC_URL="http://$TS_IP:$PORT"
		ok "$TS_IP:$PORT — reachable from your tailnet only"
		;;
	tls)
		[[ -n "$DOMAIN" ]] || die "--expose tls needs --domain <fqdn>"
		[[ -n "$TLS_CERT" ]] || TLS_CERT="/etc/letsencrypt/live/$DOMAIN/fullchain.pem"
		[[ -n "$TLS_KEY"  ]] || TLS_KEY="/etc/letsencrypt/live/$DOMAIN/privkey.pem"
		[[ -r "$TLS_CERT" ]] || die "cannot read $TLS_CERT — obtain a certificate first (certbot/acme.sh), or copy one where this user can read it"
		[[ -r "$TLS_KEY"  ]] || die "cannot read $TLS_KEY"
		BIND="0.0.0.0"
		UNSAFE_BIND=" --unsafe-bind"
		PUBLIC_URL="https://$DOMAIN:$PORT"
		TLS_BLOCK="tls_cert = \"$TLS_CERT\"
tls_key  = \"$TLS_KEY\""
		ok "0.0.0.0:$PORT with its own certificate for $DOMAIN"
		if ((PORT < 1024)); then
			warn "port $PORT is privileged — an unprivileged process cannot bind it without CAP_NET_BIND_SERVICE"
		fi
		;;
esac

# ── 5. Config ────────────────────────────────────────────────────────────────
# Written once, never rewritten. The hub has no write path to this file by
# design (README, docs/installation.md) and neither does a second run of this
# script: your edits and your comments are yours.
step "5. Config"
CONFIG="$STATE_DIR/config.toml"
run "mkdir -p '$STATE_DIR'"
run "chmod 700 '$STATE_DIR'"

AGENT_BLOCK=""
HOST_AGENT=""
if [[ -n "$PI_BIN" && -z "$PI_MANIFEST" ]]; then
	HOST_AGENT='agent       = "pi"'
	AGENT_BLOCK="
# pi, in the RPC mode docs/protocol.md §3 describes. The *_args groups are
# appended when the hub has a value for their placeholder and dropped whole
# when it does not, so a flag never arrives without its value.
[agents.pi]
ssh_targets        = true
command            = [\"$STATE_DIR/bin/pi\", \"--mode\", \"rpc\"]
model_args         = [\"--model\", \"{model}\"]
resume_args        = [\"--session\", \"{resume}\"]
system_prompt_args = [\"--append-system-prompt\", \"{system_prompt}\"]
"
fi
if [[ -n "$PI_MANIFEST" ]]; then
	HOST_BLOCK="# Pi is found through $PI_MANIFEST
# and offered as the host \"hub\", so nothing about it is declared here."
else
	HOST_BLOCK="[hosts.hub]
runner      = \"local\"
$HOST_AGENT
default_cwd = \"~/\""
fi

if [[ -f "$CONFIG" ]]; then
	warn "$CONFIG exists — left exactly as it is"
	if [[ -n "$PI_MANIFEST" ]]; then
		say "Pi needs no entry in it: the hub finds Pi through its manifest."
	else
		say "If it has no local host yet, add:"
		printf '\n%s\n' "$AGENT_BLOCK"
		printf '[hosts.hub]\nrunner      = "local"\n%s\ndefault_cwd = "~/"\n\n' "$HOST_AGENT"
	fi
elif ((DRY_RUN)); then
	say "[dry-run] would write $CONFIG"
else
	cat > "$CONFIG" <<EOF
# agent-remote — written by scripts/install.sh for $(whoami)@$(hostname).
#
# Hand-edited from here on: nothing rewrites this file, not the hub and not a
# second run of the installer. config/agent-remote.example.toml documents every
# key with the reasoning behind it.

[server]
bind = "$BIND"
port = $PORT

# What the phone opens, and what the pairing QR encodes.
public_url = "$PUBLIC_URL"
$TLS_BLOCK

[llm]
# The agent holds its own credentials (\`/login\` in pi). The hub injects nothing
# and never sees a key. Set proxy = true only for an agent that cannot reach the
# provider on its own — a compute node with no egress.
proxy = false
$AGENT_BLOCK
# ── This machine ─────────────────────────────────────────────────────────────
# The agent runs here, as you, with no SSH hop. Add a cluster later with
# scripts/probe.sh and scripts/deploy-cluster.sh — see docs/clusters.md.
$HOST_BLOCK
EOF
	chmod 600 "$CONFIG"
	ok "wrote $CONFIG"
fi

# ── 6. Keep it running ───────────────────────────────────────────────────────
# A --user unit, with lingering, so the hub survives logout and reboot without
# anything being installed as root. That is the whole difference from the
# multi-user deployment, which needs root for nginx and the shared tree.
step "6. Service"
UNIT_DIR="$HOME/.config/systemd/user"
UNIT="$UNIT_DIR/agent-remote.service"
if ((NO_SERVICE)); then
	say "skipped (--no-service). Start it by hand with:"
	say "  ${STATE_ENV:+$STATE_ENV }$NODE $REPO_DIR/packages/hub/dist/index.js$UNSAFE_BIND"
elif ! command -v systemctl >/dev/null || ! systemctl --user show-environment >/dev/null 2>&1; then
	warn "no usable systemd --user here; start the hub yourself:"
	say "  ${STATE_ENV:+$STATE_ENV }$NODE $REPO_DIR/packages/hub/dist/index.js$UNSAFE_BIND"
else
	run "mkdir -p '$UNIT_DIR'"
	if ((DRY_RUN)); then
		say "[dry-run] would write $UNIT and start it"
	else
		UNIT_TEXT="$(cat <<EOF
[Unit]
Description=agent-remote hub
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=$REPO_DIR
ExecStart=$NODE $REPO_DIR/packages/hub/dist/index.js$UNSAFE_BIND
${STATE_ENV:+Environment=$STATE_ENV}
EnvironmentFile=-$STATE_DIR/hub.env
Restart=always
RestartSec=5

# The hub leaves cluster allocations running on shutdown by design, so a restart
# reattaches rather than requeueing. Give it room to say so before SIGKILL.
KillSignal=SIGTERM
TimeoutStopSec=30

[Install]
WantedBy=default.target
EOF
)"
		# Written once, like the config. A unit somebody has since edited — another
		# flag, an extra Environment line — is theirs: report the difference rather
		# than replacing it.
		if [[ ! -f "$UNIT" ]]; then
			printf '%s\n' "$UNIT_TEXT" > "$UNIT"
			ok "wrote $UNIT"
		elif [[ "$(cat "$UNIT")" == "$UNIT_TEXT" ]]; then
			ok "$UNIT is already up to date"
		else
			warn "$UNIT differs from what this install would write — left exactly as it is"
			say "Differences (- the unit as it is, + what this install would write):"
			diff -u "$UNIT" <(printf '%s\n' "$UNIT_TEXT") | tail -n +3 | sed 's/^/    /' || true
		fi
		# Without lingering the unit dies with your SSH session, which looks
		# exactly like a hub that crashed twenty minutes after you left.
		if ! loginctl show-user "$(whoami)" -p Linger 2>/dev/null | grep -q 'Linger=yes'; then
			if loginctl enable-linger "$(whoami)" 2>/dev/null; then
				ok "lingering enabled — the hub survives logout"
			else
				warn "could not enable lingering; run: sudo loginctl enable-linger $(whoami)"
			fi
		fi
		systemctl --user daemon-reload
		# `enable --now` leaves a running hub alone, and the hub reads the Pi
		# manifest only at startup, so a first manifest needs a restart to show up.
		if ((PI_MANIFEST_NEW)) && systemctl --user is-active --quiet agent-remote.service; then
			say "restarting the running hub so it finds Pi"
			systemctl --user restart agent-remote.service
		fi
		systemctl --user enable --now agent-remote.service
		sleep 2
		if systemctl --user is-active --quiet agent-remote.service; then
			ok "agent-remote.service is running"
		else
			warn "the unit is not active — journalctl --user -u agent-remote -n 40"
		fi
	fi
fi

# ── 7. Pair ──────────────────────────────────────────────────────────────────
step "7. Pairing"
if ((DRY_RUN)); then
	say "[dry-run] would print the token and QR code"
else
	env ${STATE_ENV:+"$STATE_ENV"} "$NODE" "$REPO_DIR/packages/hub/dist/index.js" --print-token || \
		warn "could not print the token — try: $NODE $REPO_DIR/packages/hub/dist/index.js --print-token"
fi

step "Next"
if [[ -n "$PI_MANIFEST" ]]; then
	say "Sign Pi in to a model provider from the app: Settings → Pi accounts."
	say "Until you do, New chat shows a Sign in button instead of starting a chat."
elif [[ -n "$PI_BIN" ]]; then
	say "Log the agent in — from your laptop, one command:"
	say "  scripts/hub-login.sh <ssh-alias-of-this-machine>"
	say "Then check it:  $STATE_DIR/bin/pi auth check --provider anthropic"
fi
say "Add a cluster:  scripts/probe.sh <alias> && scripts/deploy-cluster.sh <alias>"
