#!/usr/bin/env python3
"""Build a matched, private review bundle; never deploy or restart services.

Usage: package-mcodex-release.py OUTPUT.tar.gz --launcher-source SOURCE_LIB
SOURCE_LIB holds read-only copies of canonical mcodex and persistent-job.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('output', type=Path)
    parser.add_argument('--launcher-source', type=Path, required=True)
    parser.add_argument('--login-host', default='', help='optional default login hostname passed to prepare-mcodex-phone.py')
    parser.add_argument('--nodes', default='', help='optional comma-separated default compute nodes passed to prepare-mcodex-phone.py')
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[1]
    output = args.output.resolve()
    if output.exists():
        parser.error('output already exists; choose a new release filename')
    subprocess.run(['npm', 'run', 'build'], cwd=root, check=True)
    with tempfile.TemporaryDirectory(prefix='mcodex-release-') as temp:
        bundle = Path(temp) / 'mcodex-release'
        bundle.mkdir()
        for name in ('package.json', 'package-lock.json', 'packages/hub/package.json',
                     'packages/client/package.json', 'config/agent-remote.example.toml',
                     'docs/mcodex-runtime.md', 'docs/mcodex-handoff.md',
                     'docs/mcodex-client-guard.md', 'docs/design/codex-native-prototype.md'):
            target = bundle / name
            target.parent.mkdir(parents=True, exist_ok=True)
            shutil.copyfile(root / name, target)
        for name in ('packages/hub/dist', 'packages/client/dist'):
            shutil.copytree(root / name, bundle / name)
        # Include all legacy assets as well: matched releases must preserve Pi,
        # exec Codex, history, previews and extension behavior.
        shutil.copytree(root / 'cluster', bundle / 'cluster',
                        ignore=shutil.ignore_patterns('__pycache__', '*.pyc', 'tests'))
        with (bundle / 'launcher.patch').open('w') as patch:
            prep_cmd = ['python3', str(root / 'scripts/prepare-mcodex-phone.py'),
                        str(args.launcher_source.resolve()), str(bundle / 'mcodex-bin')]
            if args.login_host:
                prep_cmd += ['--login-host', args.login_host]
            if args.nodes:
                prep_cmd += ['--nodes', args.nodes]
            subprocess.run(prep_cmd, cwd=root, stdout=patch, check=True)
        subprocess.run(['bash', '-n', str(bundle / 'mcodex-bin/mcodex')], check=True)
        subprocess.run(['bash', '-n', str(bundle / 'mcodex-bin/mcodex-persistent-job')], check=True)
        files = {str(file.relative_to(bundle)): hashlib.sha256(file.read_bytes()).hexdigest()
                 for file in sorted(bundle.rglob('*')) if file.is_file()}
        manifest = {'developmentOnly': True, 'productionRolloutBlocked': True,
                    'reason': 'See docs/design/codex-native-prototype.md; managed history compatibility and lifecycle checks remain open.',
                    'gitBase': subprocess.check_output(['git', 'rev-parse', 'HEAD'], cwd=root, text=True).strip(),
                    'sha256': files}
        (bundle / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
        # Exclusive private creation prevents a public partial release archive.
        with os.fdopen(os.open(output, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), 'wb') as file:
            with tarfile.open(fileobj=file, mode='w:gz') as archive:
                archive.add(bundle, arcname='mcodex-release')
    print(str(output))


if __name__ == '__main__':
    main()
