#!/usr/bin/env python3
"""Install Pi for the owner of an existing hub, without sudo or shared writes."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import platform
import pwd
import re
import shlex
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
import time
import urllib.request

SCRIPTS = Path(__file__).resolve().parent
PACKAGE = '@earendil-works/pi-coding-agent'
PI_VERSION = '0.85.1'
NODE_VERSION = '24.20.0'
NODE_MIN = (22, 19, 0)
LAUNCHER_MARKER = '# Written by scripts/install-pi.sh'


def run(argv, **kwargs):
    return subprocess.run([str(arg) for arg in argv], check=True, text=True, **kwargs)


def owned(path):
    if path.is_symlink():
        raise ValueError('Refusing to replace a symlink: %s' % path)
    if path.stat().st_uid != os.getuid():
        raise ValueError('Run as the owner of %s, without sudo.' % path)


def atomic_write(path, data, mode=0o600):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    fd, name = tempfile.mkstemp(prefix='.install-pi-', dir=str(path.parent))
    try:
        with os.fdopen(fd, 'wb') as output:
            os.fchmod(output.fileno(), mode)
            output.write(data)
            output.flush()
            os.fsync(output.fileno())
        os.replace(name, path)
    finally:
        if os.path.exists(name):
            os.unlink(name)


def node_version(path):
    try:
        result = run([path, '--version'], capture_output=True, timeout=10)
        match = re.fullmatch(r'v(\d+)\.(\d+)\.(\d+)\s*', result.stdout)
        return tuple(map(int, match.groups())) if match else ()
    except (OSError, subprocess.SubprocessError):
        return ()


def find_nodes(state, override):
    candidates = ([Path(override).expanduser().resolve()] if override else []) + [
        state / 'node/bin/node', state / ('pi-node-' + NODE_VERSION) / 'bin/node',
        Path('/opt/agent-remote/node/bin/node'), Path(shutil.which('node') or '/nonexistent/node')]
    found = [(p, node_version(p)) for p in dict.fromkeys(candidates) if p.is_file()]
    if override and (not found or found[0][0] != candidates[0] or found[0][1] < NODE_MIN):
        raise ValueError('--node must name a working Node >= 22.19.0 executable.')
    compatible = next((p for p, v in found if v >= NODE_MIN), None)
    parser = compatible or next((p for p, v in found if v >= (20, 0, 0)), None)
    return compatible, parser


def download(url, path):
    with urllib.request.urlopen(url, timeout=60) as response, path.open('wb') as output:
        shutil.copyfileobj(response, output)


def extract_node(archive, destination):
    # Accept the regular files/directories and relative symlinks in Node's
    # official archive; never let an archive member escape the staging folder.
    with tarfile.open(archive, 'r:gz') as bundle:
        for member in bundle.getmembers():
            parts = Path(member.name).parts
            if not parts or parts[0].startswith('/') or '..' in parts:
                raise ValueError('Unsafe path in Node archive.')
            relative = Path(*parts[1:])
            target = destination / relative
            if not target.resolve().is_relative_to(destination.resolve()):
                raise ValueError('Node archive escapes the installation directory.')
            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                target.parent.mkdir(parents=True, exist_ok=True)
                with bundle.extractfile(member) as source, target.open('wb') as output:
                    shutil.copyfileobj(source, output)
                target.chmod(member.mode & 0o755)
            elif member.issym():
                link = Path(member.linkname)
                if link.is_absolute() or not (target.parent / link).resolve().is_relative_to(destination.resolve()):
                    raise ValueError('Unsafe symlink in Node archive.')
                target.parent.mkdir(parents=True, exist_ok=True)
                target.symlink_to(link)
            else:
                raise ValueError('Unsupported entry in Node archive.')


def install_node(state):
    arch = {'x86_64': 'x64', 'aarch64': 'arm64'}.get(platform.machine())
    if platform.system() != 'Linux' or not arch:
        raise ValueError('Automatic Node installation supports Linux x64/arm64; supply --node on other systems.')
    destination = state / ('pi-node-' + NODE_VERSION)
    if destination.exists():
        raise ValueError('%s exists but its Node does not work. Supply --node or repair that directory.' % destination)
    name = 'node-v%s-linux-%s.tar.gz' % (NODE_VERSION, arch)
    base = 'https://nodejs.org/dist/v%s/' % NODE_VERSION
    with tempfile.TemporaryDirectory(prefix='.pi-node-', dir=str(state)) as temp:
        temp = Path(temp)
        archive, sums = temp / name, temp / 'SHASUMS256.txt'
        print('Downloading Node %s for this account…' % NODE_VERSION, flush=True)
        download(base + name, archive)
        download(base + sums.name, sums)
        expected = next((line.split()[0] for line in sums.read_text().splitlines() if line.split()[-1] == name), None)
        with archive.open('rb') as source:
            digest = hashlib.sha256()
            for chunk in iter(lambda: source.read(1024 * 1024), b''):
                digest.update(chunk)
        if expected is None or digest.hexdigest() != expected:
            raise ValueError('Node checksum verification failed. Nothing was installed.')
        unpacked = temp / 'unpacked'
        unpacked.mkdir()
        extract_node(archive, unpacked)
        if node_version(unpacked / 'bin/node') < NODE_MIN:
            raise ValueError('Downloaded Node cannot run on this machine; supply --node with a compatible runtime.')
        unpacked.rename(destination)
    return destination / 'bin/node'


def plan_config(node, config, launcher, host):
    result = run([node, SCRIPTS / 'pi-config.mjs'], input=json.dumps({
        'config': str(config), 'launcher': str(launcher), 'host': host}), capture_output=True)
    return json.loads(result.stdout)


def package_root(program):
    """Pi's npm package directory when `program` lives in one, else None."""
    for directory in Path(program).resolve().parents:
        manifest = directory / 'package.json'
        if manifest.is_file():
            try:
                return directory if json.loads(manifest.read_text()).get('name') == PACKAGE else None
            except ValueError:
                return None
    return None


