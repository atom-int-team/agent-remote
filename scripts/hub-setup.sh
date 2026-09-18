#!/usr/bin/env bash
# Give one person their own hub: a unix account, a private loopback port, a
# systemd instance, an nginx server block and a pairing QR code.
#
#   sudo scripts/hub-setup.sh anna --cluster-user anna
#
# Run scripts/vps-bootstrap.sh once before the first person. Re-running this for
# somebody who already exists is safe and is how you repair a broken instance:
# the account, the config, the SSH key and the token are all left alone if they
# are already there, and only the derived pieces — the unit and the nginx block
# — are rewritten.
#
# The isolation this sets up is the operating system's, not the hub's. See
# docs/multi-user.md for why that is the whole point.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
DEPLOY_DIR="$REPO_DIR/deploy/vps"

PORT_MIN=8451
PORT_MAX=8550

NAME=""
CLUSTER_USER=""
CLUSTER_HOST=""
CLUSTER_PORT=""
CLUSTER_ALIAS="lab"
PARTITION=""
AGENT_PATH=""
CODEX_PATH=""
DOMAIN=""
SERVER_NAME=""
HUB_PORT=""
FRONT_PORT=""
APEX=false
START=true
FOR_ENROLMENT=false
PI_ONLY=false
DEFAULTS=/etc/agent-remote/cluster.conf

usage() {
	cat <<'EOF'
Usage: sudo scripts/hub-setup.sh <name> [options]

<name> is the unix account on this VPS, and the subdomain label. It is created
if it does not exist.

Options:
  --pi-only            shared Pi on the VPS; user adds clusters and signs in
                        through the UI (no initial cluster required)
  --cluster-user USER   account on the cluster this person logs in as
                        (default: <name>)
  --cluster-host HOST   cluster login node
  --cluster-port PORT   its ssh port
  --cluster-alias NAME  the ssh alias, which is also the hub's host name in the
                        app (default: lab)
  --partition NAME      Slurm partition for their allocations
  --agent PATH          Pi on the cluster, or a wrapper script that runs it
                        (default: ~/.agent-remote/bin/pi)
  --codex PATH          the codex binary on the cluster, to offer codex as a
                        second agent. Omit to leave codex out.
  --domain DOMAIN       the base domain; <name>.<domain> is their URL
  --server-name NAME    override the server name entirely
  --apex                serve this person at the base domain itself, with the
                        apex certificate. For the owner's own hub.
  --port PORT           loopback port (default: the lowest free one)
  --front-port PORT     public TLS port (default: what vps-bootstrap recorded)
  --no-start            install everything but do not start the unit
  --for-enrolment       driven by agent-remote-enroll: the caller authorises the
                        public key itself, so do not print instructions for it
  -h, --help            show this help

--cluster-host, --cluster-port, --partition, --agent and --domain are
remembered in /etc/agent-remote/cluster.conf, so the second person needs only
their name and --cluster-user.
EOF
}

while (($#)); do
	case "$1" in
		--pi-only)       PI_ONLY=true; shift ;;
		--cluster-user)  CLUSTER_USER="${2:?--cluster-user needs a value}"; shift 2 ;;
		--cluster-host)  CLUSTER_HOST="${2:?--cluster-host needs a value}"; shift 2 ;;
		--cluster-port)  CLUSTER_PORT="${2:?--cluster-port needs a value}"; shift 2 ;;
		--cluster-alias) CLUSTER_ALIAS="${2:?--cluster-alias needs a value}"; shift 2 ;;
		--partition)     PARTITION="${2:?--partition needs a value}"; shift 2 ;;
		--agent)         AGENT_PATH="${2:?--agent needs a value}"; shift 2 ;;
		--codex)         CODEX_PATH="${2:?--codex needs a value}"; shift 2 ;;
		--domain)        DOMAIN="${2:?--domain needs a value}"; shift 2 ;;
		--server-name)   SERVER_NAME="${2:?--server-name needs a value}"; shift 2 ;;
		--apex)          APEX=true; shift ;;
		--port)          HUB_PORT="${2:?--port needs a value}"; shift 2 ;;
		--front-port)    FRONT_PORT="${2:?--front-port needs a value}"; shift 2 ;;
		--no-start)      START=false; shift ;;
		--for-enrolment) FOR_ENROLMENT=true; shift ;;
		-h|--help)       usage; exit 0 ;;
		-*)              echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
		*)
			[[ -z "$NAME" ]] || { echo "unexpected argument: $1" >&2; exit 2; }
			NAME="$1"; shift ;;
	esac
