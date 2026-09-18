#!/usr/bin/env python3
"""Atomically synchronize this release's extensions to the hub user's cluster agents."""
import argparse
import base64
import json
from pathlib import Path
import shlex
import subprocess
import tomllib

INSTALL = r'''
import base64, hashlib, json, os, pathlib, time, sys
payload = json.load(sys.stdin)
home = pathlib.Path.home()
backup = home / '.agent-remote/backups/workflow' / time.strftime('%Y%m%d-%H%M%S')
for dirname in payload['directories']:
    target = home / dirname / 'agent/extensions'
    target.mkdir(parents=True, exist_ok=True)
    for name, encoded in payload['files'].items():
        data = base64.b64decode(encoded)
        dest = target / name
        digest = hashlib.sha256(data).hexdigest()
        if dest.exists() and dest.read_bytes() == data:
            print(str(dest) + ' verified ' + digest[:12])
            continue
        if dest.exists():
            saved = backup / dirname / name
            saved.parent.mkdir(parents=True, exist_ok=True)
            saved.write_bytes(dest.read_bytes())
        staged = dest.with_name(dest.name + '.tmp')
        staged.write_bytes(data)
        staged.chmod(0o600)
        os.replace(str(staged), str(dest))
        assert hashlib.sha256(dest.read_bytes()).hexdigest() == digest
        print(str(dest) + ' installed ' + digest[:12])
'''

def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, default=Path.home() / '.agent-remote/config.toml')
    parser.add_argument('--host', action='append', help='Only these configured host names')
    parser.add_argument('--agent-config-dir', action='append', dest='agent_dirs', metavar='NAME',
                        help='install into ~/NAME/agent/extensions; repeat for each Pi-family build (default: .pi)')
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    directories = args.agent_dirs or ['.pi']
    if any(not name.startswith('.') or '/' in name for name in directories):
        raise ValueError('An agent config directory is a dot-directory name in $HOME, such as .pi')
    config = tomllib.loads(args.config.read_text())
    root = Path(__file__).resolve().parent.parent
    files = {'agent-remote-sessions.js': 'agent-sessions-extension.js', 'agent-remote-models.js': 'model-catalog-extension.js', 'agent-remote-llm-proxy.js': 'llm-proxy-extension.js'}
    payload = json.dumps({'directories': directories, 'files': {dest: base64.b64encode((root/'cluster'/src).read_bytes()).decode() for dest,src in files.items()}})
    aliases = set()
    for name, host in config.get('hosts', {}).items():
        if args.host and name not in args.host: continue
        if host.get('runner', 'slurm') == 'local': continue
        alias = host.get('ssh_alias', name)
        if not isinstance(alias, str) or alias.startswith('-'): raise ValueError('Invalid SSH alias')
        aliases.add(alias)
    for alias in sorted(aliases):
        print('Workflow extensions → ' + alias, flush=True)
        if not args.dry_run:
            subprocess.run(['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', alias, 'python3 -c ' + shlex.quote(INSTALL)], input=payload, text=True, check=True)
    if not aliases: print('No remote cluster hosts configured.')

if __name__ == '__main__':
    main()