def publish_manifest(parser_node, node, state, launcher, pi):
    """Write the manifest the hub finds this Pi through: (path, None), or (None, why not)."""
    result = subprocess.run([str(parser_node), str(SCRIPTS / 'pi-manifest.mjs'), str(state), str(node.resolve()), str(launcher), str(pi)],
                            text=True, capture_output=True)
    if result.returncode == 0:
        return state / 'pi/installation.json', None
    return None, (result.stderr.strip() or 'exit %s' % result.returncode)[:300]


def launch_text(node, pi):
    target = pi.resolve(strict=True)
    with target.open('rb') as source:
        first_line = source.readline(256).decode('utf-8', errors='replace')
    command = [str(node), str(target)] if first_line.startswith('#!') and re.search(r'(?:/|\s)node(?:\s|$)', first_line) else [str(target)]
    return ('#!/bin/sh\n%s\nPATH=%s:"$PATH"\nexport PATH\nexec %s "$@"\n' % (
        LAUNCHER_MARKER, shlex.quote(str(node.parent)), shlex.join(command))).encode()


def install_agent(state, node, version):
    prefix = state / 'pi'
    if prefix.exists():
        owned(prefix)
        package = prefix / 'lib/node_modules' / PACKAGE / 'package.json'
        if not package.is_file() or json.loads(package.read_text()).get('version') != version:
            raise ValueError('Existing Pi install differs from version %s; it was preserved. Use --agent-path to reuse it.' % version)
        return prefix / 'bin/pi'
    npm = node.parent / 'npm'
    if not npm.is_file():
        raise ValueError('npm is missing beside %s. Supply --node from a complete Node installation.' % node)
    with tempfile.TemporaryDirectory(prefix='.pi-package-', dir=str(state)) as temp:
        staged = Path(temp) / 'pi'
        env = dict(os.environ, PATH=str(node.parent) + os.pathsep + os.environ.get('PATH', ''), NODE_TLS_REJECT_UNAUTHORIZED='1')
        print('Installing %s@%s for this account…' % (PACKAGE, version), flush=True)
        run([node, npm.resolve(), 'install', '--global', '--prefix', staged, '--cache', state / 'pi-npm-cache',
             '--registry', 'https://registry.npmjs.org', '--no-audit', '--no-fund', PACKAGE + '@' + version], env=env)
        # Exercise the installed entry point before publishing it.
        probe = Path(temp) / 'check-pi'
        atomic_write(probe, launch_text(node, staged / 'bin/pi'), 0o700)
        run([probe, '--version'], capture_output=True, timeout=30)
        staged.rename(prefix)
    return prefix / 'bin/pi'


