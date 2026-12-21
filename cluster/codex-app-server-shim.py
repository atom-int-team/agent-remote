#!/usr/bin/env python3
"""Remote-agent protocol adapter for a native Codex thread.

The managed proxy carries WebSocket bytes, not JSONL. Only the private-server
mode uses JSONL. Never signal, stop or update the shared daemon from this child.
"""
import argparse
import hashlib
import fcntl
import stat
import json
import os
from pathlib import Path
import signal
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from codex_app_server import Rpc, RpcError, DeliveryUnknown

# Managed-daemon schemas and proxy framing were probed for these versions only.
MANAGED_COMPATIBLE_VERSIONS = frozenset(('0.162.1',))
# Notifications drive live updates; the full transcript read is the backstop
# for any that were missed, so it need not repeat every few seconds.
FULL_RECONCILE_SECONDS = 60
OUT_LOCK = threading.Lock()

def emit(event):
    with OUT_LOCK:
        sys.stdout.write(json.dumps(event, ensure_ascii=False) + '\n')
        sys.stdout.flush()


def atomic_write(path, value):
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if path.parent.is_symlink() or path.parent.stat().st_uid != os.getuid() or path.parent.stat().st_mode & 0o077:
        raise RuntimeError('Native state directory must be private and owned by this user')
    fd, tmp = tempfile.mkstemp(dir=str(path.parent))
    try:
        with os.fdopen(fd, 'w') as f:
            json.dump(value, f); f.flush(); os.fsync(f.fileno())
        os.replace(tmp, str(path))
    finally:
        if os.path.exists(tmp): os.unlink(tmp)