done

[[ $EUID -eq 0 ]] || { echo "hub-setup: must run as root (try: sudo $0 ...)" >&2; exit 1; }
[[ -n "$NAME" ]] || { usage >&2; exit 2; }

# A unix account name that is also a DNS label and an nginx server name. Reject
# anything that is not all three rather than discovering it three steps later.
[[ "$NAME" =~ ^[a-z][a-z0-9-]{0,30}$ ]] || {
	echo "hub-setup: <name> must be a lowercase DNS label: [a-z][a-z0-9-]{0,30} (got \"$NAME\")" >&2
	exit 2
}

[[ -f /etc/systemd/system/agent-remote@.service ]] || {
	echo "hub-setup: agent-remote@.service is not installed — run scripts/vps-bootstrap.sh first" >&2
	exit 1
}

# ── Defaults remembered from the previous run ────────────────────────────────
# shellcheck disable=SC1090
[[ -f "$DEFAULTS" ]] && source "$DEFAULTS"
CLUSTER_USER="${CLUSTER_USER:-$NAME}"
CLUSTER_HOST="${CLUSTER_HOST:-${SAVED_CLUSTER_HOST:-}}"
CLUSTER_PORT="${CLUSTER_PORT:-${SAVED_CLUSTER_PORT:-22}}"
PARTITION="${PARTITION:-${SAVED_PARTITION:-}}"
AGENT_PATH="${AGENT_PATH:-${SAVED_AGENT_PATH:-\~/.agent-remote/bin/pi}}"
CODEX_PATH="${CODEX_PATH:-${SAVED_CODEX_PATH:-}}"
DOMAIN="${DOMAIN:-${SAVED_DOMAIN:-}}"
FRONT_PORT="${FRONT_PORT:-$(cat /etc/agent-remote/front-port 2>/dev/null || echo 8443)}"

if $PI_ONLY; then
	[[ -f /opt/agent-remote/pi/installation.json ]] || {
		echo "hub-setup: run sudo scripts/install-pi-shared.sh first" >&2; exit 2;
	}
else
	[[ -n "$CLUSTER_HOST" ]] || { echo "hub-setup: --cluster-host is required the first time (or use --pi-only)" >&2; exit 2; }
	[[ -n "$PARTITION" ]]    || { echo "hub-setup: --partition is required the first time" >&2; exit 2; }
fi
[[ -n "$DOMAIN" ]]       || { echo "hub-setup: --domain is required the first time" >&2; exit 2; }

if [[ -z "$SERVER_NAME" ]]; then
	$APEX && SERVER_NAME="$DOMAIN" || SERVER_NAME="$NAME.$DOMAIN"
fi
if $APEX; then
	TLS_DIR=/etc/agent-remote/tls/apex
else
	TLS_DIR=/etc/agent-remote/tls/wildcard
fi
for pem in fullchain.pem privkey.pem; do
	[[ -s "$TLS_DIR/$pem" ]] || {
		echo "hub-setup: $TLS_DIR/$pem is missing or empty." >&2
		echo "           Install the certificate for $SERVER_NAME there first — see docs/multi-user.md." >&2
		exit 1
	}
done

# Remembered so the second person needs only a name and --cluster-user.
install -d -o root -g root -m 0755 /etc/agent-remote
cat > /etc/agent-remote/cluster.conf <<EOF
# Defaults for scripts/hub-setup.sh, from the last run. Edit freely; a flag on
# the command line still wins.
SAVED_CLUSTER_HOST='$CLUSTER_HOST'
SAVED_CLUSTER_PORT='$CLUSTER_PORT'
SAVED_PARTITION='$PARTITION'
SAVED_AGENT_PATH='$AGENT_PATH'
SAVED_CODEX_PATH='$CODEX_PATH'
SAVED_DOMAIN='$DOMAIN'
EOF
chmod 0644 /etc/agent-remote/cluster.conf