def service_properties(unit, user=False):
    command = ['systemctl'] + (['--user'] if user else []) + [
        'show', unit, '--property=MainPID,ActiveState,Restart,User,ControlGroup']
    try:
        result = run(command, capture_output=True, timeout=10)
        return dict(line.split('=', 1) for line in result.stdout.splitlines() if '=' in line)
    except (OSError, subprocess.SubprocessError):
        return {}


def verify_hub_pid(pid, properties, state, username):
    proc = Path('/proc') / str(pid)
    if pid <= 1 or proc.stat().st_uid != os.getuid():
        raise ValueError('The hub PID is not owned by this user.')
    if properties.get('User') not in ('', username, str(os.getuid())):
        raise ValueError('The service runs as a different user.')
    group = properties.get('ControlGroup', '')
    if not group or group not in [line.split(':', 2)[-1] for line in (proc / 'cgroup').read_text().splitlines()]:
        raise ValueError('The PID does not belong to the selected hub service.')
    argv = [os.fsdecode(arg) for arg in (proc / 'cmdline').read_bytes().split(b'\0') if arg]
    if not any(arg.endswith('/packages/hub/dist/index.js') or arg == 'packages/hub/dist/index.js' for arg in argv[1:]):
        raise ValueError('The service PID is not an agent-remote hub.')
    env = dict(item.split(b'=', 1) for item in (proc / 'environ').read_bytes().split(b'\0') if b'=' in item)
    cwd = (proc / 'cwd').resolve()
    process_state = Path(os.fsdecode(env.get(b'AGENT_REMOTE_STATE_DIR') or env.get(b'HOME', b'') + b'/.agent-remote'))
    if not process_state.is_absolute():
        process_state = cwd / process_state
    config = process_state / 'config.toml'
    if '--config' in argv:
        config = Path(argv[argv.index('--config') + 1])
        if not config.is_absolute():
            config = cwd / config
    if process_state.resolve() != state or config.resolve() != state / 'config.toml':
        raise ValueError('The running hub uses another state directory/configuration. No process was stopped.')


def restart_hub(state):
    username = pwd.getpwuid(os.getuid()).pw_name
    for unit, user in [('agent-remote@%s.service' % username, False), ('agent-remote.service', True)]:
        properties = service_properties(unit, user)
        if properties.get('ActiveState') != 'active':
            continue
        if properties.get('Restart') != 'always':
            raise ValueError('%s does not use Restart=always; restart it through its service manager.' % unit)
        pid = int(properties.get('MainPID', '0'))
        # Bind the signal to this process, not a recycled PID. This needs Linux
        # pidfds (Python >=3.9); there is no broad process search or sudo fallback.
        if not hasattr(os, 'pidfd_open') or not hasattr(signal, 'pidfd_send_signal'):
            raise ValueError('Safe self-restart needs Python >=3.9 with Linux pidfd support. Restart your hub normally.')
        descriptor = os.pidfd_open(pid)
        try:
            verify_hub_pid(pid, properties, state, username)
            print('Restarting your hub (%s)…' % unit, flush=True)
            signal.pidfd_send_signal(descriptor, signal.SIGTERM)
        finally:
            os.close(descriptor)
        deadline = time.monotonic() + 45
        while time.monotonic() < deadline:
            current = service_properties(unit, user)
            if current.get('ActiveState') == 'active' and int(current.get('MainPID', '0')) not in (0, pid):
                time.sleep(2)
                if service_properties(unit, user).get('MainPID') == current['MainPID']:
                    print('Your hub restarted. Refresh the app to use Pi.')
                    return
            time.sleep(1)
        raise ValueError('The hub did not finish restarting. Check its service status; the config backup is retained.')
    raise ValueError('No active personal agent-remote systemd service was found. Pi is installed; restart your hub through its usual supervisor.')


