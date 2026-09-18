#!/usr/bin/env bash
# Register a cluster so the hub — and an agent running on it — can reach it.
#
#   ./scripts/add-host.sh mycluster                  # paste an SSH config block
#   ./scripts/add-host.sh mycluster --host login.example.edu --user alice
#   ./scripts/add-host.sh mycluster --verify         # re-check access; trusts no new host key
#
# This is the CHEAP half of "add host". It makes a machine REACHABLE: an alias
# in ~/.ssh/config, a pinned host key, and a working key-based login. It does
# NOT write a [hosts.*] runner block. The web app reads its registration record
# and offers reachable targets to Pi on the VPS. No agent is installed on the
# far side; giving it a native runner remains a separate step.
#
# Everything it writes is delimited and recorded under ~/.agent-remote/hosts/,
# so a registration can be found and undone later.
#
# Run it AS THE HUB USER, on the machine the hub runs on. Not root, no sudo:
# the point of the check in step 3 is that it exercises the same account, the
# same keys and the same network position the hub itself will use. Running it
# somewhere else reproduces exactly the failure docs/design/installer.md describes,
# where every step reports success and the hub still cannot connect.

set -uo pipefail

ALIAS=""
HOSTNAME_ARG=""
USER_ARG=""
PORT_ARG=""
JUMP_ARG=""
IDENTITY=""
VERIFY_ONLY=0
ASSUME_YES=0
NO_COPY_ID=0
SSH_HOME_ARG=""
CONFIG_FILE=""

usage() {
	cat <<'EOF'
usage: add-host.sh <alias> [options]

  <alias>              name you will use: `ssh <alias>`, and what a [hosts.*]
                       block would later point at

Describing the host — omit all of these to paste an SSH config block instead:
  --host HOSTNAME      the login node
  --user USER          your account on it
  --port PORT          default 22
  --jump ALIAS|SPEC    ProxyJump, for a cluster behind a bastion
  --identity PATH      key to use (default ~/.ssh/id_agent_remote, generated
                       once and reused for every cluster)
  --config-file PATH   read a pasted Host block from a file (web UI transport)

  --verify             run only the final reachability check, and update the
                       record. This is how a registration left PENDING — while
                       you wait on a site key portal — is completed.
  --yes                do not prompt; accept a scanned host key unverified and
                       skip ssh-copy-id. For automation only: it turns
                       trust-on-first-use into trust-on-nobody.
  --no-copy-id         never offer ssh-copy-id; print the public key instead.
  --ssh-home DIR       treat DIR as the home directory holding .ssh. Only for
                       tests and for an account whose $HOME is not its passwd
                       home; OpenSSH reads the passwd one, so overriding this
                       wrongly writes a config ssh will never read.

Exit codes: 0 reachable · 3 registered but PENDING · 2 usage · 1 error
EOF
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--host)     HOSTNAME_ARG="$2"; shift 2 ;;
		--user)     USER_ARG="$2";     shift 2 ;;
		--port)     PORT_ARG="$2";     shift 2 ;;
		--jump)     JUMP_ARG="$2";     shift 2 ;;
		--identity) IDENTITY="$2";     shift 2 ;;
		--config-file) CONFIG_FILE="$2"; shift 2 ;;
		--verify)   VERIFY_ONLY=1;     shift ;;
		--yes)      ASSUME_YES=1;      shift ;;
		--no-copy-id) NO_COPY_ID=1;    shift ;;
		--ssh-home) SSH_HOME_ARG="$2"; shift 2 ;;
		-h|--help)  usage; exit 0 ;;
		-*)         echo "unknown option: $1" >&2; usage >&2; exit 2 ;;
		*)
			if [[ -z "$ALIAS" ]]; then ALIAS="$1"; shift
			else echo "unexpected arg: $1" >&2; exit 2; fi ;;
	esac
done

[[ -n "$ALIAS" ]] || { usage >&2; exit 2; }