say() { printf '  %s\n' "$*"; }
echo
echo "agent-remote hub-setup — $NAME  ($SERVER_NAME:$FRONT_PORT)"
echo

# ── 1. The unix account ──────────────────────────────────────────────────────
if id -u "$NAME" >/dev/null 2>&1; then
	say "account     $NAME already exists (uid $(id -u "$NAME"))"
else
	useradd --create-home --shell /bin/bash --comment "agent-remote hub" "$NAME"
	# 0750: a colleague's home is not readable by other colleagues. Root and
	# nginx (root) still traverse it; nothing here is served from a home.
	chmod 0750 "$(getent passwd "$NAME" | cut -d: -f6)"
	say "account     created $NAME (uid $(id -u "$NAME"))"
fi
HOME_DIR="$(getent passwd "$NAME" | cut -d: -f6)"
STATE_DIR="$HOME_DIR/.agent-remote"
CONFIG="$STATE_DIR/config.toml"

# runuser keeps the caller's environment, so HOME would still be /root — and
# both the hub's state directory and ssh's config are found through HOME.
as_user() { runuser -u "$NAME" -- env HOME="$HOME_DIR" USER="$NAME" LOGNAME="$NAME" "$@"; }

# ── 2. The loopback port ─────────────────────────────────────────────────────
port_taken() {
	local candidate="$1" home other
	ss -ltnH "sport = :$candidate" 2>/dev/null | grep -q . && return 0
	while IFS=: read -r other _ _ _ _ home _; do
		[[ "$other" == "$NAME" ]] && continue
		[[ -f "$home/.agent-remote/config.toml" ]] || continue
		grep -qE "^[[:space:]]*port[[:space:]]*=[[:space:]]*$candidate([^0-9]|\$)" \
			"$home/.agent-remote/config.toml" && return 0
	done < <(getent passwd)
	return 1
}

if [[ -z "$HUB_PORT" && -f "$CONFIG" ]]; then
	# Keep the port already in use: it is what the nginx block and any running
	# allocation's forwards were built against.
	HUB_PORT="$(sed -n 's/^[[:space:]]*port[[:space:]]*=[[:space:]]*\([0-9]\+\).*/\1/p' "$CONFIG" | head -n 1)"
fi
if [[ -z "$HUB_PORT" ]]; then
	for candidate in $(seq "$PORT_MIN" "$PORT_MAX"); do
		port_taken "$candidate" || { HUB_PORT="$candidate"; break; }
	done
	[[ -n "$HUB_PORT" ]] || { echo "hub-setup: no free port in $PORT_MIN-$PORT_MAX" >&2; exit 1; }
fi
say "port        127.0.0.1:$HUB_PORT"

# ── 3. State directory and config ────────────────────────────────────────────
install -d -o "$NAME" -g "$NAME" -m 0700 "$STATE_DIR"

# codex keeps its history in SQLite under the runner's own $HOME, which is
# exactly why per-user hubs are safe: two people on two nodes touch two
# databases, rather than corrupting one through a network filesystem's
# non-coherent locking.
CODEX_BLOCK=""
if [[ -n "$CODEX_PATH" ]]; then
	CODEX_BLOCK="codex       = \"$CODEX_PATH\""
fi

if [[ -f "$CONFIG" ]]; then
	say "config      $CONFIG kept as it is (token and pairing preserved)"
else
	cat > "$CONFIG" <<EOF
# agent-remote hub for $NAME — generated by scripts/hub-setup.sh.
#
# Yours alone: this file, the token beside it and every session log under
# sessions/ live in your home directory and nobody else's process can read them.

[server]
# Loopback only. nginx terminates TLS on :$FRONT_PORT and proxies here; nothing
# else on this machine has a reason to reach the hub.
bind = "127.0.0.1"
port = $HUB_PORT

# What the phone opens. The hub cannot infer this from its own listener once
# something else terminates TLS, and --print-token draws its QR code from it.
public_url = "https://$SERVER_NAME:$FRONT_PORT"

