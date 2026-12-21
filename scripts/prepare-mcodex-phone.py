#!/usr/bin/env python3
"""Prepare reviewable opt-in launcher copies locally; never contacts/deploys remotely.

Usage: prepare-mcodex-phone.py SOURCE_LIB OUTPUT_DIR [--login-host HOST] [--nodes N1,N2]
Copy canonical persistent-job and mcodex into SOURCE_LIB first (read-only ssh).
Review generated diffs before installing the copies and cluster/*.py yourself.
"""
import argparse
import difflib
from pathlib import Path
import re
import shlex
import shutil
import sys

NODE_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]*$')


def validate_host(value, label):
    if value and (value == 'base' or not NODE_RE.fullmatch(value)):
        raise ValueError('invalid ' + label + ': ' + value)
    return value


def replace_once(source, old, new):
    if source.count(old) != 1:
        raise RuntimeError('canonical launcher changed; patch must be reviewed again: ' + repr(old))
    return source.replace(old, new, 1)


def prepare(source_dir, output, login_host='', nodes=()):
    login_host = validate_host((login_host or '').strip(), 'login host')
    node_list = [validate_host(n.strip(), 'node') for n in (nodes.split(',') if isinstance(nodes, str) else nodes) if n and n.strip()]
    nodes_csv = ','.join(dict.fromkeys(node_list))
    quoted_login = shlex.quote(login_host) if login_host else ''
    quoted_nodes = shlex.quote(nodes_csv) if nodes_csv else ''
    output.mkdir(mode=0o700, parents=True, exist_ok=True)
    original = (source_dir / 'persistent-job').read_text()
    service = replace_once(original, 'mkdir -p "$STATE"\n',
                           'mkdir -p "$STATE"\nSTATE=$(cd "$STATE" && pwd -P)\n')
    # The bridge consumes health as JSON. Keep CLI diagnostics on the batch
    # log's stderr; a warning must not corrupt otherwise healthy metadata.
    service = replace_once(service,
        'app-server daemon version >"$STATE/job-$SLURM_JOB_ID.health" 2>&1',
        'app-server daemon version >"$STATE/job-$SLURM_JOB_ID.health"')
    service = replace_once(service, 'STARTED=0\n', 'STARTED=0\nBRIDGE_PID=""\nDAEMON_CODEX="$CODEX"\nHANDOFF_SQLITE_ARGS=()\n')
    service = replace_once(service, '"$CODEX" "$@" 7>&- &', '"$CODEX" ${HANDOFF_SQLITE_ARGS[@]+"${HANDOFF_SQLITE_ARGS[@]}"} "$@" 7>&- &')
    service = replace_once(service, '    rm -f "$READY"\n', '''    rm -f "$READY"
    if [ -n "$BRIDGE_PID" ]; then
        kill -TERM "$BRIDGE_PID" 2>/dev/null || true
        wait "$BRIDGE_PID" 2>/dev/null || true
    fi
''')
    service = replace_once(service, "printf '%s\\n' \"${SLURM_CPUS_PER_TASK:-2}\"", '''# Batch owns bridge lifetime; terminal steps never create or adopt it.
"$CACHE_PYTHON" "$HOME/.agent-remote/bin/mcodex-bridge.py" --codex "$DAEMON_CODEX" --state "$STATE" 7>&- &
BRIDGE_PID=$!
printf '%s\\n' "${SLURM_CPUS_PER_TASK:-2}"''')
    service = replace_once(service, 'while :; do\n', '''while :; do
    # A failed bridge supervisor must fail the allocation visibly, not leave
    # a ready job silently unable to accept phone connections.
    [ -f "$CODEX_HOME/.handoff-maintenance.json" ] || kill -0 "$BRIDGE_PID" 2>/dev/null || die 'phone bridge supervisor exited'
''')
    service = replace_once(service, 'STARTED=1\n', '# A crash never silently releases an exported/prepared home.\n[ ! -e "$CODEX_HOME/.handoff-maintenance.json" ] || die \'unresolved handoff maintenance; use handoff status/rollback/ack\'\nif [ -e "$CODEX_HOME/.handoff-pending.json" ]; then\n    "$CACHE_PYTHON" "$HOME/.agent-remote/bin/mcodex-handoff-store.py" --operation recover --home "$CODEX_HOME" --maintenance-fd 7 || die \'handoff recovery failed\'\nfi\n# Admission fencing is opt-in; existing phone jobs do not require a guard install.\nif [ "${MCODEX_HANDOFF_ENABLED:-0}" = 1 ]; then\n    export CODEX_SQLITE_HOME="$CODEX_HOME"\n    HANDOFF_SQLITE_ARGS=(-c "sqlite_home=\\"$CODEX_HOME\\"")\n    "$CACHE_PYTHON" "$HOME/.agent-remote/bin/mcodex-node-maintenance.py" --attest || die \'fresh admission guard attestation failed\'\n    DAEMON_CODEX="$HOME/.local/bin/codex-without-handoff-guard"\nfi\nSTARTED=1\n')
    service = replace_once(service, '            update|restart)\n', '            handoff)\n                "$CACHE_PYTHON" "$HOME/.agent-remote/bin/mcodex-node-maintenance.py" --request "$result.handoff.json" >"$result.log" 2>"$result.stderr" || rc=$?\n                if [ "$rc" = 0 ] && [ ! -e "$CODEX_HOME/.handoff-maintenance.json" ]; then\n                    kill -TERM "$BRIDGE_PID" 2>/dev/null || true\n                    wait "$BRIDGE_PID" 2>/dev/null || true\n                    "$CACHE_PYTHON" "$HOME/.agent-remote/bin/mcodex-bridge.py" --codex "$DAEMON_CODEX" --state "$STATE" 7>&- &\n                    BRIDGE_PID=$!\n                fi\n                ;;\n            update|restart)\n                if [ -e "$CODEX_HOME/.handoff-maintenance.json" ]; then\n                    printf \'Node paused for handoff\\n\' >"$result.log"\n                    printf \'1\\n\' >"$result.done.tmp"\n                    mv "$result.done.tmp" "$result.done"\n                    rm -f "$request"\n                    continue\n                fi\n')
    launcher = (source_dir / 'mcodex').read_text()
    # Explicit opt-in keeps original terminal command behavior by default.
    hook = '''# Optional phone allocation owner; existing terminal-only allocations keep
# their familiar attachment path. New persistent allocations use ensure only.
if [ "${MCODEX_PHONE_ACCESS:-0}" = 1 ] && [ "$PERSISTENT" = 1 ] && \\
   { [ "$ACTION" = attach ] || [ "$ACTION" = start ]; }; then
    [ -z "${MCODEX_DRYRUN:-}" ] || die 'phone mode dry-run: use mcodex-ensure.py --probe (no allocation is submitted)'
    if [ -n "${MCODEX_PYTHON:-}" ]; then
        PHONE_PYTHON="$MCODEX_PYTHON"
    elif [ -n "${CODEX_HISTORY_PYTHON:-}" ]; then
        PHONE_PYTHON="$CODEX_HISTORY_PYTHON"
    elif [ -x "$HOME/miniconda3/bin/python" ]; then
        PHONE_PYTHON="$HOME/miniconda3/bin/python"
    else
        PHONE_PYTHON=python3
    fi
    PHONE_LOGIN_HOST=${MCODEX_LOGIN_HOST:-__LOGIN_HOST__}
    PHONE_NODES=${MCODEX_NODES:-__NODES__}
    [ -n "$PHONE_LOGIN_HOST" ] || die 'set MCODEX_LOGIN_HOST (or prepare with --login-host) for phone mode'
    phone_ensure() {
        local extra=(--login-host "$PHONE_LOGIN_HOST")
        [ -z "$PHONE_NODES" ] || extra+=(--nodes "$PHONE_NODES")
        if [ "$(hostname -s)" = "$PHONE_LOGIN_HOST" ]; then
            "$PHONE_PYTHON" "$HOME/.agent-remote/bin/mcodex-ensure.py" "${extra[@]}" "$@"
        else
            # Paths are on shared storage. Quote every argv element before the
            # one SSH hop; the helper itself still enforces PHONE_LOGIN_HOST.
            local phone_command
            printf -v phone_command '%q ' "$PHONE_PYTHON" "$HOME/.agent-remote/bin/mcodex-ensure.py" "${extra[@]}" "$@"
            ssh -T -oBatchMode=yes "$PHONE_LOGIN_HOST" "$phone_command"
        fi
    }
    [ "$ATTACH" != never ] || die 'phone access uses one persistent allocation per node; omit -n'
    legacy=$(squeue -h -u "$USER" -n "$JOBNAME" -p "$PARTITION" -t RUNNING,PENDING \\
        ${NODE_ARGS[@]+"${NODE_ARGS[@]}"} -o '%i|%k') || die 'cannot query Slurm'
    if [ -z "$legacy" ]; then
        PHONE_PROBE=()
        [ "$ATTACH" != only ] || PHONE_PROBE=(--probe)
        phone=$(phone_ensure --node "$NODE" \\
            --partition "$PARTITION" --cpus "$CPUS" --time "$TIME" --job-name "$JOBNAME" ${PHONE_PROBE[@]+"${PHONE_PROBE[@]}"}) || die "$phone"
        NODE=$(printf '%s' "$phone" | "$PHONE_PYTHON" -c 'import json,sys; print(json.load(sys.stdin)["node"])')
        NODE_ARGS=(--nodelist="$NODE")
        JOBNAME="$JOBNAME-$NODE"
        # ensure submitted or reused this job; never reach legacy sbatch here.
        ATTACH=only
    fi
fi
'''
    management = '''# Phone jobs have node-specific singleton names. Management includes those
# names without changing how pre-phone terminal jobs are addressed.
if [ "${MCODEX_PHONE_ACCESS:-0}" = 1 ]; then
    PHONE_NODES=${MCODEX_NODES:-__NODES__}
    case "$ACTION" in status|stop|update|update-cli|restart)
        if [ -n "$NODE" ]; then
            legacy=$(squeue -h -u "$USER" -n "$JOBNAME" -p "$PARTITION" --nodelist="$NODE" -t RUNNING,PENDING -o '%i') || die 'cannot query Slurm'
            [ -n "$legacy" ] || JOBNAME="$JOBNAME-$NODE"
        elif [ -n "$PHONE_NODES" ]; then
            IFS=',' read -r -a _mcodex_nodes <<< "$PHONE_NODES"
            for _mcodex_node in "${_mcodex_nodes[@]}"; do
                [ -n "$_mcodex_node" ] && JOBNAME="$JOBNAME,$JOBNAME-$_mcodex_node"
            done
        fi
        ;;
    esac
fi
'''
    hook = hook.replace('__LOGIN_HOST__', quoted_login).replace('__NODES__', quoted_nodes)
    management = management.replace('__NODES__', quoted_nodes)
    launcher = replace_once(launcher, '# Management commands always address named jobs,', management + '\n# Management commands always address named jobs,')
    launcher = replace_once(launcher, '# A pending service job is reused too:', hook + '\n# A pending service job is reused too:')
    launcher = launcher.replace('[ "$comment" = mcodex-persistent-v1 ]', '{ [ "$comment" = mcodex-persistent-v1 ] || [ "$comment" = mcodex-phone-v1 ]; }')
    launcher = launcher.replace('[ "$COMMENT" = mcodex-persistent-v1 ]', '{ [ "$COMMENT" = mcodex-persistent-v1 ] || [ "$COMMENT" = mcodex-phone-v1 ]; }')
    for name, before, after in [('mcodex-persistent-job', original, service), ('mcodex', (source_dir / 'mcodex').read_text(), launcher)]:
        dest = output / name
        dest.write_text(after)
        dest.chmod(0o700)
        sys.stdout.writelines(difflib.unified_diff(before.splitlines(True), after.splitlines(True), fromfile=name + '.canonical', tofile=str(dest)))

    # A reviewable local bundle; installation remains a separate explicit step.
    cluster = Path(__file__).resolve().parents[1] / 'cluster'
    for asset in ('runner.py', 'mcodex-ensure.py', 'mcodex-bridge.py',
                  'codex-app-server-shim.py', 'codex_app_server.py',
                  'codex-history-catalog.py', 'codex-threads.py',
                  'mcodex-handoff.py', 'mcodex-node-maintenance.py',
                  'mcodex-handoff-store.py', 'mcodex-client-guard.py'):
        target = output / asset
        shutil.copyfile(cluster / asset, target)
        target.chmod(0o700)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('source_dir', type=Path)
    parser.add_argument('output', type=Path)
    parser.add_argument('--login-host', default='', help='default login hostname baked into generated launcher (overridable via MCODEX_LOGIN_HOST)')
    parser.add_argument('--nodes', default='', help='comma-separated default compute nodes baked into generated launcher (overridable via MCODEX_NODES)')
    args = parser.parse_args()
    prepare(args.source_dir, args.output, login_host=args.login_host, nodes=args.nodes)


if __name__ == '__main__':
    main()
