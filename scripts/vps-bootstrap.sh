#!/usr/bin/env bash
# Prepare a VPS to host one hub per person. Run ONCE, as root, before the first
# scripts/hub-setup.sh. Re-running is safe.
#
# What it establishes, and why each piece exists — docs/multi-user.md has the
# argument, this is the mechanism:
#
#   /opt/agent-remote/node   a Node runtime every unix user can execute. Homes
#                            are 0750 here, so the owner's ~/.local/node is not
#                            reachable by anybody else.
#   /opt/agent-remote/app    the built tree, root-owned and world-readable. One
#                            copy, so a colleague runs the hub without being
#                            able to edit it.
#   /etc/agent-remote/tls    certificates, writable by the acme.sh owner and
#                            read by nginx. Out of $HOME so that tightening a
#                            home directory cannot take TLS down.
#   agent-remote@.service    the per-person unit template.
#   nginx on the front port  the only process facing the network.
#
# It does NOT create any person's account: that is scripts/hub-setup.sh.

set -euo pipefail

SCRIPT_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
REPO_DIR="$(cd -- "$SCRIPT_DIR/.." && pwd)"
DEPLOY_DIR="$REPO_DIR/deploy/vps"

OWNER="${AGENT_REMOTE_OWNER:-${SUDO_USER:-}}"
FRONT_PORT="${AGENT_REMOTE_FRONT_PORT:-8443}"
NODE_SOURCE=""

usage() {
	cat <<'EOF'
Usage: sudo scripts/vps-bootstrap.sh [options]

Options:
  --owner USER       unix user who owns the checkout and runs acme.sh
                     (default: the user who invoked sudo)
  --front-port PORT  public TLS port nginx listens on (default: 8443)
  --node PATH        Node >=20 installation to publish to /opt/agent-remote/node
                     (default: ~OWNER/.local/node, else the node on $PATH)
  -h, --help         show this help

Environment equivalents: AGENT_REMOTE_OWNER, AGENT_REMOTE_FRONT_PORT.
EOF
}

while (($#)); do
	case "$1" in
		--owner)      OWNER="${2:?--owner needs a value}"; shift 2 ;;
		--front-port) FRONT_PORT="${2:?--front-port needs a value}"; shift 2 ;;
		--node)       NODE_SOURCE="${2:?--node needs a value}"; shift 2 ;;
		-h|--help)    usage; exit 0 ;;
		*) echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
	esac
done

[[ $EUID -eq 0 ]] || { echo "vps-bootstrap: must run as root (try: sudo $0)" >&2; exit 1; }
[[ -n "$OWNER" && "$OWNER" != root ]] || {
	echo "vps-bootstrap: pass --owner USER — the unprivileged account that owns this checkout" >&2
	exit 1
}
id -u "$OWNER" >/dev/null 2>&1 || { echo "vps-bootstrap: no such user: $OWNER" >&2; exit 1; }
[[ "$FRONT_PORT" =~ ^[0-9]+$ && FRONT_PORT -ge 1 && FRONT_PORT -le 65535 ]] || {
	echo "vps-bootstrap: --front-port must be a port number" >&2; exit 1
}
command -v nginx >/dev/null || { echo "vps-bootstrap: nginx is not installed" >&2; exit 1; }
command -v rsync >/dev/null || { echo "vps-bootstrap: rsync is not installed" >&2; exit 1; }

OWNER_HOME="$(getent passwd "$OWNER" | cut -d: -f6)"
say() { printf '  %s\n' "$*"; }

echo
echo "agent-remote VPS bootstrap — owner $OWNER, front port $FRONT_PORT"
echo

# ── 1. A Node runtime everyone can execute ───────────────────────────────────
if [[ -z "$NODE_SOURCE" ]]; then
	if [[ -x "$OWNER_HOME/.local/node/bin/node" ]]; then
		NODE_SOURCE="$OWNER_HOME/.local/node"
	elif command -v node >/dev/null; then
		NODE_SOURCE="$(dirname -- "$(dirname -- "$(readlink -f -- "$(command -v node)")")")"
	else
		echo "vps-bootstrap: no Node found; pass --node /path/to/node-vXX" >&2
		exit 1
	fi