# An alias goes into a config file and onto an ssh command line. Anything but
# this character set is either a quoting problem or a pattern that would match
# hosts the user did not mean.
if [[ ! "$ALIAS" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]]; then
	echo "alias must match [A-Za-z0-9._-]+ (got '$ALIAS')" >&2
	exit 2
fi

# OpenSSH finds ~/.ssh/config through the PASSWD DATABASE, not $HOME. Where the
# two differ — a service with HOME set elsewhere, a test harness, `sudo` without
# -H — writing to $HOME produces a config ssh will never read, and the symptom
# is this script reporting success while every later `ssh <alias>` ignores the
# alias entirely. Write where ssh reads.
PASSWD_HOME="$(getent passwd "$(id -un)" 2>/dev/null | cut -d: -f6)"
SSH_HOME="${SSH_HOME_ARG:-${PASSWD_HOME:-$HOME}}"

SSH_DIR="$SSH_HOME/.ssh"
SSH_CONFIG="$SSH_DIR/config"
KNOWN_HOSTS="$SSH_DIR/known_hosts"
STATE_DIR="${AGENT_REMOTE_STATE_DIR:-$SSH_HOME/.agent-remote}/hosts"
RECORD="$STATE_DIR/$ALIAS.json"
IDENTITY="${IDENTITY:-$SSH_DIR/id_agent_remote}"
NOW="$(date -u +%Y-%m-%dT%H:%M:%SZ)"

ok()   { printf '  \033[32mOK\033[0m    %s\n' "$*"; }
bad()  { printf '  \033[31mFAIL\033[0m  %s\n' "$*"; }
warn() { printf '  \033[33mNOTE\033[0m  %s\n' "$*"; }
info() { printf '        %s\n' "$*"; }
step() { printf '\n%s\n' "$*"; }

# A prompt that is safe to run with no tty: --yes and non-interactive both
# answer for themselves rather than blocking a script forever.
confirm() {
	local prompt="$1" reply
	if [[ "$ASSUME_YES" -eq 1 ]]; then return 0; fi
	if [[ ! -t 0 ]]; then return 1; fi
	read -r -p "$prompt [y/N] " reply
	printf '\n'
	[[ "$reply" == "y" || "$reply" == "Y" ]]
}

# One key per hub, reused across clusters. Per-cluster keys are better for blast
# radius, but they multiply the "paste this into the site portal" step, which is
# the step users actually abandon. A user who wants one per cluster names it with
# IdentityFile in the block they paste, and this script leaves it alone.
#
# Generate only after trying existing credentials; an SSH agent may already
# provide access without this file.
ensure_identity() {
	[[ -f "$IDENTITY" ]] && return 0
	ssh-keygen -q -t ed25519 -N "" -C "agent-remote-$(id -un)@$(hostname -s)" -f "$IDENTITY" || return 1
	note_wrote "$IDENTITY"
	note_wrote "$IDENTITY.pub"
	ok "generated $IDENTITY"
}

mkdir -p "$SSH_DIR" && chmod 700 "$SSH_DIR"
exec 9>"$SSH_DIR/.agent-remote-hosts.lock" || exit 1
if ! flock -n 9; then
	bad "another host setup or removal is running; finish or cancel it first"
	exit 1
fi
mkdir -p "$STATE_DIR" && chmod 700 "$STATE_DIR"
[[ -f "$SSH_CONFIG" ]]  || install -m 600 /dev/null "$SSH_CONFIG"
[[ -f "$KNOWN_HOSTS" ]] || install -m 644 /dev/null "$KNOWN_HOSTS"

# Every ssh below reads exactly the two files this script writes. With the
# default SSH_HOME those are the default paths, so this is not a behaviour
# change — it is what makes "what I wrote" and "what I then tested" provably the
# same files, rather than two lookups that agree until they do not.
SSH_BASE=(-F "$SSH_CONFIG" -o "UserKnownHostsFile=$KNOWN_HOSTS")