def main():
    parser = argparse.ArgumentParser(prog='install-pi.sh', description=__doc__)
    parser.add_argument('--dry-run', action='store_true', help='preview without downloads, file changes or restarts')
    parser.add_argument('--restart', action='store_true', help='restart only your verified personal hub service; interrupts active turns')
    parser.add_argument('--state-dir', help='existing hub state directory (default: AGENT_REMOTE_STATE_DIR or your passwd home/.agent-remote)')
    parser.add_argument('--host-name', help='unused name for a configured Pi host, used only when Pi cannot be found through a manifest; default hub-pi, or reuse this installer\'s existing Pi host)')
    parser.add_argument('--node', help='compatible Node executable; otherwise find one or install it privately')
    parser.add_argument('--agent-path', help='reuse an existing Pi executable instead of installing the pinned package')
    parser.add_argument('--pi-version', default=PI_VERSION, help='exact Pi package version (default: %(default)s)')
    args = parser.parse_args()
    if os.getuid() == 0:
        raise ValueError('Run as your own hub account, without sudo.')
    if sys.version_info < (3, 9):
        raise ValueError('Python >=3.9 is required.')
    # The hub refuses to run a Pi another account could change, and Ubuntu's
    # user-private-group umask (002) would make everything created here group-writable.
    os.umask(0o022)
    if args.host_name and not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]{0,63}', args.host_name):
        parser.error('--host-name must contain only letters, numbers, underscores and hyphens')
    if not re.fullmatch(r'\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?', args.pi_version):
        parser.error('--pi-version must be an exact version')
    account_home = Path(pwd.getpwuid(os.getuid()).pw_dir)
    state = Path(args.state_dir or os.environ.get('AGENT_REMOTE_STATE_DIR') or account_home / '.agent-remote').expanduser().resolve()
    config, launcher = state / 'config.toml', state / 'bin/pi'
    if not config.is_file():
        raise ValueError('No existing hub configuration at %s. Provision your personal hub first.' % config)
    owned(state)
    owned(config)
    before, mode = config.read_bytes(), stat.S_IMODE(config.stat().st_mode)
    launcher_before = None
    if launcher.exists() or launcher.is_symlink():
        owned(launcher)
        if LAUNCHER_MARKER not in launcher.read_text():
            raise ValueError('%s is an existing custom launcher; it was preserved. Configure that Pi manually.' % launcher)
        launcher_before = launcher.read_bytes()
    if launcher.parent.exists():
        owned(launcher.parent)
    node, parser_node = find_nodes(state, args.node)
    if not parser_node:
        raise ValueError('No working Node >=20 found for hub validation. Pass --node /path/to/node from your existing hub.')
    # Pi installed as its npm package is found by the hub through a manifest and
    # needs nothing in config.toml. Only a self-contained binary is configured.
    managed = not args.agent_path or package_root(args.agent_path) is not None
    plan = {'host': None, 'addition': ''} if managed else plan_config(parser_node, config, launcher, args.host_name)
    print('Install Pi for %s\nHub config: %s' % (pwd.getpwuid(os.getuid()).pw_name, config))
    if managed:
        print('The hub will find Pi through %s; the configuration stays as it is.' % (state / 'pi/installation.json'))
    else:
        print('Local host: %s' % plan['host'])
        print(plan['addition'].strip() or 'Pi is already configured; keeping the existing configuration.')
    print('Node: %s' % (node or 'will download a private, checksum-verified Node ' + NODE_VERSION))
    print('Pi: %s' % (args.agent_path or PACKAGE + '@' + args.pi_version))
    if args.dry_run:
        print('Preview only. Nothing changed%s.' % ('; would restart your personal hub' if args.restart else ''))
        return

    with (state / '.install-pi.lock').open('a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise ValueError('Another Pi installation is running for this hub.')
        node = node or install_node(state)
        pi = Path(args.agent_path).expanduser().absolute() if args.agent_path else install_agent(state, node, args.pi_version)
        if not pi.is_file() or not os.access(pi, os.X_OK) or pi.resolve() == launcher:
            raise ValueError('--agent-path must name an executable Pi, separate from the managed launcher.')
        content = launch_text(node, pi)
        with tempfile.TemporaryDirectory(prefix='.pi-check-', dir=str(state)) as temp:
            check = Path(temp) / 'pi'
            atomic_write(check, content, 0o700)
            version = run([check, '--version'], capture_output=True, timeout=30).stdout.strip()
        if not re.fullmatch(r'(?:pi\s+)?v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?', version):
            raise ValueError('The executable did not report a Pi version. Hub configuration was not changed.')
        owned(config)
        if config.read_bytes() != before or stat.S_IMODE(config.stat().st_mode) != mode:
            raise ValueError('Hub configuration changed during installation. Run again to review it; it was not overwritten.')
        if launcher.parent.exists():
            owned(launcher.parent)
        if launcher.exists() or launcher.is_symlink():
            owned(launcher)
        if (launcher.read_bytes() if launcher.exists() else None) != launcher_before:
            raise ValueError('The Pi launcher changed during installation. It was not overwritten.')
        atomic_write(launcher, content, 0o700)
        manifest = None
        if managed:
            manifest, reason = publish_manifest(parser_node, node, state, launcher, pi)
            if manifest is None:
                print('The hub cannot find this Pi through a manifest (%s); adding it to the configuration instead.' % reason)
                plan = plan_config(parser_node, config, launcher, args.host_name)
        backup = None
        if plan['addition']:
            backups = state / 'pi-install-backups'
            backups.mkdir(mode=0o700, exist_ok=True)
            owned(backups)
            backup = Path(tempfile.mkdtemp(prefix='config-', dir=str(backups))) / 'config.toml'
            atomic_write(backup, before)
            atomic_write(config, before + plan['addition'].encode(), mode)
        print('Pi verified: %s\nLauncher: %s' % (version, launcher))
        if manifest:
            print('Manifest: %s' % manifest)
        if backup:
            print('Original configuration backed up to %s' % backup)
    if args.restart:
        restart_hub(state)
    else:
        print('Restart your hub to load Pi, or rerun this installer with --restart.')
    if manifest:
        print('Then sign Pi in from your app: Settings → Pi accounts.')
    else:
        print('Log in as yourself: %s (then /login), or use scripts/hub-login.sh from your laptop.' % shlex.quote(str(launcher)))
    print('Then open your own app → Hosts → Add host to register your clusters.')


if __name__ == '__main__':
    try:
        main()
    except subprocess.CalledProcessError as error:
        # Only the config helper's deliberately sanitized diagnostic is printed.
        if error.cmd and str(error.cmd[1] if len(error.cmd) > 1 else '').endswith('pi-config.mjs'):
            print(error.stderr.strip(), file=sys.stderr)
        else:
            print('install-pi: a prerequisite or Pi check failed (exit %s). Hub configuration was not replaced by that failed step.' % error.returncode, file=sys.stderr)
        sys.exit(1)
    except (OSError, ValueError, subprocess.TimeoutExpired) as error:
        print('install-pi: %s' % error, file=sys.stderr)
        sys.exit(1)