fi
[[ -x "$NODE_SOURCE/bin/node" ]] || { echo "vps-bootstrap: $NODE_SOURCE/bin/node is not executable" >&2; exit 1; }

node_major="$("$NODE_SOURCE/bin/node" -p 'process.versions.node.split(".")[0]')"
((node_major >= 20)) || { echo "vps-bootstrap: Node >= 20 is required (found $node_major at $NODE_SOURCE)" >&2; exit 1; }

mkdir -p /opt/agent-remote
rsync --archive --delete -- "$NODE_SOURCE/" /opt/agent-remote/node/
chown -R root:root /opt/agent-remote/node
chmod -R u=rwX,go=rX /opt/agent-remote/node
say "node        /opt/agent-remote/node  ($("$NODE_SOURCE/bin/node" -v), from $NODE_SOURCE)"

# ── 2. The publish helper, and the one sudoers rule that invokes it ──────────
# Created here rather than in step 3: the enrolment files below land in it, and
# on a fresh VPS nothing else has made it yet.
install -d -o root -g root -m 0755 /etc/agent-remote
install -o root -g root -m 0755 "$DEPLOY_DIR/agent-remote-publish" /usr/local/sbin/agent-remote-publish

# Which checkout it publishes: this one. sudo strips the caller's environment,
# so the helper reads the path from here rather than being told at call time.
printf "SOURCE_DIR='%s'\n" "$REPO_DIR" > /etc/agent-remote/publish.conf
chmod 0644 /etc/agent-remote/publish.conf
say "publish     /usr/local/sbin/agent-remote-publish  (publishes $REPO_DIR)"

# visudo -cf on a temporary file first: a malformed drop-in locks sudo out
# entirely, and this box's other route in is a root ssh key.
sudoers_tmp="$(mktemp)"
cat > "$sudoers_tmp" <<EOF
# Lets scripts/sync-vps.sh deploy without general root. Two exact commands:
# publishing the built tree to /opt/agent-remote/app (which restarts the hubs),
# and reloading nginx after acme.sh renews a certificate.
$OWNER ALL=(root) NOPASSWD: /usr/local/sbin/agent-remote-publish
$OWNER ALL=(root) NOPASSWD: /usr/bin/systemctl reload nginx
# Reprinting a pairing QR. This reveals a colleague's token, which is why it is
# the owner's rule and nobody else's — and it grants nothing new, since the
# owner already has root on this machine.
$OWNER ALL=(root) NOPASSWD: /usr/local/sbin/agent-remote-qr, /usr/local/sbin/agent-remote-qr *
# Restarting THIS person's own hub, both spellings systemctl accepts. The hub
# reads config.toml once at startup, so adding a host is not finished until a
# restart — and without this an agent session cannot complete a setup it is
# otherwise fully authorised to do. It grants nothing new: the unit already runs
# as this user. Pinned to their own instance on purpose; a wildcard would let
# one person restart a colleague's hub. Add the same pair per enrolled user who
# should be able to finish their own host setup.
$OWNER ALL=(root) NOPASSWD: /usr/bin/systemctl restart agent-remote@$OWNER.service
$OWNER ALL=(root) NOPASSWD: /usr/bin/systemctl restart agent-remote@$OWNER
EOF
visudo -cf "$sudoers_tmp" >/dev/null
install -o root -g root -m 0440 "$sudoers_tmp" /etc/sudoers.d/agent-remote
rm -f "$sudoers_tmp"
say "sudoers     /etc/sudoers.d/agent-remote  ($OWNER: publish, nginx reload)"

# ── 2b. Self-service enrolment ──────────────────────────────────────────────
# The colleague-facing half of this lives on the cluster and authenticates with
# a key every cluster user can read. It therefore lands on an account whose only
# capability is one sudoers line: a bug in the forced command then costs an
# enrolment, not the machine.
install -o root -g root -m 0755 "$DEPLOY_DIR/agent-remote-qr" /usr/local/sbin/agent-remote-qr
install -o root -g root -m 0755 "$DEPLOY_DIR/agent-remote-enroll" /usr/local/sbin/agent-remote-enroll
install -o root -g root -m 0755 "$DEPLOY_DIR/agent-remote-enroll-token" /usr/local/sbin/agent-remote-enroll-token