printf 'agent-remote add-host\n'
printf 'alias=%s user=%s hub=%s date=%s\n' "$ALIAS" "$(id -un)" "$(hostname -s)" "$NOW"

if [[ -z "$SSH_HOME_ARG" && -n "$PASSWD_HOME" && "$PASSWD_HOME" != "$HOME" ]]; then
	warn "\$HOME is $HOME but your passwd home is $PASSWD_HOME"
	info "using $PASSWD_HOME, because that is where OpenSSH looks"
fi

# ── The alias, as OpenSSH resolves it ─────────────────────────────────────────
# `ssh -G` is the only honest answer to "is this alias already configured?".
# Grepping for `Host <alias>` misses Include directives, wildcard patterns and
# per-Match blocks, all of which are common in a config a site handed out.
resolved_host() { ssh "${SSH_BASE[@]}" -G "$1" 2>/dev/null | sed -n 's/^hostname //p' | head -n 1; }
resolved_port() { ssh "${SSH_BASE[@]}" -G "$1" 2>/dev/null | sed -n 's/^port //p'     | head -n 1; }
resolved_user() { ssh "${SSH_BASE[@]}" -G "$1" 2>/dev/null | sed -n 's/^user //p'     | head -n 1; }
kh_target() {
	local host port
	host="$(resolved_host "$ALIAS")"; port="$(resolved_port "$ALIAS")"
	if [[ "$port" == "22" ]]; then printf '%s' "$host"; else printf '[%s]:%s' "$host" "$port"; fi
}

# The key this alias logs in with. A Host block that names IdentityFile has made
# its choice. One that names none gets OpenSSH's whole default list from -G, and
# the first entry of that list (id_rsa) is not a choice: generating an ED25519
# key under that name would only mislead. Use a default key that exists, or else
# the ED25519 default, which OpenSSH tries with no configuration at all.
pick_identity() {
	local resolved defaults path
	resolved="$(ssh "${SSH_BASE[@]}" -G "$ALIAS" 2>/dev/null | sed -n 's/^identityfile //p')"
	[[ -n "$resolved" ]] || return 0
	defaults="$(ssh -F /dev/null -G agent-remote-default-identities 2>/dev/null | sed -n 's/^identityfile //p')"
	if [[ "$resolved" != "$defaults" ]]; then
		path="$(printf '%s\n' "$resolved" | head -n 1)"
		IDENTITY="${path/#\~/$SSH_HOME}"
		return 0
	fi
	while IFS= read -r path; do
		if [[ -f "${path/#\~/$SSH_HOME}" ]]; then IDENTITY="${path/#\~/$SSH_HOME}"; return 0; fi
	done <<< "$resolved"
	IDENTITY="$SSH_DIR/id_ed25519"
}

# A same-name hostname needs a registration record or an explicit Host block
# to distinguish it from an unknown alias.
alias_is_configured() {
	local h; h="$(resolved_host "$ALIAS")"
	[[ -n "$h" ]] || return 1
	if [[ "$h" != "$ALIAS" ]] || grep -qiE "^[[:space:]]*Host[[:space:]]+$ALIAS[[:space:]]*$" "$SSH_CONFIG"; then return 0; fi
	[[ -f "$RECORD" ]] || return 1
	python3 - "$RECORD" <<'PY'
import json, sys
try:
    with open(sys.argv[1]) as f: record = json.load(f)
    sys.exit(0 if record.get('status') in ('pending', 'reachable', 'error') else 1)
except (OSError, ValueError): sys.exit(1)
PY
}

