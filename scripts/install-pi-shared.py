#!/usr/bin/env python3
"""Publish a shared Pi release. Never read or copy the administrator's Pi auth."""
import argparse
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import re
import stat
import sys
import tempfile

spec = importlib.util.spec_from_file_location('private_pi', Path(__file__).with_name('install-pi.py'))
installer = importlib.util.module_from_spec(spec)
spec.loader.exec_module(installer)


def trusted_directory(path):
    for entry in [path, *path.parents]:
        if entry.exists() or entry.is_symlink():
            info = entry.lstat()
            if not stat.S_ISDIR(info.st_mode) or info.st_uid != 0 or info.st_mode & 0o022:
                raise ValueError('Shared installation needs root-owned, non-writable directories: %s' % entry)


def make_readable(root):
    # npm's own executable bits are retained; no credentials live in this tree.
    for base, dirs, files in os.walk(root):
        Path(base).chmod(0o755)
        for name in files:
            path = Path(base) / name
            if not path.is_symlink():
                path.chmod(0o755 if path.stat().st_mode & 0o111 else 0o644)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--prefix', type=Path, default=Path('/opt/agent-remote/pi'))
    parser.add_argument('--pi-version', default=installer.PI_VERSION)
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    prefix = args.prefix.absolute()
    if prefix != prefix.resolve():
        raise ValueError('--prefix must be a canonical path without symlinks or .. components.')
    if not re.fullmatch(r'\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?', args.pi_version):
        raise ValueError('--pi-version must be an exact version.')
    if os.getuid() != 0 and not args.dry_run:
        raise ValueError('Run this shared installer as administrator (sudo). For a private install use install-pi.sh.')
    trusted_directory(prefix)
    release = prefix / 'releases' / args.pi_version
    print('Shared Pi %s → %s' % (args.pi_version, release))
    if args.dry_run:
        print('Would install a shared Node runtime and Pi, then atomically publish installation.json. No user credentials/configs are changed.')
        return
    os.umask(0o022)
    prefix.mkdir(parents=True, exist_ok=True, mode=0o755)
    with (prefix / '.install.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        trusted_directory(release)
        release.mkdir(parents=True, exist_ok=True, mode=0o755)
        # npm and Pi probes get a clean, temporary admin HOME, not /root/.pi.
        with tempfile.TemporaryDirectory(prefix='.installer-home-', dir=prefix) as home:
            saved = dict(os.environ)
            try:
                os.environ.clear()
                os.environ.update(HOME=home, PATH='/usr/bin:/bin', NPM_CONFIG_USERCONFIG=home + '/user.npmrc',
                                  NPM_CONFIG_GLOBALCONFIG=home + '/global.npmrc', NODE_TLS_REJECT_UNAUTHORIZED='1')
                node = prefix / ('pi-node-' + installer.NODE_VERSION) / 'bin/node'
                if installer.node_version(node) < installer.NODE_MIN:
                    node = installer.install_node(prefix)
                pi = installer.install_agent(release, node, args.pi_version)
                make_readable(node.parent.parent)
                make_readable(release / 'pi')
                launcher = release / 'bin/pi'
                launcher.parent.mkdir(mode=0o755, exist_ok=True)
                installer.atomic_write(launcher, installer.launch_text(node, pi), 0o755)
                installer.run([launcher, '--version'], capture_output=True, timeout=30)
                manifest = dict(version=args.pi_version, node=str(node), launcher=str(launcher),
                                packageRoot=str(release / 'pi/lib/node_modules' / installer.PACKAGE))
                installer.atomic_write(prefix / 'installation.json', (json.dumps(manifest, indent=2) + '\n').encode(), 0o644)
            finally:
                os.environ.clear()
                os.environ.update(saved)
    print('Installed. Each running user hub must restart before Pi becomes available; refreshing the web page is not enough.')
    invoking_user = os.environ.get('SUDO_USER', '')
    if re.fullmatch(r'[a-z][a-z0-9-]{0,30}', invoking_user) and invoking_user != 'root':
        print('For your hub: sudo systemctl restart agent-remote@%s' % invoking_user)
    else:
        print('For each user: sudo systemctl restart agent-remote@USERNAME (replace USERNAME).')
    print('Then open Settings → Pi accounts to sign in.')
    if prefix != Path('/opt/agent-remote/pi'):
        print('Custom prefix: set AGENT_REMOTE_SHARED_PI=%s in each hub environment.' % (prefix / 'installation.json'))


if __name__ == '__main__':
    try:
        main()
    except (ValueError, OSError, installer.subprocess.SubprocessError) as error:
        print('ERROR: %s' % error, file=sys.stderr)
        sys.exit(1)
