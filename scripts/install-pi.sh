#!/usr/bin/env bash
# Add hub-side Pi to your existing personal hub; run as yourself, without sudo.
set -euo pipefail
# Prefer the distro Python: some conda builds omit the Linux pidfd APIs used
# for safe self-restarts even when their Python version is recent enough.
pi_python="$(command -v python3)"
if [[ -x /usr/bin/python3 ]] && /usr/bin/python3 -c 'import sys; sys.exit(sys.version_info < (3, 9))'; then
    pi_python=/usr/bin/python3
fi
exec "$pi_python" "$(dirname "${BASH_SOURCE[0]}")/install-pi.py" "$@"