def handoff_owner(thread_id):
    """Read one owner through private directory descriptors, without symlinks."""
    if not thread_id:
        return None
    if Path(thread_id).name != thread_id or thread_id in ('.', '..'):
        raise RpcError('Invalid native thread identity')
    directory = os.open(str(Path.home().resolve()), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for name in ('.agent-remote', 'handoffs', 'owners'):
            try:
                child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
            except FileNotFoundError:
                return None
            os.close(directory)
            directory = child
            info = os.fstat(directory)
            if info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise RpcError('Handoff ownership directories must be private and owned')
        try:
            fd = os.open(thread_id + '.json', os.O_RDONLY | os.O_NOFOLLOW, dir_fd=directory)
        except FileNotFoundError:
            return None
        with os.fdopen(fd) as stream:
            info = os.fstat(stream.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise RpcError('Handoff ownership record must be private and owned')
            owner = json.load(stream)
        if not isinstance(owner, dict) or owner.get('threadId') != thread_id or owner.get('status') not in ('moving', 'committed'):
            raise RpcError('Invalid handoff ownership record')
        transaction = owner.get('transactionId')
        if not isinstance(transaction, str) or str(uuid.UUID(transaction)) != transaction:
            raise RpcError('Invalid handoff transaction identity')
        home = owner.get('codexHome')
        if not isinstance(home, str) or not os.path.isabs(home) or os.path.realpath(home) != home:
            raise RpcError('Invalid handoff owner home')
        return owner
    except (OSError, ValueError, TypeError) as error:
        raise RpcError('Cannot verify handoff ownership: ' + str(error)) from error
    finally:
        os.close(directory)


def check_handoff(thread_id, home, check_marker=True):
    owner = handoff_owner(thread_id)
    if owner:
        if owner['status'] == 'moving':
            raise RpcError('Conversation handoff is moving; native writes and attachment are paused')
        if not home or owner['codexHome'] != home:
            raise RpcError('Conversation belongs to another Codex home after handoff')
    if check_marker and home and (Path(home) / '.handoff-maintenance.json').exists():
        raise RpcError('Codex home is paused for handoff maintenance')
    return owner


class Journal:
    """One live adapter per stable session, with durable submission outcomes."""
    def __init__(self, path):
        self.path = Path(path).absolute()
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        parent = self.path.parent
        if str(parent.resolve()) != str(parent) or parent.stat().st_uid != os.getuid() or parent.stat().st_mode & 0o077:
            raise RuntimeError('Native state directory must be private, owned, and without symlinks')
        flags = os.O_RDWR | os.O_CREAT | getattr(os, 'O_NOFOLLOW', 0)
        self.lock_fd = os.open(str(self.path) + '.lock', flags, 0o600)
        try:
            info = os.fstat(self.lock_fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise RuntimeError('Unsafe native journal lock')
            fcntl.flock(self.lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
            if self.path.is_symlink(): raise RuntimeError('Native journal cannot be a symlink')
            self.data = json.loads(self.path.read_text()) if self.path.exists() else {'submissions': {}}
            if not isinstance(self.data, dict) or not isinstance(self.data.get('submissions'), dict):
                raise RuntimeError('Invalid native journal')
        except Exception:
            os.close(self.lock_fd); self.lock_fd = None
            raise
        self.lock = threading.RLock()

    def close(self):
        if self.lock_fd is not None:
            os.close(self.lock_fd); self.lock_fd = None

    def save(self):
        atomic_write(self.path, self.data)

    def record(self, key, value):
        with self.lock:
            previous = self.data['submissions'].get(key)
            self.data['submissions'][key] = value
            try:
                self.save()
            except Exception:
                # Keep memory consistent with the last durable outcome. In
                # particular, failed acceptance writes must remain pending.
                if previous is None:
                    self.data['submissions'].pop(key, None)
                else:
                    self.data['submissions'][key] = previous
                raise


class Adapter:
    def __init__(self, args):
        self.args = args
        self.client_lock_fd = None
        self.session = os.environ.get('AGENT_REMOTE_SESSION_ID') or args.session_id
        if not self.session: raise RuntimeError('A stable session ID is required')
        safe = hashlib.sha256(self.session.encode()).hexdigest()
        self.journal = Journal(Path(os.path.expanduser(args.state_dir)) / (safe + '.json'))
        self.thread_id = args.thread or self.journal.data.get('threadId')
        self.generation = os.environ.get('AGENT_REMOTE_CODEX_GENERATION') or self.journal.data.get('binding', {}).get('generation') or str(uuid.uuid4())
        configured_home = os.environ.get('CODEX_HOME')
        binding = {'codexHome': os.path.realpath(os.path.expanduser(configured_home)) if configured_home else self.journal.data.get('binding', {}).get('codexHome'), 'generation': self.generation}
        previous_binding = self.journal.data.get('binding')
        try:
            owner = check_handoff(self.thread_id, binding['codexHome'], check_marker=False)
            if previous_binding and previous_binding.get('codexHome') != binding['codexHome']:
                token = os.environ.get('AGENT_REMOTE_CODEX_HANDOFF')
                if not owner or owner['status'] != 'committed' or token != owner['transactionId']:
                    raise RuntimeError('Native session binding home changed; explicit handoff reconciliation is required')
                # The same durable thread moved. Keep every submission outcome,
                # including pending delivery evidence; old response channels died.
                self.journal.data.setdefault('bindingTransitions', []).append({
                    'from': previous_binding, 'to': binding,
                    'transactionId': token, 'at': time.time()})
                self.journal.data['requests'] = {}
                self.journal.data.pop('activeTurn', None)
                self.journal.data.pop('interruptedTurn', None)
        except Exception:
            self.journal.close()
            raise
        # A replacement daemon/allocation requires fresh native reconciliation.
        # Keep accepted and unknown submission outcomes; never restore old request IDs.
        if args.thread and self.journal.data.get('threadId') and args.thread != self.journal.data['threadId']:
            self.journal.close()
            raise RuntimeError('Native session is already bound to another thread')
        self.journal.data['binding'] = binding
        self.journal.save()
        prior_active = self.journal.data.get('activeTurn') or self.journal.data.get('interruptedTurn')
        expected_turn = os.environ.get('AGENT_REMOTE_CODEX_INTERRUPTED_TURN_ID')
        self.expected_interrupted = ({'id': expected_turn, 'generation': os.environ.get('AGENT_REMOTE_CODEX_INTERRUPTED_GENERATION')} if expected_turn else prior_active if prior_active and prior_active.get('generation') != self.generation else None)
        self.request_generation = self.generation + ':' + uuid.uuid4().hex
        self.state = {'createdHere': bool(self.thread_id and self.journal.data.get('createdThreadId') == self.thread_id), 'threadId': self.thread_id, 'generation': self.generation, 'requests': [], 'queue': [],
                      'contextUsage': {'tokens': None, 'state': 'waiting'},
                      'denials': [], 'modelSettingsScope': 'conversation', 'guardianOverrideSupported': False,
                      'guardianOverrideExplanation': 'Guardian denial override is not validated for this daemon. Review the denied action in mcodex.'}
        self.turn_id = None
        self.items = {}
        self.subagent_discoveries = set()
        self.subagent_sources = {}
        self.classified_child_turns = set()
        self.turn_item_keys = {}
        self.history_turns = {}
        self.live_items = {}
        self.live_completed = set()
        self.live_message_turns = set()
        self.finished_turns = set()
        self.last_report = None
        self.requests = {key: dict(value, restored=True, supported=False, explanation='Restored request: the native response channel has not been confirmed. Answer in mcodex or wait for Codex to reissue it.') for key, value in self.journal.data.get('requests', {}).items()}
        self.lock = threading.RLock()
        self.submit_lock = threading.Lock()
        self.ready = threading.Event()
        self.stopped = threading.Event()
        self.detached = False
        self.poll_error = None
        self.rpc = None
        self.last_turn_status = None
        self.early_events = []
        self.refresh_needed = threading.Event()

    def require_owner(self):
        return check_handoff(self.thread_id, self.journal.data.get('binding', {}).get('codexHome'))

    def acquire_client_lock(self):
        if self.client_lock_fd is not None:
            return
        value = self.journal.data.get('binding', {}).get('codexHome')
        home = Path(value or os.path.realpath(os.path.expanduser('~/.codex')))
        if not home.is_absolute() or home.resolve() != home or home.is_symlink():
            raise RpcError('Native client home must be canonical')
        info = home.stat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            raise RpcError('Native client home must be private and owned')
        fd = os.open(home / '.handoff-clients.lock', os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW, 0o600)
        try:
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
                raise RpcError('Native client lock must be private and owned')
            try:
                fcntl.flock(fd, fcntl.LOCK_SH | fcntl.LOCK_NB)
            except BlockingIOError as error:
                raise RpcError('Codex home is fenced for handoff maintenance') from error
            # Check only after taking the shared lock, closing the pause race.
            if (home / '.handoff-maintenance.json').exists():
                raise RpcError('Codex home is paused for handoff maintenance')
        except Exception:
            os.close(fd)
            raise
        self.client_lock_fd = fd

    def start(self):
        self.acquire_client_lock()
        self.require_owner()
        binary = os.path.expanduser(os.environ.get('AGENT_REMOTE_CODEX', self.args.codex))
        socket = os.environ.get('AGENT_REMOTE_CODEX_SOCKET', self.args.socket)
        version = subprocess.check_output([binary, '--version'], universal_newlines=True).strip()
        expected = os.environ.get('AGENT_REMOTE_CODEX_VERSION')
        if expected and version.split()[-1] != expected:
            raise RuntimeError('Managed daemon/proxy version mismatch')
        managed_version = version.split()[-1]
        if socket and managed_version not in MANAGED_COMPATIBLE_VERSIONS:
            raise RuntimeError('Managed Codex version ' + managed_version + ' has not been validated for this adapter. Keep using mcodex; review its generated schema and rerun the native compatibility probes before enabling phone attachment.')
        self.state['daemonVersion'] = managed_version
        self.state['node'] = os.environ.get('AGENT_REMOTE_CODEX_NODE')
        argv = [binary, 'app-server', 'proxy', '--sock', socket] if socket else [binary, 'app-server']
        self.rpc = Rpc(argv, self.on_event, websocket=bool(socket))
        initialized = self.rpc.initialize()
        home = initialized.get('codexHome') or (self.journal.data['binding']['codexHome'] if not socket else None)
        if not home and socket: raise RpcError('Managed daemon did not report its Codex home; native binding cannot be verified')
        home = os.path.realpath(os.path.expanduser(home or '~/.codex'))
        pinned_home = self.journal.data['binding']['codexHome']
        if pinned_home and pinned_home != home: raise RpcError('Managed daemon Codex home differs from this session binding')
        self.journal.data['binding']['codexHome'] = home; self.journal.save()
        self.state['codexHome'] = home
        self.require_owner()
        expected_parent = os.environ.get('AGENT_REMOTE_CODEX_PARENT_THREAD_ID')
        if expected_parent and not self.thread_id:
            raise RpcError('A native subagent attachment requires an existing thread')
        if self.thread_id:
            if expected_parent:
                child = self.rpc.call('thread/read', {'threadId': self.thread_id, 'includeTurns': False})['thread']
                spawn = self.thread_spawn(child)
                if child.get('id') != self.thread_id or spawn.get('parent_thread_id') != expected_parent:
                    raise RpcError('Native subagent parent thread does not match this session binding')
                self.state['parentThreadId'] = expected_parent
                if isinstance(spawn.get('agent_path'), str): self.state['agentPath'] = spawn['agent_path']
            try:
                result = self.rpc.call('thread/resume', {'threadId': self.thread_id, 'excludeTurns': True})
            except RpcError as error:
                if 'list_turns' in str(error):
                    raise RpcError('This daemon cannot reconcile paginated thread history (list_turns unsupported). Native attachment is unavailable; use mcodex until the daemon supports this history mode.')
                raise
        else:
            if self.journal.data.get('creating'):
                raise DeliveryUnknown('Thread creation was not acknowledged. Inspect native history before creating another conversation.')
            self.journal.data['creating'] = True; self.journal.save()
            try:
                result = self.rpc.call('thread/start', {'cwd': os.getcwd(), 'ephemeral': False, 'historyMode': 'legacy'})
            except RpcError:
                # An explicit refusal is not an ambiguous transport failure.
                self.journal.data['creating'] = False; self.journal.save()
                raise
            self.thread_id = result['thread']['id']
            self.state['createdHere'] = True
            self.journal.data.update(threadId=self.thread_id, createdThreadId=self.thread_id, creating=False); self.journal.save()
        self.state.update(threadId=self.thread_id, model=result.get('model'), effort=result.get('reasoningEffort'),
                          approvalPolicy=result.get('approvalPolicy'), approvalsReviewer=result.get('approvalsReviewer'),
                          sandboxPolicy=result.get('sandbox'), cwd=result.get('cwd'))
        with self.lock:
            self.ready.set()
            events, self.early_events = self.early_events, []
            for event in events: self.on_event(event)
            self.reconcile()
        self.report()
        threading.Thread(target=self.poll, daemon=True).start()

    def poll(self):
        last_refresh = last_full = time.monotonic()
        while not self.stopped.wait(0.25):
            if not self.refresh_needed.is_set() and time.monotonic() - last_refresh < 5:
                continue
            full = self.refresh_needed.is_set() or time.monotonic() - last_full >= FULL_RECONCILE_SECONDS
            self.refresh_needed.clear()
            last_refresh = time.monotonic()
            try:
                if full or not self.observe():
                    self.reconcile()
                    last_full = last_refresh
                self.poll_error = None
                if self.detached and not self.turn_id and not self.requests and not self.state.get('queue') and not self.state.get('busyUnknown'):
                    self.stopped.set()
                    return
            except Exception as error:
                # Any failure here (a journal write hitting ENOSPC, a malformed
                # item) must not end live updates for the rest of the session.
                # Retry on the next tick, and say so once rather than every 5s.
                message = str(error) or type(error).__name__
                if message != self.poll_error:
                    self.poll_error = message
                    emit({'type': 'notice', 'message': message, 'level': 'warn'})
                if self.rpc.closed: self.stopped.set(); return

    def reconcile(self):
        with self.lock:
            return self._reconcile()

    def _reconcile(self):
        try:
            data = self.rpc.call('thread/read', {'threadId': self.thread_id, 'includeTurns': True})['thread']
        except RpcError as error:
            if 'not materialized' not in str(error): raise
            # Fresh durable legacy threads have no rollout until their first user item.
            # Metadata still supplies status; unknown active turns remain unsendable.
            data = self.rpc.call('thread/read', {'threadId': self.thread_id, 'includeTurns': False})['thread']
        turns = data.get('turns', [])
        if data.get('historyMode') == 'paginated':
            turns = []; cursor = None
            while True:
                params = {'threadId': self.thread_id, 'limit': 100, 'itemsView': 'full', 'sortDirection': 'asc'}
                if cursor: params['cursor'] = cursor
                page = self.rpc.call('thread/turns/list', params)
                turns.extend(page.get('data', [])); cursor = page.get('nextCursor')
                if not cursor: break
        active = None
        self.classify_inherited_turns(turns)
        for turn in turns:
            if turn.get('status') == 'inProgress': active = turn['id']
            self.history_turns[turn['id']] = turn
            complete = turn.get('status') != 'inProgress'
            if complete:
                self.finished_turns.add(turn['id'])
                self.live_message_turns.discard(turn['id'])
                self.finish_live_activity(turn['id'], turn.get('status'))
            self.project_turn(turn)
        completed_turns = {turn['id'] for turn in turns if turn.get('status') in ('completed', 'failed', 'interrupted')}
        removed = [key for key, request in self.requests.items() if request.get('turnId') in completed_turns]
        for key in removed:
            request = self.requests.pop(key)
            emit({'type': 'native_resolved', 'requestId': request['id']})
        if removed: self.save_requests()
        status = data.get('status', {})
        if not isinstance(status, dict): status = {'type': status}
        if status.get('type') == 'active' and active is None:
            # A server that omits its live turn cannot safely accept steer/stop.
            self.state['busyUnknown'] = True
        else: self.state['busyUnknown'] = False
        with self.lock:
            previous = self.turn_id
            self.turn_id = active
            if turns:
                self.last_turn_status = turns[-1].get('status')
                self.state['lastTurnStatus'] = self.last_turn_status
                self.state['interrupted'] = self.last_turn_status in ('interrupted', 'failed')
            self.apply_settings(data)
        if active:
            self.state['interrupted'] = False
        elif self.expected_interrupted and self.last_turn_status != 'completed':
            self.state['interrupted'] = True
            self.state['interruptedTurnId'] = self.expected_interrupted['id']
            self.state['interruptionExplanation'] = 'The prior native turn did not finish before the runtime was replaced. Continue explicitly when ready.'
        self.state['canContinue'] = bool(self.state.get('interrupted') and not active)
        self.persist_runtime_state()
        if active and active != previous: emit({'type': 'agent_start'})
        if previous and not active: emit({'type': 'agent_end'})
        self.read_queue()
        self.report()

    def classify_inherited_turns(self, turns):
        """Forked context keeps the parent's turn IDs; never match message text."""
        parent = self.state.get('parentThreadId')
        if not parent: return
        ids = {turn['id'] for turn in turns}
        inherited = set(self.journal.data.get('inheritedTurnIds', []))
        if not ids.issubset(self.classified_child_turns):
            data = self.rpc.call('thread/read', {'threadId': parent, 'includeTurns': True})['thread']
            if data.get('id') != parent: raise RpcError('Parent history identity mismatch')
            parent_turns = data.get('turns', [])
            if data.get('historyMode') == 'paginated':
                parent_turns = []; cursor = None
                while True:
                    params = {'threadId': parent, 'limit': 100, 'itemsView': 'full', 'sortDirection': 'asc'}
                    if cursor: params['cursor'] = cursor
                    page = self.rpc.call('thread/turns/list', params)
                    parent_turns.extend(page.get('data', [])); cursor = page.get('nextCursor')
                    if not cursor: break
            inherited.update(ids.intersection(turn['id'] for turn in parent_turns))
            self.classified_child_turns.update(ids)
            self.journal.data['inheritedTurnIds'] = sorted(inherited)
            self.journal.save()
        self.state['inheritedTurnIds'] = sorted(inherited)

    def observe(self):
        """Periodic check without the transcript: True if nothing needs a full read.

        thread/read with turns carries every item of the conversation. Between
        notifications the change that can be missed is a turn starting or ending,
        so compare only that, and leave anything else to the full reconcile.
        """
        with self.lock:
            data = self.rpc.call('thread/read', {'threadId': self.thread_id, 'includeTurns': False})['thread']
            status = data.get('status', {})
            if not isinstance(status, dict): status = {'type': status}
            kind = status.get('type')
            if kind not in ('active', 'idle') or self.state.get('busyUnknown') or (kind == 'active') != bool(self.turn_id):
                return False
            self.apply_settings(data)
            self.read_queue()
            self.report()
            return True

    def apply_settings(self, data):
        previous_model = self.state.get('model')
        self.state.update(model=data.get('model', self.state.get('model')),
                          effort=data.get('reasoningEffort', self.state.get('effort')),
                          approvalPolicy=data.get('approvalPolicy', self.state.get('approvalPolicy')),
                          approvalsReviewer=data.get('approvalsReviewer', self.state.get('approvalsReviewer')),
                          sandboxPolicy=data.get('sandboxPolicy', data.get('sandbox', self.state.get('sandboxPolicy'))))
        if previous_model != self.state.get('model'): self.reset_context_usage()

    def reset_context_usage(self, state='waiting'):
        self.state['contextUsage'] = {'tokens': None, 'state': state}
        if self.state.get('model'):
            self.state['contextUsage']['model'] = 'openai/' + self.state['model']

    def update_context_usage(self, usage):
        # The cumulative total is billing, not current context occupancy. Cache
        # and reasoning subtotals are already included in last.totalTokens.
        last = usage.get('last') if isinstance(usage, dict) else None
        tokens = last.get('totalTokens') if isinstance(last, dict) else None
        limit = usage.get('modelContextWindow') if isinstance(usage, dict) else None
        if type(tokens) is not int or tokens < 0 or not self.state.get('model'):
            self.reset_context_usage()
            return
        self.reset_context_usage()
        snapshot = self.state['contextUsage']
        snapshot.update(lastRequest=last, sessionUsage=usage.get('total'))
        if type(limit) is int and limit > 0:
            snapshot.update(tokens=tokens, contextWindow=limit, state='ready',
                            updatedAt=int(time.time() * 1000))

    def read_queue(self):
        queue = self.rpc.call('thread/queue/list', {'threadId': self.thread_id})
        self.state['queue'] = queue.get('data', queue.get('submissions', queue.get('items', [])))

    def report(self):
        with self.lock:
            self.state.update(turnId=self.turn_id, requests=list(self.requests.values()))
            native = dict(self.state)
        signature = json.dumps(native, sort_keys=True)
        if self.last_report == signature: return
        self.last_report = signature
        emit({'type': 'native_state', 'data': native})
        emit({'type': 'response', 'id': 'agent-remote:get_state', 'success': True, 'data': self.get_state()})

    def get_state(self):
        self.state.update(turnId=self.turn_id, requests=list(self.requests.values()))
        return {'sessionFile': self.thread_id, 'isStreaming': bool(self.turn_id or self.state.get('busyUnknown')),
                'model': {'provider': 'openai', 'id': self.state.get('model') or ''},
                'thinkingLevel': self.state.get('effort'), 'atomicModelSelection': True, 'native': dict(self.state)}

    def project_turn(self, turn):
        """Choose one message-ID namespace; live activity is retained separately.

        Legacy thread/read synthesizes item-N IDs and can omit tools/reasoning.
        While streaming, live messages replace the saved view of this turn.
        Once complete, authoritative history replaces live message aliases.
        No text matching is used to infer either identity or prompt acceptance.
        """
        turn_id = turn['id']
        if turn_id in self.state.get('inheritedTurnIds', []): return
        complete = turn.get('status') != 'inProgress'
        live = turn_id in self.live_message_turns and not complete
        items = [item for item in turn.get('items', []) if not live or item.get('type') == 'userMessage']
        if live:
            items += [item for (tid, _), item in self.live_items.items()
                      if tid == turn_id and item.get('type') == 'agentMessage']
        prefix = self.thread_id + '/' + turn_id + '/'
        keys = [prefix + item['id'] for item in items
                if item.get('id') and item.get('type') in ('userMessage', 'agentMessage')]
        if self.turn_item_keys.get(turn_id) != keys:
            emit({'type': 'native_turn_snapshot', 'threadId': self.thread_id,
                  'turnId': turn_id, 'keys': keys, 'preserveActivity': True,
                  'messageRoles': {prefix + item['id']: item['type'] for item in items
                                   if item.get('id') and item.get('type') in ('userMessage', 'agentMessage')}})
            self.turn_item_keys[turn_id] = keys
            for key, (_, item) in list(self.items.items()):
                if key.startswith(prefix) and key not in keys and item.get('type') in ('userMessage', 'agentMessage'):
                    self.items.pop(key)
        live_kinds = {item.get('type') for (tid, _), item in self.live_items.items() if tid == turn_id}
        for item in items:
            kind = item.get('type')
            if kind not in ('userMessage', 'agentMessage') and kind in live_kinds:
                continue  # Preserve native live tools instead of synthetic history aliases.
            done = complete or (turn_id, item.get('id')) in self.live_completed
            self.project(item, turn_id, done)

    def finish_live_activity(self, turn_id, status=None):
        # Legacy history may omit these items entirely. Settle their last live
        # snapshots even when no item/completed notification reached us.
        for (tid, item_id), item in self.live_items.items():
            if tid == turn_id and item.get('type') != 'agentMessage':
                if (tid, item_id) not in self.live_completed and status in ('interrupted', 'failed'):
                    item = dict(item, status='interrupted')
                    self.live_items[(tid, item_id)] = item
                self.live_completed.add((tid, item_id))
                self.project(item, tid, True)

    def live_item(self, item, turn_id, completed=False):
        if not item.get('id') or turn_id in self.finished_turns:
            return
        if item.get('type') == 'userMessage':
            self.refresh_needed.set()
            return  # Only the authoritative user item supplies the receipt correlation.
        key = (turn_id, item['id'])
        if key in self.live_completed:
            return
        previous = self.live_items.get(key, {})
        item = dict(previous, **item)
        if completed:
            # Some completion notifications carry metadata but omit the streamed
            # body. Do not erase exposed reasoning or output already received.
            for field in ('summary', 'content', 'aggregatedOutput', 'text'):
                if not item.get(field) and previous.get(field):
                    item[field] = previous[field]
        self.live_items[key] = dict(item)
        if completed: self.live_completed.add(key)
        if item.get('type') == 'agentMessage':
            self.live_message_turns.add(turn_id)
            turn = self.history_turns.get(turn_id, {'id': turn_id, 'status': 'inProgress', 'items': []})
            self.project_turn(turn)
        else:
            self.project(item, turn_id, completed)

    def live_delta(self, method, params):
        turn_id, item_id = params.get('turnId'), params.get('itemId')
        if not turn_id or not item_id or turn_id in self.finished_turns or (turn_id, item_id) in self.live_completed:
            return
        delta = params.get('delta', '')
        if not isinstance(delta, str): return
        kind = {'item/agentMessage/delta': 'agentMessage', 'item/plan/delta': 'plan',
                'item/commandExecution/outputDelta': 'commandExecution',
                'item/fileChange/outputDelta': 'fileChange',
                'item/mcpToolCall/progress': 'mcpToolCall'}.get(method, 'reasoning')
        item = dict(self.live_items.get((turn_id, item_id), {'id': item_id, 'type': kind}))
        if kind in ('agentMessage', 'plan'):
            item['text'] = item.get('text', '') + delta
        elif kind == 'reasoning':
            field = 'summary' if 'summary' in method else 'content'
            index = params.get('summaryIndex' if field == 'summary' else 'contentIndex', 0)
            if not isinstance(index, int) or not 0 <= index < 1024: return
            parts = list(item.get(field) or [])
            while len(parts) <= index: parts.append('')
            parts[index] += delta
            item[field] = parts
        elif kind == 'mcpToolCall':
            item['aggregatedOutput'] = params.get('message', '')
        else:
            item['aggregatedOutput'] = item.get('aggregatedOutput', '') + delta
        self.live_item(item, turn_id)

    @staticmethod
    def thread_spawn(thread):
        source = thread.get('source')
        subagent = source.get('subAgent') if isinstance(source, dict) else None
        spawn = subagent.get('thread_spawn') if isinstance(subagent, dict) else None
        return spawn if isinstance(spawn, dict) else {}

    def discover_subagents(self, item, tool_call_id):
        kind = item.get('type')
        if kind == 'subAgentActivity':
            candidates = [item.get('agentThreadId')]
        elif kind == 'collabAgentToolCall':
            if item.get('senderThreadId') != self.thread_id: return
            candidates = item.get('receiverThreadIds', [])
            if not isinstance(candidates, list): return
        else:
            return
        for child_id in candidates:
            if (not isinstance(child_id, str) or not child_id or child_id == self.thread_id
                    or '/' in child_id or child_id in ('.', '..')):
                continue
            spawn = self.subagent_sources.get(child_id)
            if spawn is None:
                try:
                    child = self.rpc.call('thread/read', {'threadId': child_id, 'includeTurns': False})['thread']
                except (RpcError, DeliveryUnknown, KeyError):
                    # A just-spawned thread can become readable on the next
                    # snapshot. Do not mark failed discovery as already emitted.
                    continue
                spawn = self.thread_spawn(child)
                if child.get('id') != child_id or spawn.get('parent_thread_id') != self.thread_id:
                    continue
                self.subagent_sources[child_id] = spawn
            event = {'type': 'native_subagent', 'parentThreadId': self.thread_id,
                     'threadId': child_id, 'toolCallId': tool_call_id}
            for field, value in (('agentPath', item.get('agentPath') or spawn.get('agent_path')),
                                 ('model', item.get('model')), ('effort', item.get('reasoningEffort'))):
                if isinstance(value, str) and value: event[field] = value
            # Activity completion describes this activity, never child liveness.
            if kind == 'subAgentActivity' and item.get('kind') in ('started', 'interacted', 'interrupted', 'completed'):
                event['kind'] = item['kind']
            discovery = json.dumps(event, sort_keys=True)
            if discovery not in self.subagent_discoveries:
                self.subagent_discoveries.add(discovery)
                emit(event)

    def project(self, item, turn_id, completed=False):
        if turn_id in self.state.get('inheritedTurnIds', []): return
        item_id = item.get('id')
        if not item_id: return
        kind = item.get('type')
        key = self.thread_id + '/' + turn_id + '/' + item_id
        self.discover_subagents(item, key)
        revision = hashlib.sha256(json.dumps([item, bool(completed)], sort_keys=True).encode()).hexdigest()
        with self.lock:
            old = self.items.get(key)
            if old and old[0] == revision: return
            self.items[key] = (revision, dict(item))
        base = {'nativeKey': key, 'nativeRevision': revision,
                'nativeActivity': kind not in ('userMessage', 'agentMessage')}
        if kind == 'userMessage':
            text = '\n'.join(x.get('text', '') for x in item.get('content', []) if x.get('type') == 'text')
            emit(dict(base, type='user_message', text=text, requestId=item.get('clientId') or item.get('clientUserMessageId')))
        elif kind in ('agentMessage', 'reasoning', 'plan'):
            if kind == 'reasoning':
                text = '\n'.join(value if isinstance(value, str) else value.get('text', '')
                                 for value in (item.get('summary', []) or item.get('content', [])))
                blocks = [{'type': 'thinking', 'thinking': text}]
            else: blocks = [{'type': 'text', 'text': item.get('text', '')}]
            emit(dict(base, type='message_end' if completed else 'message_update',
                      message={'role': 'assistant', 'content': blocks, 'timestamp': int(time.time()*1000)}))
        else:
            done = completed or item.get('status') in ('completed', 'failed', 'declined') or kind == 'functionCallOutput'
            event = 'tool_execution_end' if done else 'tool_execution_update' if old else 'tool_execution_start'
            arguments = item.get('arguments')
            args = arguments if isinstance(arguments, dict) else {'input': arguments} if arguments is not None else {}
            if item.get('command'): args['command'] = item['command']
            if item.get('changes'): args['changes'] = item['changes']
            if item.get('query'): args['query'] = item['query']
            output = item.get('aggregatedOutput')
            if output is None: output = item.get('result', item.get('output', item.get('contentItems')))
            if not isinstance(output, str): output = json.dumps(output if output is not None else item, ensure_ascii=False)
            result = {'content': [{'type': 'text', 'text': output}]}
            emit(dict(base, type=event, toolCallId=key, toolName=item.get('tool') or item.get('name') or kind,
                      args=args, **({'partialResult': result} if event == 'tool_execution_update' else {'result': result}),
                      nativeStopped=item.get('status') == 'interrupted',
                      isError=item.get('status') in ('failed', 'declined') or item.get('success') is False))

    def on_event(self, event):
        with self.lock:
            if not self.ready.is_set():
                self.early_events.append(event)
                return
            return self._on_event(event)

    def _on_event(self, event):
        method = event.get('method', '')
        p = event.get('params') or {}
        if not isinstance(p, dict): return
        if p.get('threadId') and p['threadId'] != self.thread_id:
            return
        if 'id' in event and method:
            # Foreign/unscoped broadcast requests belong to another subscriber.
            if p.get('threadId') != self.thread_id: return
            supported = supported_request(method)
            request = {'id': event['id'], 'method': method, 'params': p, 'generation': self.request_generation,
                       'turnId': p.get('turnId') or self.turn_id, 'supported': supported}
            if not supported: request['explanation'] = 'This native request cannot be answered here. Answer in mcodex.'
            # A fresh replay validates the current response channel; discard an
            # equivalent read-only card restored from the previous proxy.
            for key, old in list(self.requests.items()):
                if old.get('restored') and old['method'] == method and old['params'] == p:
                    self.requests.pop(key, None)
            with self.lock: self.requests[str(event['id'])] = request
            self.save_requests()
            emit({'type': 'native_request', 'request': request}); self.report(); return
        if method == 'serverRequest/resolved':
            with self.lock: self.requests.pop(str(p.get('requestId')), None)
            self.save_requests()
            emit({'type': 'native_resolved', 'requestId': p.get('requestId')}); self.report()
        elif method == 'turn/started':
            self.turn_id = p['turn']['id']; self.state['interrupted'] = False; self.state['canContinue'] = False
            self.expected_interrupted = None
            self.persist_runtime_state()
            emit({'type': 'agent_start'}); self.report()
        elif method == 'turn/completed':
            turn = p['turn']
            self.finished_turns.add(turn['id'])
            self.finish_live_activity(turn['id'], turn.get('status'))
            self.last_turn_status = turn.get('status')
            self.state['lastTurnStatus'] = self.last_turn_status
            self.refresh_needed.set()
            for key, request in list(self.requests.items()):
                if request.get('turnId') == turn['id']:
                    self.requests.pop(key, None)
                    emit({'type': 'native_resolved', 'requestId': request['id']})
            self.save_requests()
            if self.turn_id == turn['id']:
                self.turn_id = None
                self.state['interrupted'] = turn.get('status') in ('interrupted', 'failed')
                if self.state['interrupted']: self.state['interruptedTurnId'] = turn['id']
                self.state['canContinue'] = self.state['interrupted']
                self.persist_runtime_state()
                emit({'type': 'agent_end'})
            self.report()
        elif method in ('item/started', 'item/completed'):
            if p['item'].get('type') == 'contextCompaction':
                self.reset_context_usage('compacting')
                self.report()
            self.live_item(p['item'], p['turnId'], method == 'item/completed')
        elif method in ('item/agentMessage/delta', 'item/plan/delta',
                        'item/reasoning/summaryTextDelta', 'item/reasoning/textDelta',
                        'item/commandExecution/outputDelta', 'item/fileChange/outputDelta',
                        'item/mcpToolCall/progress'):
            self.live_delta(method, p)
        elif method == 'turn/plan/updated':
            plan = '\n'.join(f"{step.get('status', '')}: {step.get('step', '')}" for step in p.get('plan', []))
            self.live_item({'id': 'turn-plan', 'type': 'plan', 'text': plan}, p['turnId'])
        elif method == 'thread/settings/updated':
            settings = p.get('threadSettings') or {}
            previous_model = self.state.get('model')
            for key in ('model', 'effort', 'approvalPolicy', 'approvalsReviewer', 'sandboxPolicy', 'cwd'):
                if key in settings: self.state[key] = settings[key]
            if previous_model != self.state.get('model'): self.reset_context_usage()
            self.report()
            self.refresh_needed.set()
        elif method in ('thread/queue/changed', 'thread/status/changed'):
            self.refresh_needed.set()
        elif method in ('item/autoApprovalReview/started', 'item/autoApprovalReview/completed') or 'guardian' in method.lower():
            emit({'type': 'native_review', 'method': method, 'params': p})
            review = p.get('review') or p.get('item', {}).get('review') or {}
            self.state['review'] = {'method': method, 'params': p}
            if review.get('status') in ('denied', 'rejected') or review.get('decision') in ('deny', 'denied'):
                self.state['denials'].append(p); self.report()
        elif method == 'thread/tokenUsage/updated':
            self.state['tokenUsage'] = p.get('tokenUsage')
            self.update_context_usage(p.get('tokenUsage'))
            self.report()
        elif method == 'thread/compacted':
            self.reset_context_usage('compacting')
            self.report()
        elif method == 'error':
            emit({'type': 'notice', 'message': json.dumps(p), 'level': 'error'})

    def submit(self, command):
        with self.submit_lock, self.lock:
            self.require_owner()
            request_id = command.get('requestId') or command.get('clientUserMessageId')
            if not request_id: raise RpcError('A stable client request ID is required')
            digest = hashlib.sha256(command['message'].encode()).hexdigest()
            old = self.journal.data['submissions'].get(request_id)
            if old:
                if old['digest'] != digest: raise RpcError('Submission ID already belongs to different input')
                if old['status'] == 'accepted': return old['result']
                if old['status'] == 'rejected': raise RpcError(old['error'])
                raise DeliveryUnknown('Delivery unconfirmed. Inspect the conversation before explicitly retrying.')
            self.reconcile()
            if self.state.get('busyUnknown'): raise RpcError('Native active turn identity is unavailable; reconnect before sending')
            if self.state.get('queue'): raise RpcError('Queued in Codex. Wait for queued work before sending this draft.')
            params = {'threadId': self.thread_id, 'clientUserMessageId': request_id,
                      'input': [{'type': 'text', 'text': command['message']}]}
            method = 'turn/steer' if self.turn_id else 'turn/start'
            if self.turn_id: params['expectedTurnId'] = command.get('expectedTurnId') or self.turn_id
            self.journal.record(request_id, {'digest': digest, 'status': 'pending', 'generation': self.generation})
            try:
                self.require_owner()
            except RpcError as error:
                self.journal.record(request_id, {'digest': digest, 'status': 'rejected', 'error': str(error)})
                raise
            try:
                reply = self.rpc.call(method, params)
            except RpcError as error:
                self.journal.record(request_id, {'digest': digest, 'status': 'rejected', 'error': str(error)})
                raise
            except Exception as error:
                raise DeliveryUnknown('Delivery unconfirmed after native dispatch: ' + str(error)) from error
            try:
                turn_id = reply.get('turnId') or reply.get('turn', {}).get('id')
                if not isinstance(turn_id, str) or not turn_id:
                    raise ValueError('Native acknowledgement has no turn identity')
                result = {'nativeAccepted': True, 'turnId': turn_id}
                self.expected_interrupted = None
                self.state['interrupted'] = False
                self.journal.data.pop('interruptedTurn', None)
                self.journal.record(request_id, {'digest': digest, 'status': 'accepted', 'result': result})
            except Exception as error:
                raise DeliveryUnknown('Delivery unconfirmed: native acceptance could not be recorded: ' + str(error)) from error
            return result

    def command(self, command):
        kind = command.get('type')
        if kind in ('prompt', 'abort', 'native_reply', 'native_action', 'set_model', 'set_thinking_level'):
            if os.environ.get('AGENT_REMOTE_CODEX_READ_ONLY') == '1':
                raise RpcError('This Codex subagent view is read-only. Send instructions in the parent conversation.')
            self.require_owner()
        if kind == 'get_state': return self.get_state()
        if kind == 'prompt': return self.submit(command)
        if kind == 'abort':
            with self.lock:
                observed = command.get('expectedTurnId') or self.turn_id
                if self.state.get('busyUnknown'): raise RpcError('Cannot interrupt without an observed native turn identity')
                if observed:
                    self.require_owner()
                    return self.rpc.call('turn/interrupt', {'threadId': self.thread_id, 'turnId': observed})
                return {}
        if kind == 'detach': self.detach(); return {}
        if kind == 'reattach':
            # A resumed hub session reopens this same process; cancel the detach
            # an earlier archive left pending, or it stops once the turn idles.
            if self.stopped.is_set(): raise RpcError('Native adapter is already stopping')
            self.detached = False
            return {}
        if kind == 'get_available_models':
            models = []
            cursor = None
            seen = set()
            while True:
                page = self.rpc.call('model/list', {'includeHidden': False, 'limit': 100, 'cursor': cursor})
                models.extend(page['data'])
                cursor = page.get('nextCursor')
                if not cursor:
                    break
                if cursor in seen:
                    raise RpcError('Codex repeated a model catalog page')
                seen.add(cursor)
            return {'models': [{'provider': 'openai', 'id': m['model'], 'name': m.get('displayName', m['model']),
                                'description': m.get('description'), 'isDefault': m.get('isDefault') is True,
                                'reasoning': True, 'reasoningLevels': [x['reasoningEffort'] for x in m.get('supportedReasoningEfforts', [])]} for m in models]}
        if kind in ('set_model', 'set_thinking_level'):
            with self.lock:
                self.reconcile()
                if self.turn_id or self.state.get('busyUnknown') or self.state.get('queue'):
                    raise RpcError('Change conversation settings after current and queued work completes')
                params = {'threadId': self.thread_id}
                if kind == 'set_model': params['model'] = command['modelId']
                effort = command.get('reasoning', command.get('thinkingLevel', command.get('level')))
                if effort: params['effort'] = effort
                self.require_owner()
                self.rpc.call('thread/settings/update', params)
                if 'model' in params: self.apply_settings({'model': params['model']})
                if 'effort' in params: self.state['effort'] = params['effort']
                self.reconcile()
                return self.get_state()
        if kind == 'get_session_stats':
            with self.lock: return {'contextUsage': dict(self.state['contextUsage'])}
        if kind == 'native_reply':
            key = str(command.get('requestId'))
            with self.lock: request = self.requests.get(key)
            if not request: raise RpcError('This request is no longer pending')
            if request.get('restored') or not request.get('supported', True): raise RpcError(request.get('explanation', 'Answer this request in mcodex'))
            result = command.get('result')
            validate_reply(request, result)
            if command.get('generation') != request['generation']: raise RpcError('Stale or missing native request generation')
            if command.get('turnId') != request.get('turnId'): raise RpcError('Stale or missing native request turn')
            if request.get('responded'): raise RpcError('A response to this request was already sent')
            self.require_owner()
            self.rpc.send({'id': request['id'], 'result': result})
            request['responded'] = True
            self.save_requests()
            # Keep until serverRequest/resolved confirms it.
            return {}
        if kind == 'native_action':
            if command.get('action') == 'continue':
                return self.submit(dict(command, message='Continue.'))
            if command.get('action') == 'guardian_override':
                raise RpcError(self.state['guardianOverrideExplanation'])
        raise RpcError('Unsupported native command: ' + str(kind))

    def persist_runtime_state(self):
        active = {'id': self.turn_id, 'generation': self.generation} if self.turn_id else None
        interrupted = (self.expected_interrupted or {'id': self.state.get('interruptedTurnId'), 'generation': self.generation}) if self.state.get('interrupted') else None
        if self.journal.data.get('activeTurn') != active or self.journal.data.get('interruptedTurn') != interrupted:
            self.journal.data.update(activeTurn=active, interruptedTurn=interrupted)
            self.journal.save()

    def save_requests(self):
        self.journal.data['requests'] = self.requests
        self.journal.save()

    def detach(self):
        self.detached = True
        # Keep the subscriber alive while native work or approvals need it.
        if not self.turn_id and not self.requests and not self.state.get('queue') and not self.state.get('busyUnknown'):
            self.stopped.set()

    def close(self):
        try:
            if self.rpc: self.rpc.close()
        finally:
            if self.client_lock_fd is not None:
                os.close(self.client_lock_fd)
                self.client_lock_fd = None
            self.journal.close()


def supported_request(method):
    return method in ('item/commandExecution/requestApproval', 'item/fileChange/requestApproval',
                      'item/tool/requestUserInput', 'item/permissions/requestApproval', 'mcpServer/elicitation/request')


def validate_reply(request, result):
    if not isinstance(result, dict): raise RpcError('Invalid native response')
    method = request['method']; params = request['params']
    if method == 'item/permissions/requestApproval':
        if not isinstance(result.get('permissions'), dict) or result.get('permissions') not in ({}, params.get('permissions')) or result.get('scope', 'turn') not in ('turn', 'session'):
            raise RpcError('Only the requested permissions may be granted')
    elif method.endswith('/requestApproval') and 'decision' in result:
        choices = params.get('availableDecisions')
        if choices is None and method in ('item/commandExecution/requestApproval', 'item/fileChange/requestApproval'):
            choices = ['accept', 'acceptForSession', 'decline', 'cancel']
        if not isinstance(choices, list): raise RpcError('Invalid decision schema')
        if result['decision'] not in choices: raise RpcError('Decision was not offered by Codex')
    elif method.endswith('/requestUserInput'):
        answers = result.get('answers')
        if not isinstance(answers, dict) or set(answers) - {q['id'] for q in params.get('questions', [])}:
            raise RpcError('Invalid question answers')
        for answer in answers.values():
            if not isinstance(answer, dict) or not isinstance(answer.get('answers'), list) or not all(isinstance(text, str) for text in answer['answers']):
                raise RpcError('Invalid question answer content')
    elif method == 'mcpServer/elicitation/request':
        if result.get('action') not in ('accept', 'decline', 'cancel'): raise RpcError('Invalid elicitation action')
    else: raise RpcError('Unsupported request type; answer it in mcodex')


def serve_commands(adapter, stream):
    # The only reader of stdin. If any failure escaped it the process would stay
    # up but deaf: every later prompt, abort and reply would time out while the
    # session still looked attached.
    try:
        for line in stream:
            try: command = json.loads(line)
            except ValueError: continue
            if not isinstance(command, dict): continue
            try: response = {'success': True, 'data': adapter.command(command)}
            except DeliveryUnknown as error: response = {'success': False, 'error': str(error), 'code': 'delivery_unconfirmed'}
            except Exception as error: response = {'success': False, 'error': str(error) or type(error).__name__}
            emit(dict(response, type='response', id=command.get('id')))
    finally:
        adapter.detach()


def default_state_dir():
    # HOME is a trusted process setting and often aliases shared storage.
    # Canonicalize only this default; explicit state-dir paths keep strict checks.
    return str(Path.home().resolve() / '.agent-remote' / 'native-submissions')


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--codex', default='codex'); parser.add_argument('--socket', default='')
    parser.add_argument('--thread', default=''); parser.add_argument('--session-id', default='')
    parser.add_argument('--state-dir', default=default_state_dir())
    args = parser.parse_args(); adapter = Adapter(args)
    def stop(*_): adapter.detach()
    signal.signal(signal.SIGTERM, stop); signal.signal(signal.SIGINT, stop)
    try:
        adapter.start()
        threading.Thread(target=serve_commands, args=(adapter, sys.stdin), daemon=True).start()
        adapter.stopped.wait()
    finally:
        adapter.close()


if __name__ == '__main__':
    try: main()
    except Exception as error:
        sys.stderr.write('native Codex: ' + str(error) + '\n'); sys.exit(1)