[llm]
# The agent uses its own credentials on the cluster, reached through the VPS
# proxy tunnel. The hub injects nothing.
proxy = false

[supervision]
renew_before_minutes = 15
idle_timeout_minutes = 120
heartbeat_seconds    = 20

EOF
	if ! $PI_ONLY; then
	cat >> "$CONFIG" <<EOF

[hosts.$CLUSTER_ALIAS]
runner      = "slurm"
ssh_alias   = "$CLUSTER_ALIAS"
partition   = "$PARTITION"
cpus        = 1
mem         = "2G"
walltime    = "04:00:00"
agent       = "pi"
default_cwd = "~/"
${CODEX_BLOCK}

# A wrapper script works here as well as the binary itself — for instance one
# that brings up the tunnel an OAuth token needs in order to refresh.
[hosts.$CLUSTER_ALIAS.agents.pi]
command = ["$AGENT_PATH", "--mode", "rpc"]

EOF
	else
		printf '\n# Shared Pi is discovered automatically. Add clusters in the web UI.\n' >> "$CONFIG"
	fi
	cat >> "$CONFIG" <<EOF

# ── Ports are per-machine, not per-user ──────────────────────────────────────
# Everything below binds a loopback port on THIS VPS, which every hub shares.
# The server port above was claimed for you; these are not, so pick numbers no
# other hub uses before enabling either. The suggestions are derived from your
# server port and are free unless somebody chose them by hand.
#
# [llm]
# proxy      = true
# proxy_port = $((HUB_PORT + 100))
#
# [agent_control]        # docs/agent-control-plane.md
# enabled = true
# port    = $((HUB_PORT + 200))
EOF
	chown "$NAME:$NAME" "$CONFIG"
	chmod 0600 "$CONFIG"
	say "config      wrote $CONFIG"
fi

# ── 4. SSH identity to the cluster, as themselves ────────────────────────────
if ! $PI_ONLY; then
SSH_DIR="$HOME_DIR/.ssh"
KEY="$SSH_DIR/id_ed25519_agent_remote"
install -d -o "$NAME" -g "$NAME" -m 0700 "$SSH_DIR"

SSH_CONFIG="$SSH_DIR/config"
if [[ -f "$SSH_CONFIG" ]] && grep -qE "^[[:space:]]*Host[[:space:]]+.*\b$CLUSTER_ALIAS\b" "$SSH_CONFIG"; then
	# Somebody already set this alias up, with an identity of their own. Leaving
	# both alone is the point: generating a second key here would produce one
	# that nothing references and that nobody has authorised.
	say "ssh config  Host $CLUSTER_ALIAS already present, left alone"
	KEY="$(as_user ssh -G "$CLUSTER_ALIAS" 2>/dev/null | sed -n 's/^identityfile //p' | head -n 1)"
	KEY="${KEY/#\~/$HOME_DIR}"
	say "ssh key     $KEY (from ssh -G $CLUSTER_ALIAS)"
else
	if [[ -f "$KEY" ]]; then
		say "ssh key     $KEY already exists"
	else
		as_user ssh-keygen -q -t ed25519 -N "" -C "agent-remote-$NAME@$(hostname -s)" -f "$KEY"
		say "ssh key     generated $KEY"
	fi
	cat >> "$SSH_CONFIG" <<EOF

# THE SSH CONFIG IS THE HOST REGISTRY: the hub's [hosts.$CLUSTER_ALIAS] names
# only this alias, and OpenSSH resolves everything else.
Host $CLUSTER_ALIAS
    Hostname $CLUSTER_HOST
    User $CLUSTER_USER
    Port $CLUSTER_PORT
    IdentityFile $KEY
    IdentitiesOnly yes
    ServerAliveInterval 30
    ServerAliveCountMax 3
    # Connection reuse: the hub polls squeue, and without this every poll is a
    # fresh TCP and auth handshake.
    ControlMaster auto
    ControlPath ~/.ssh/cm-%r@%h:%p
    ControlPersist 10m
EOF
	chown "$NAME:$NAME" "$SSH_CONFIG"
	chmod 0600 "$SSH_CONFIG"
	say "ssh config  added Host $CLUSTER_ALIAS -> $CLUSTER_USER@$CLUSTER_HOST:$CLUSTER_PORT"