write_record() {
	local status="$1" detail="$2"
	# A later run — --verify in particular — writes nothing, and must not
	# therefore claim nothing was ever written. The undo trail is the whole point
	# of the record, and it belongs to the registration, not to this invocation.
	python3 - "$RECORD" "$ALIAS" "$status" "$detail" "$(resolved_host "$ALIAS")" "$(resolved_port "$ALIAS")" "$(resolved_user "$ALIAS")" "$IDENTITY" "$(id -un)" "$SSH_CONFIG" "${WROTE[@]}" <<'PY'
import datetime, json, os, sys
path, alias, status, detail, host, port, user, identity, owner, config = sys.argv[1:11]
added = sys.argv[11:]
try:
    with open(path) as f: previous = json.load(f)
except (OSError, ValueError): previous = {}
record = dict(previous, alias=alias, status=status, detail=detail, hostname=host,
              port=port, user=user, identity=identity, hub_user=owner,
              updated=datetime.datetime.now(datetime.timezone.utc).isoformat(),
              wrote=list(dict.fromkeys(previous.get('wrote', []) + added)),
              undo="Remove the delimited block for '%s' from %s, its owned known_hosts entry, and %s. Keep shared identity files." % (alias, config, path))
temp = path + '.tmp.' + str(os.getpid())
fd = os.open(temp, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
with os.fdopen(fd, 'w') as f: json.dump(record, f, indent=2); f.write('\n')
os.replace(temp, path)
PY
}
WROTE=()
note_wrote() { WROTE+=("$1"); }

# Show the exact next step without needing a terminal on the hub. --verify
# only reads the existing .pub file here; it never generates or installs a key.
print_key_instructions() {
	if [[ ! -r "$IDENTITY.pub" ]]; then
		info "No public key file is available at $IDENTITY.pub. Reopen Add Host to prepare a key."
		return
	fi
	python3 - "$ALIAS" "$IDENTITY.pub" "$(dirname "${BASH_SOURCE[0]}")/authorize-key.sh.in" <<'PY'
import pathlib, re, sys
alias, key_file, template_file = sys.argv[1:]
key = pathlib.Path(key_file).read_text().strip()
parts = re.fullmatch(r'(ssh-[\w-]+|ecdsa-[\w@.-]+|sk-[\w@.-]+)[ \t]+([A-Za-z0-9+/]+={0,3})(?:[ \t]+[^\r\n]*)?', key)
if not parts or re.search(r'[\x00-\x08\x0a-\x1f\x7f]', key):
    print('The .pub file does not contain a single OpenSSH public key; check it before registering access.')
    sys.exit(1)
quote = lambda value: "'" + value.replace("'", "'\"'\"'") + "'"
values = {'__AR_ALIAS__': alias, '__AR_PUBLIC_KEY__': key, '__AR_KEY_BLOB__': parts[2], '__AR_KEY_TYPE__': parts[1]}
command = re.sub(r'__AR_(?:ALIAS|PUBLIC_KEY|KEY_BLOB|KEY_TYPE)__', lambda m: quote(values[m[0]]), pathlib.Path(template_file).read_text()).strip()
print('\nPublic key for the cluster portal or administrator:\n\n' + key)
print('\nAlready have SSH access from your own computer? Run this entire block in its Bash/zsh terminal.')
print('It uses that computer\'s existing ssh %s login; if its alias differs, replace the alias below.' % alias)
print('It appends the public key, preserves existing entries and skips an already-registered key.\n')
print(command)
print('\nThen click Check connection in Add Host, or run on the hub:')
print('    ./scripts/add-host.sh %s --verify' % alias)
PY
}

# ── Step 4 on its own ─────────────────────────────────────────────────────────
# Completing a PENDING registration must not re-do steps 0-3: the block is
# written, the key exists, and the only open question is whether the far side
# has accepted it yet.
VERIFY_FAILURE=""
VERIFY_DETAIL=""
verify() {
	step "Reachability"
	local out code
	VERIFY_FAILURE=""
	VERIFY_DETAIL=""
	# Never over a multiplexed connection. The block this script writes turns
	# ControlPersist on, so a master socket left by an EARLIER successful login
	# will carry this command without authenticating at all — and the check then
	# reports "the key works" for a key the far side may have since removed. The
	# one command whose entire job is to test authentication has to open its own.
	out="$(LC_ALL=C ssh "${SSH_BASE[@]}" -o ControlMaster=no -o ControlPath=none \
	           -o StrictHostKeyChecking=yes \
	           -o BatchMode=yes -o PasswordAuthentication=no \
	           -o KbdInteractiveAuthentication=no -o ConnectTimeout=15 \
	           "$ALIAS" 'echo agent-remote-ok; id -un; uname -s' 2>&1)"
	code=$?
	if [[ $code -eq 0 ]] && printf '%s\n' "$out" | grep -qx 'agent-remote-ok'; then
		ok "ssh $ALIAS works without a password"
		info "remote user: $(printf '%s' "$out" | sed -n 2p)   system: $(printf '%s' "$out" | sed -n 3p)"
		return 0
	fi
	if printf '%s\n' "$out" | grep -qiE 'Connection timed out|Operation timed out|Connection refused|No route to host|Network is unreachable|Could not resolve hostname|Connection reset|Connection closed|kex_exchange_identification|banner exchange'; then
		VERIFY_FAILURE="connection"
		VERIFY_DETAIL="SSH connection failed; key acceptance was not verified. Check network access from the hub, the hostname and port, and any required VPN or jump host."
		bad "could not complete the SSH connection — key acceptance was not verified"
	elif printf '%s\n' "$out" | grep -qiE 'Host key verification failed|REMOTE HOST IDENTIFICATION HAS CHANGED|Offending .* key|host key is known.*strict checking'; then
		VERIFY_FAILURE="host-key"
		if [[ -z "$(ssh-keygen -F "$(kh_target)" -f "$KNOWN_HOSTS" 2>/dev/null | grep -v '^#' || true)" ]]; then
			# Nothing pinned yet. Another check can only fail; setup can resolve it.
			VERIFY_DETAIL="The server's host key is not trusted yet. Use Finish setup in Hosts to compare its fingerprint and trust it."
		else
			VERIFY_DETAIL="SSH server identity could not be verified. Check its fingerprint and the hub's known_hosts entry before retrying."
		fi
		bad "SSH server identity verification failed"
	elif printf '%s\n' "$out" | grep -qiE 'Permission denied \([^)]*\)'; then
		VERIFY_FAILURE="authentication"
		VERIFY_DETAIL="The available SSH credentials did not complete login. Check key registration, the hub's SSH agent and account access restrictions."
		bad "the SSH server did not accept the available credentials"
	else
		VERIFY_FAILURE="verification"
		VERIFY_DETAIL="SSH verification did not complete. Review the SSH output before changing keys."
		bad "SSH verification did not complete"
	fi
	printf '%s\n' "$out" | sed 's/^/        /'
	return 1
}

finish_failed_verification() {
	if [[ "$VERIFY_FAILURE" == "authentication" ]]; then
		write_record "pending" "$VERIFY_DETAIL"
		step "PENDING — SSH access needs attention."
		info "$VERIFY_DETAIL"
		print_key_instructions
		exit 3
	fi
	write_record "error" "$VERIFY_DETAIL"
	step "SSH connection needs attention."
	info "$VERIFY_DETAIL"
	info "Installing another key cannot resolve this failure. Fix the connection and check again."
	exit 1
}

if [[ "$VERIFY_ONLY" -eq 1 ]]; then
	pick_identity
	if ! alias_is_configured; then
		bad "no such alias '$ALIAS' — register it first, without --verify"
		exit 1
	fi
	write_record "pending" "connection check in progress"
	if verify; then
		write_record "reachable" "verified by --verify"
		step "Reachable."
		info "recorded in $RECORD"
		exit 0
	fi
	finish_failed_verification
fi

# ── 1. The alias ──────────────────────────────────────────────────────────────
step "1. SSH config"

if alias_is_configured; then
	ok "alias '$ALIAS' is already configured — leaving it alone"
	info "$(resolved_user "$ALIAS")@$(resolved_host "$ALIAS"):$(resolved_port "$ALIAS")"
else
	BLOCK=""
	if [[ -n "$HOSTNAME_ARG" ]]; then
		# Form mode. Build the block, and include the multiplexing settings: an
		# agent driving this cluster over ssh pays a full TCP and auth handshake
		# per command without them, which is the difference between a shim that
		# feels local and one that feels like a network.
		BLOCK="Host $ALIAS
    Hostname $HOSTNAME_ARG${USER_ARG:+
    User $USER_ARG}${PORT_ARG:+
    Port $PORT_ARG}${JUMP_ARG:+
    ProxyJump $JUMP_ARG}
    IdentityFile $IDENTITY
    ServerAliveInterval 30
    ServerAliveCountMax 3
    ControlMaster auto
    ControlPath ~/.ssh/cm-%r@%h:%p
    ControlPersist 10m"
	else
		# Paste mode. A pasted block beats a form because it is the format sites
		# publish: ProxyJump chains, non-standard ports, per-site IdentityFile
		# and Match rules all arrive correct without a field being designed for
		# each one.
		if [[ -n "$CONFIG_FILE" ]]; then
			BLOCK="$(cat -- "$CONFIG_FILE")"
		elif [[ ! -t 0 ]]; then
			BLOCK="$(cat)"
		else
			printf '\nPaste the SSH config block for this cluster, then Ctrl-D.\n'
			printf 'Your site probably publishes one. A minimal example:\n\n'
			printf '    Host %s\n        Hostname login.cluster.example.edu\n        User your-account\n\n' "$ALIAS"
			BLOCK="$(cat)"
		fi
		[[ -n "$(printf '%s' "$BLOCK" | tr -d '[:space:]')" ]] || { bad "nothing pasted"; exit 2; }
		if ! printf '%s\n' "$BLOCK" | grep -qiE "^[[:space:]]*Host[[:space:]]+.*\b${ALIAS}\b"; then
			bad "the pasted block has no 'Host $ALIAS' line"
			info "the alias you register and the one in the block must match"
			exit 2
		fi
		# Give it our key only if the block did not name one. A site block that
		# specifies IdentityFile knows something we do not.
		if ! printf '%s\n' "$BLOCK" | grep -qiE "^[[:space:]]*IdentityFile[[:space:]]"; then
			BLOCK="$BLOCK
    IdentityFile $IDENTITY"
		fi
		if ! printf '%s\n' "$BLOCK" | grep -qiE "^[[:space:]]*ControlMaster[[:space:]]"; then
			BLOCK="$BLOCK
    ControlMaster auto
    ControlPath ~/.ssh/cm-%r@%h:%p
    ControlPersist 10m"
		fi
	fi
	# Check the combined configuration before touching the user's file.
	CHECK_CONFIG="$(mktemp "$SSH_DIR/.agent-remote-check.XXXXXX")"
	{ cat "$SSH_CONFIG"; printf '\n%s\n' "$BLOCK"; } > "$CHECK_CONFIG"
	if ! ssh -F "$CHECK_CONFIG" -G "$ALIAS" >/dev/null; then
		rm -f "$CHECK_CONFIG"
		bad "invalid SSH config — nothing appended"
		exit 2
	fi
	rm -f "$CHECK_CONFIG"

	printf '\nThis will be APPENDED to %s:\n\n' "$SSH_CONFIG"
	printf '%s\n' "$BLOCK" | sed 's/^/    /'
	printf '\n'
	if ! confirm "Append it?"; then
		bad "declined — nothing was written"
		exit 1
	fi

	# Append only, never rewrite: this file is the user's, and it is the host
	# registry. The delimiters are what makes the undo in the record possible.
	{
		printf '\n# >>> agent-remote add-host %s (%s) >>>\n' "$ALIAS" "$NOW"
		printf '%s\n' "$BLOCK"
		printf '# <<< agent-remote add-host %s <<<\n' "$ALIAS"
	} >> "$SSH_CONFIG"
	chmod 600 "$SSH_CONFIG"
	note_wrote "$SSH_CONFIG"
	ok "appended Host $ALIAS to $SSH_CONFIG"

	if ! alias_is_configured; then
		bad "OpenSSH still does not resolve '$ALIAS' — the block may be malformed"
		info "check with: ssh -G $ALIAS"
		write_record "error" "alias does not resolve after writing"
		exit 1
	fi
	write_record "pending" "SSH config registered; host key and access checks pending"
fi

pick_identity

TARGET_HOST="$(resolved_host "$ALIAS")"
TARGET_PORT="$(resolved_port "$ALIAS")"
KH_TARGET="$TARGET_HOST"
[[ "$TARGET_PORT" == "22" ]] || KH_TARGET="[$TARGET_HOST]:$TARGET_PORT"

# ── 2. The host key ───────────────────────────────────────────────────────────
# This comes before any authentication attempt because the hub runs every ssh
# with BatchMode=yes (packages/hub/src/ssh.ts). With no known_hosts entry that
# is not a prompt, it is an immediate "Host key verification failed" — so an
# unpinned key does not degrade the experience, it removes it.
step "2. Host key"

kh_keys() { ssh-keygen -F "$KH_TARGET" -f "$KNOWN_HOSTS" 2>/dev/null | grep -v '^#' || true; }

if [[ -n "$(kh_keys)" ]]; then
	ok "$KH_TARGET is already in $KNOWN_HOSTS"
else
	JUMP_RESOLVED="$(ssh "${SSH_BASE[@]}" -G "$ALIAS" 2>/dev/null | sed -n 's/^proxyjump //p')"
	if [[ -n "$JUMP_RESOLVED" && "$JUMP_RESOLVED" != "none" ]]; then
		# Let OpenSSH traverse the bastion and present the target fingerprint.
		# Direct keyscan cannot reach a cluster hidden behind ProxyJump.
		info "Connecting through $JUMP_RESOLVED. Compare each fingerprint with your site's published key before answering yes."
		ssh "${SSH_BASE[@]}" -o BatchMode=no -o StrictHostKeyChecking=ask -o ControlMaster=no -o ControlPath=none \
			-o PasswordAuthentication=no -o KbdInteractiveAuthentication=no -o ConnectTimeout=15 "$ALIAS" true
		if [[ -z "$(kh_keys)" ]]; then
			write_record "pending" "host key not confirmed through jump host"
			exit 3
		fi
		note_wrote "$KNOWN_HOSTS"
		SCANNED=""
	else
		SCANNED="$(ssh-keyscan -T 10 ${TARGET_PORT:+-p "$TARGET_PORT"} "$TARGET_HOST" 2>/dev/null | grep -v '^#' || true)"
	fi
	if [[ -n "$(kh_keys)" ]]; then
		ok "host key pinned through jump host"
	else
	if [[ -z "$SCANNED" ]]; then
		bad "could not reach $KH_TARGET to fetch a host key"
		info "every ssh to this alias will fail with 'Host key verification failed'"
		info "check the hostname, the port, and whether you need --jump"
		write_record "error" "Cannot reach the SSH server to read its host key. Authentication has not been checked."
		exit 1
	fi
	printf '\n  The host presented these keys:\n\n'
	printf '%s\n' "$SCANNED" | ssh-keygen -lf - 2>/dev/null | sed 's/^/      /'
	printf '\n'
	info "Compare that fingerprint against what your site publishes. This is the"
	info "one moment where checking costs you a minute and not checking is a"
	info "credential handed to whoever answered."
	printf '\n'
	if confirm "Does the fingerprint match?"; then
		printf '%s\n' "$SCANNED" >> "$KNOWN_HOSTS"
		note_wrote "$KNOWN_HOSTS"
		if [[ "$ASSUME_YES" -eq 1 ]]; then
			warn "pinned $KH_TARGET UNVERIFIED (--yes)"
		else
			ok "pinned $KH_TARGET in $KNOWN_HOSTS"
		fi
	else
		bad "not pinned — nothing further can run"
		info "resolve the mismatch with your site, then re-run this script"
		write_record "pending" "host key not confirmed"
		exit 3
	fi
	fi
fi

# ── 3. Access ─────────────────────────────────────────────────────────────────
step "3. Access"

if verify; then
	write_record "reachable" "existing credentials already worked"
	step "Reachable. Nothing was provisioned."
	info "an agent on this hub can now use: ssh $ALIAS <command>"
	info "recorded in $RECORD"
	exit 0
fi

# A TCP timeout says nothing about authorized_keys. Provisioning is relevant
# only after the SSH server actually rejected the available credentials.
[[ "$VERIFY_FAILURE" == "authentication" ]] || finish_failed_verification

info "The available credentials did not complete login. Your public key may"
info "already be registered; an unavailable SSH agent or account restrictions"
info "can also prevent access."

ensure_identity || { bad "could not generate $IDENTITY"; write_record "error" "keygen failed"; exit 1; }

if [[ ! -f "$IDENTITY.pub" ]]; then
	ssh-keygen -y -f "$IDENTITY" > "$IDENTITY.pub" || { bad "could not read public key"; exit 1; }
	note_wrote "$IDENTITY.pub"
fi
write_record "pending" "public key ready; waiting for cluster access"

INSTALLED=0

if [[ "$NO_COPY_ID" -eq 0 && "$ASSUME_YES" -eq 0 && -t 0 ]] && command -v ssh-copy-id >/dev/null 2>&1; then
	printf '\n'
	info "ssh-copy-id can install it now over a password or OTP login. The prompt"
	info "comes from your cluster; nothing you type is stored by this script."
	info "If your cluster accepts keys only, answer no to display the public key"
	info "for its portal or administrator. A password is not required for that path."
	printf '\n'
	if confirm "Try ssh-copy-id?"; then
		# BatchMode must be OFF here, and only here: the whole point is the
		# interactive prompt. ssh-copy-id APPENDS — never scp a key over
		# authorized_keys, which replaces the file and locks out every other key
		# on it, possibly including the one you are logged in with.
		if ssh-copy-id -i "$IDENTITY.pub" "${SSH_BASE[@]}" \
		               -o BatchMode=no -o StrictHostKeyChecking=yes -o ControlMaster=no -o ControlPath=none \
		               -o ConnectTimeout=15 -o ConnectionAttempts=1 \
		               -o PreferredAuthentications=password,keyboard-interactive "$ALIAS"; then
			INSTALLED=1
			note_wrote "$ALIAS:~/.ssh/authorized_keys"
			ok "key installed via ssh-copy-id"
		else
			warn "ssh-copy-id did not succeed — falling back to the manual path"
		fi
	fi
fi

if [[ "$INSTALLED" -eq 0 ]]; then
	print_key_instructions
fi

# ── 4. Verify ─────────────────────────────────────────────────────────────────
if [[ "$INSTALLED" -eq 1 ]]; then
	if verify; then
		write_record "reachable" "key provisioned and verified"
		step "Reachable."
		info "an agent on this hub can now use: ssh $ALIAS <command>"
		info "recorded in $RECORD"
		exit 0
	fi
	finish_failed_verification
fi

write_record "pending" "Public key available for registration; working SSH access has not been verified."
step "PENDING — registered, not yet reachable."
info "Register the public key through your site's portal or administrator."
info "If it is already registered, check account restrictions and whether the"
info "hub can use the matching private key. Check access again with:"
info "    ./scripts/add-host.sh $ALIAS --verify"
info "recorded in $RECORD"
exit 3
