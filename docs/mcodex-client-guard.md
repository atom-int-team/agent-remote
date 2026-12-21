# Private Codex client admission guard

`cluster/mcodex-client-guard.py` is the private `~/.local/bin/codex` entrypoint.
On compute nodes it chooses the node from the actual hostname (checking
`MCODEX_NODES` if set, skipping `MCODEX_LOGIN_HOST`, and otherwise guarding
whenever `~/.codex/nodes/<node>` exists) and resolves the
login home before opening `~/.codex/nodes/<node>/.handoff-clients.lock`. It holds a
shared nonblocking flock for the entire normal client subprocess lifetime and
refuses admission while `.handoff-maintenance.json` exists. Both files and the
node home must be private, owned, and free of symlinks. The child does not inherit
the lock descriptor, so a detached managed daemon cannot retain it indefinitely.
The maintenance worker separately proves daemon idleness before stopping it.

Private installation example (operator action; never run against the canonical
shared launcher). First stop old terminal clients and retire old allocations.
Stage the repository guard at `/private/stage/mcodex-client-guard.py` and use:

```sh
python3 - <<'PY'
import hashlib
import os
from pathlib import Path
import shutil
import stat

root = Path.home().resolve() / '.local/bin'
original = root / 'codex'
backup = root / 'codex-without-handoff-guard'
source = Path('/private/stage/mcodex-client-guard.py')
# Refuse replacement of an already installed guard or an existing backup.
assert not backup.exists() and not backup.is_symlink()
assert original.is_file() and not original.is_symlink()
assert original.stat().st_uid == os.getuid()
assert original.stat().st_nlink == 1, 'refuse a shared/hardlinked original'
assert b'MCODEX_HANDOFF_GUARD_V1 = True' in source.read_bytes()
# Copy the original so its contents and executable behavior are preserved.
shutil.copyfile(original, backup)
backup.chmod(0o700)
staged = root / '.codex-handoff-guard.install'
fd = os.open(staged, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o700)
with os.fdopen(fd, 'wb') as out:
    out.write(source.read_bytes())
    out.flush()
    os.fsync(out.fileno())
os.replace(staged, original)
print('Installed MCODEX_HANDOFF_GUARD_V1 sha256=' + hashlib.sha256(original.read_bytes()).hexdigest())
PY
```

Installation is incomplete until **fresh allocations** start with the guarded
entrypoint and `MCODEX_HANDOFF_ENABLED=1` in the batch environment. The allocation service must attest the installed guard hash, node,
and job identity at startup, and the worker must validate that attestation against
the current allocation before enabling live daemon pauses. Merely finding the
marker in a wrapper installed during an older allocation is insufficient proof.
The worker uses `codex-without-handoff-guard` for its own daemon inspection and
restart while holding the exclusive fence; invoking the guarded entrypoint from
maintenance would reject its own operation. The source marker and matching file
hash identify the installed guard; neither authorizes bypassing it for normal
terminal sessions.

Verify locally with `python3 test/mcodex-client-guard.py`. No live installation is
performed by that test.
