#!/usr/bin/env python3
"""Atomically synchronize this release's adapters to configured local and remote agents."""
import argparse
import base64
import json
from pathlib import Path
import shlex
import subprocess
import sys
import tomllib

INSTALL = r'''
import base64, hashlib, json, os, pathlib, time, sys
payload = json.load(sys.stdin)
home = pathlib.Path.home()
backup = home / '.agent-remote/backups/workflow' / time.strftime('%Y%m%d-%H%M%S')
targets = [(dirname + '/agent/extensions/' + name, encoded, 0o600)
           for dirname in payload['directories'] for name, encoded in payload['files'].items()]
targets += [('.agent-remote/bin/' + name, encoded, 0o700)
            for name, encoded in payload['adapters'].items()]
for relative, encoded, mode in targets:
    data = base64.b64decode(encoded)
    dest = home / relative
    dest.parent.mkdir(parents=True, exist_ok=True)
    digest = hashlib.sha256(data).hexdigest()
    if dest.exists() and dest.read_bytes() == data:
        print(str(dest) + ' verified ' + digest[:12])
        continue
    if dest.exists():
        saved = backup / relative
        saved.parent.mkdir(parents=True, exist_ok=True)
        saved.write_bytes(dest.read_bytes())
    staged = dest.with_name(dest.name + '.tmp')
    staged.write_bytes(data)
    staged.chmod(mode)
    os.replace(str(staged), str(dest))
    assert hashlib.sha256(dest.read_bytes()).hexdigest() == digest
    print(str(dest) + ' installed ' + digest[:12])
'''


def config_directories(config, host, explicit=None):
    if explicit:
        return sorted(set(explicit))
    directories = {'.pi'}
    agents = dict(config.get('agents', {}))
    for name, definition in host.get('agents', {}).items():
        agents[name] = {**agents.get(name, {}), **definition}
    for definition in agents.values():
        for directory in definition.get('history_dirs', []):
            # A Pi-family history root identifies its sibling extensions directory.
            parts = directory.split('/')
            if len(parts) == 4 and parts[0] == '~' and parts[2:] == ['agent', 'sessions']:
                directories.add(parts[1])
    for name in directories:
        if not name.startswith('.') or name in ('.', '..') or '/' in name:
            raise ValueError('An agent config directory must be a dot-directory name in $HOME')
    return sorted(directories)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, default=Path.home() / '.agent-remote/config.toml')
    parser.add_argument('--host', action='append', help='Only these configured host names')
    parser.add_argument('--agent-config-dir', action='append', dest='agent_dirs', metavar='NAME',
                        help='override extension directories; default: .pi plus configured history_dirs siblings')
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    if any(not name.startswith('.') or name in ('.', '..') or '/' in name for name in args.agent_dirs or []):
        raise ValueError('An agent config directory is a dot-directory name in $HOME, such as .pi')
    config = tomllib.loads(args.config.read_text())
    root = Path(__file__).resolve().parent.parent
    files = {'agent-remote-sessions.js': 'agent-sessions-extension.js', 'agent-remote-models.js': 'model-catalog-extension.js', 'agent-remote-llm-proxy.js': 'llm-proxy-extension.js'}
    payload = {'files': {dest: base64.b64encode((root/'cluster'/src).read_bytes()).decode() for dest,src in files.items()},
               'adapters': {name: base64.b64encode((root/'cluster'/name).read_bytes()).decode()
                            for name in ['codex-rpc-shim.py', 'model-catalog.py']}}
    targets = {}
    for name, host in config.get('hosts', {}).items():
        if args.host and name not in args.host: continue
        alias = None if host.get('runner', 'slurm') == 'local' else host.get('ssh_alias', name)
        if alias is not None and (not isinstance(alias, str) or not alias or alias.startswith('-')):
            raise ValueError('Invalid SSH alias')
        targets.setdefault(alias, set()).update(config_directories(config, host, args.agent_dirs))
    for alias, directories in targets.items():
        print('Workflow adapters -> ' + (alias or 'local') + ': ' + ', '.join(sorted(directories)), flush=True)
        if not args.dry_run:
            command = ([sys.executable, '-c', INSTALL] if alias is None else
                       ['ssh', '-o', 'BatchMode=yes', '-o', 'ConnectTimeout=15', alias, 'python3 -c ' + shlex.quote(INSTALL)])
            subprocess.run(command, input=json.dumps({**payload, 'directories': sorted(directories)}), text=True, check=True)
    if not targets: print('No matching hosts configured.')

if __name__ == '__main__':
    main()