if id -u agent-enroll >/dev/null 2>&1; then
	say "enrol user   agent-enroll already exists"
else
	useradd --system --create-home --shell /bin/bash --comment "agent-remote enrolment" agent-enroll
	say "enrol user   created agent-enroll"
fi
ENROLL_HOME="$(getent passwd agent-enroll | cut -d: -f6)"
install -d -o agent-enroll -g agent-enroll -m 0700 "$ENROLL_HOME/.ssh"

sudoers_tmp="$(mktemp)"
cat > "$sudoers_tmp" <<'EOF'
# The enrolment account may run exactly one command, and only as root. It has no
# password, no other sudo rights, and its shell is never reached: the key in its
# authorized_keys carries a forced command.
agent-enroll ALL=(root) NOPASSWD: /usr/local/sbin/agent-remote-enroll
EOF
visudo -cf "$sudoers_tmp" >/dev/null
install -o root -g root -m 0440 "$sudoers_tmp" /etc/sudoers.d/agent-remote-enroll
rm -f "$sudoers_tmp"
say "sudoers     /etc/sudoers.d/agent-remote-enroll  (agent-enroll: enrol only)"

touch /etc/agent-remote/enroll-tokens /etc/agent-remote/.enroll.lock
chown root:root /etc/agent-remote/enroll-tokens /etc/agent-remote/.enroll.lock
chmod 0600 /etc/agent-remote/enroll-tokens
chmod 0644 /etc/agent-remote/.enroll.lock
say "tokens      /etc/agent-remote/enroll-tokens  (empty; mint with agent-remote-enroll-token)"

# ── 3. Certificate directory, owned by whoever runs acme.sh ─────────────────
install -d -o root -g root -m 0755 /etc/agent-remote
install -d -o "$OWNER" -g "$OWNER" -m 0755 /etc/agent-remote/tls
install -d -o "$OWNER" -g "$OWNER" -m 0700 /etc/agent-remote/tls/apex
install -d -o "$OWNER" -g "$OWNER" -m 0700 /etc/agent-remote/tls/wildcard
say "tls         /etc/agent-remote/tls/{apex,wildcard}  (owned by $OWNER)"

# ── 4. The systemd template ─────────────────────────────────────────────────
install -o root -g root -m 0644 "$DEPLOY_DIR/agent-remote@.service" /etc/systemd/system/agent-remote@.service
systemctl daemon-reload
say "systemd     agent-remote@.service"

# ── 5. nginx shared configuration ───────────────────────────────────────────
sed "s/8443 ssl default_server/$FRONT_PORT ssl default_server/g" \
	"$DEPLOY_DIR/nginx-agent-remote.conf" > /etc/nginx/conf.d/agent-remote.conf
chmod 0644 /etc/nginx/conf.d/agent-remote.conf
say "nginx       /etc/nginx/conf.d/agent-remote.conf  (default_server on $FRONT_PORT)"

printf '%s\n' "$FRONT_PORT" > /etc/agent-remote/front-port
say "front port  recorded in /etc/agent-remote/front-port"

# Not reloaded here: the default server references certificates that
# scripts/hub-setup.sh has not been given yet, and nginx refuses to start
# without them. hub-setup runs `nginx -t` and reloads once they exist.
echo
echo "Bootstrap complete. Next:"
echo "  1. Install certificates into /etc/agent-remote/tls/apex and .../wildcard"
echo "     (as $OWNER, e.g. acme.sh --install-cert --reloadcmd 'sudo systemctl reload nginx')"
echo "  2. sudo scripts/hub-setup.sh <name> --apex        # the owner's own hub"
echo "  3. sudo scripts/hub-setup.sh <colleague>          # one per person"
echo "  4. (optional) publish the enrolment key so colleagues can self-serve:"
echo "     see docs/multi-user.md, \"Self-service enrolment\""
echo