fi

# ── 4b. The login node's host key ─────────────────────────────────────────────
# The hub verifies the LOGIN NODE strictly. Only compute nodes get
# StrictHostKeyChecking=accept-new, and into a file of their own (ssh.ts,
# `acceptNewHostKeysIn`), because an allocation lands on a different node each
# time. The login node is deliberately not in that exemption.
#
# So an account whose known_hosts has no entry for it cannot reach the cluster
# AT ALL: every ssh dies with "Host key verification failed". This was
# provisioned by hand for the first people and never by this script, and the
# first colleague to enrol through agent-remote-enroll got a hub that paired
# from the phone, looked healthy, and failed on its first real action.
#
# One pin for the whole machine rather than a scan per account, so everybody
# trusts the SAME key. A key verified by a human once is worth more than one
# each new account asks the network for and believes.
KH_PIN=/etc/agent-remote/known_hosts
KH_USER="$SSH_DIR/known_hosts"

# What the alias actually resolves to: in the branch above it may already have
# existed, pointing somewhere other than --cluster-host. `|| true` because
# `head` closing the pipe early is a SIGPIPE, and under `set -o pipefail` that
# would abort provisioning AFTER agent-remote-enroll has consumed the token.
KH_HOST="$(as_user ssh -G "$CLUSTER_ALIAS" 2>/dev/null | sed -n 's/^hostname //p' | head -n 1)" || true
KH_PORT="$(as_user ssh -G "$CLUSTER_ALIAS" 2>/dev/null | sed -n 's/^port //p' | head -n 1)" || true
KH_HOST="${KH_HOST:-$CLUSTER_HOST}"
KH_PORT="${KH_PORT:-$CLUSTER_PORT}"
KH_TARGET="$KH_HOST"
[[ "$KH_PORT" == 22 ]] || KH_TARGET="[$KH_HOST]:$KH_PORT"

# `ssh-keygen -F` matches hashed entries too, which a grep cannot, and prints a
# "# Host ... found" line before each key — hence the filter.
kh_keys() { ssh-keygen -f "$1" -F "$KH_TARGET" 2>/dev/null | grep -v '^#' || true; }

[[ -f "$KH_PIN" ]] || install -o root -g root -m 0644 /dev/null "$KH_PIN"

