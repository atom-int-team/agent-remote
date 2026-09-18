#!/bin/sh
# Install the shared program as administrator; users sign in through their hubs.
set -eu
exec /usr/bin/python3 "$(dirname "$0")/install-pi-shared.py" "$@"