if [[ -z "$(kh_keys "$KH_PIN")" ]]; then
	# Prefer a key somebody on this machine already verified by hand.
	for kh in /root/.ssh/known_hosts /home/*/.ssh/known_hosts; do
		[[ -r "$kh" ]] || continue
		found="$(kh_keys "$kh")"
		[[ -n "$found" ]] || continue
		printf '%s
' "$found" >> "$KH_PIN"
		say "host key    pinned $KH_TARGET from $kh"
		break
	done
fi

if [[ -z "$(kh_keys "$KH_PIN")" ]]; then
	# Nothing verified anywhere, so this is a genuine first contact. Take it, but
	# say so loudly and print the fingerprint: an operator who can compare it
	# against the cluster turns trust-on-first-use into trust, and one who cannot
	# at least knows which it is.
	scanned="$(ssh-keyscan -T 10 -p "$KH_PORT" "$KH_HOST" 2>/dev/null | grep -v '^#' || true)"
	if [[ -n "$scanned" ]]; then
		printf '%s
' "$scanned" >> "$KH_PIN"
		say "host key    NOTHING was pinned — took $KH_TARGET from the network, unverified:"
		printf '%s
' "$scanned" | ssh-keygen -lf - 2>/dev/null | sed 's/^/                /'
		say "            compare that against the cluster, and edit $KH_PIN if it is wrong"
	else
		say "host key    could not reach $KH_TARGET — this hub will fail with"
		say "            'Host key verification failed' until $KH_PIN has its key"
	fi
fi

if [[ -n "$(kh_keys "$KH_PIN")" ]]; then
	[[ -f "$KH_USER" ]] || install -o "$NAME" -g "$NAME" -m 0644 /dev/null "$KH_USER"
	if [[ -z "$(kh_keys "$KH_USER")" ]]; then
		kh_keys "$KH_PIN" >> "$KH_USER"
		chown "$NAME:$NAME" "$KH_USER"
		say "host key    added $KH_TARGET to $KH_USER"
	else
		say "host key    $KH_TARGET already known to $NAME"
	fi
fi

fi # initial cluster; Pi-only hubs add their SSH identities through the UI

# ── 5. The nginx server block ────────────────────────────────────────────────
SITE="/etc/nginx/sites-available/agent-remote-$NAME"
sed -e "s|@NAME@|$NAME|g" \
    -e "s|@SERVER_NAME@|$SERVER_NAME|g" \
    -e "s|@FRONT_PORT@|$FRONT_PORT|g" \
    -e "s|@HUB_PORT@|$HUB_PORT|g" \
    -e "s|@TLS_CERT@|$TLS_DIR/fullchain.pem|g" \
    -e "s|@TLS_KEY@|$TLS_DIR/privkey.pem|g" \
    "$DEPLOY_DIR/nginx-instance.conf.template" > "$SITE"
chmod 0644 "$SITE"
ln -sfn "$SITE" "/etc/nginx/sites-enabled/agent-remote-$NAME"
if nginx -t 2>/dev/null; then
	systemctl reload nginx
	say "nginx       $SERVER_NAME:$FRONT_PORT -> 127.0.0.1:$HUB_PORT (reloaded)"
else
	echo "hub-setup: nginx -t failed; the block was written but nginx was NOT reloaded" >&2
	nginx -t || true
	exit 1
fi

# ── 6. The systemd instance ──────────────────────────────────────────────────
systemctl enable "agent-remote@$NAME" >/dev/null 2>&1
if $START; then
	systemctl restart "agent-remote@$NAME"
	sleep 3
	state="$(systemctl is-active "agent-remote@$NAME" || true)"
	say "systemd     agent-remote@$NAME enabled, $state"
	if [[ "$state" != "active" ]]; then
		echo
		journalctl -u "agent-remote@$NAME" -n 25 --no-pager >&2 || true
		exit 1
	fi
else
	say "systemd     agent-remote@$NAME enabled, not started (--no-start)"
fi

# ── 7. Pairing, and the one step that cannot be automated ────────────────────
# During enrolment the colleague authorises this key on their own account
# moments from now, so telling them to do it by hand is worse than saying
# nothing: it reads as a step they have missed.
if ! $FOR_ENROLMENT && ! $PI_ONLY; then
echo
echo "── $NAME can reach the cluster once this key is authorised ─────────────"
echo
echo "  On $CLUSTER_HOST as $CLUSTER_USER, append to ~/.ssh/authorized_keys:"
echo
sed 's/^/    /' "$KEY.pub"
echo

if as_user ssh -o BatchMode=yes -o ConnectTimeout=10 "$CLUSTER_ALIAS" 'id -un' >/dev/null 2>&1; then
	say "cluster     ssh $CLUSTER_ALIAS already works as $(as_user ssh -o BatchMode=yes "$CLUSTER_ALIAS" 'id -un' 2>/dev/null)"
	echo
	echo "  Then deploy the cluster-side pieces AS THIS USER — runner.py and the"
	echo "  codex adapter go under their own home, not the owner's:"
	echo
	echo "    sudo -u $NAME -H bash -lc 'cd /opt/agent-remote/app && ./scripts/deploy-cluster.sh $CLUSTER_ALIAS --partition $PARTITION'"
else
	say "cluster     ssh $CLUSTER_ALIAS does not work yet — authorise the key above"
fi
fi

echo
echo "── Pairing ──────────────────────────────────────────────────────────────"
if $PI_ONLY; then
	say "Pi          open Settings → Pi accounts to sign in; Hosts → Add Host connects your clusters"
fi
# cd / first: sudo/runuser inherits the caller's directory, and root's own is
# unreadable to this account — the failure reads as "Permission denied" rather
# than as anything to do with directories.
cd /
as_user /opt/agent-remote/node/bin/node \
	/opt/agent-remote/app/packages/hub/dist/index.js --print-token || true
echo
