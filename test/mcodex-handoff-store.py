#!/usr/bin/env python3
"""Offline handoff tests; no network, daemon, or real Codex home access."""
import fcntl
import importlib.util
import json
import os
from pathlib import Path
import socket
import sqlite3
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('store', Path(__file__).resolve().parents[1] / 'cluster/mcodex-handoff-store.py')
store = importlib.util.module_from_spec(spec)
spec.loader.exec_module(store)
THREAD = '11111111-1111-4111-8111-111111111111'
OTHER = '22222222-2222-4222-8222-222222222222'


class Handoff(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(dir='/tmp')
        self.root = Path(self.temp.name).resolve()
        self.nodes = self.root / 'nodes'
        self.bundle = self.root / 'handoffs' / OTHER / 'bundle'
        self.source = self.nodes / 'source'
        self.target = self.nodes / 'target'
        self.locks = []
        for home in (self.source, self.target):
            home.mkdir(parents=True, mode=0o700)
            lock = (home / '.persistent-job.lock').open('a')
            os.chmod(lock.name, 0o600)
            fcntl.flock(lock, fcntl.LOCK_EX)
            self.locks.append(lock)
            with sqlite3.connect(home / store.DATABASES[0]) as c:
                c.executescript('''CREATE TABLE threads(id TEXT PRIMARY KEY,rollout_path TEXT,cli_version TEXT,model TEXT,reasoning_effort TEXT,project_id TEXT,thread_section_id TEXT,created_at_ms INTEGER DEFAULT 0,updated_at INTEGER DEFAULT 0,updated_at_ms INTEGER DEFAULT 0);
                CREATE TABLE thread_dynamic_tools(thread_id TEXT,name TEXT);
                CREATE TABLE thread_attachments(thread_id TEXT,payload TEXT);
                CREATE TABLE thread_spawn_edges(parent_thread_id TEXT,child_thread_id TEXT);''')
            with sqlite3.connect(home / store.DATABASES[1]) as c:
                for table in store.HISTORY:
                    c.execute('CREATE TABLE ' + table + '(thread_id TEXT PRIMARY KEY,value TEXT)')
        self.add(self.source, THREAD, 'new')
        self.add(self.target, OTHER, 'unrelated')

    def tearDown(self):
        for lock in self.locks:
            lock.close()
        self.temp.cleanup()

    def add(self, home, thread, content):
        path = home / 'sessions' / ('rollout-2026-10-24T00-00-00-' + thread + '.jsonl')
        path.parent.mkdir(exist_ok=True)
        path.write_text(json.dumps({'type':'session_meta','payload':{'id':thread}}) + '\n' + content + '\n')
        with sqlite3.connect(home / store.DATABASES[0]) as c:
            c.execute('INSERT INTO threads(id,rollout_path,cli_version,model,reasoning_effort,project_id,thread_section_id) VALUES(?,?,?,?,?,?,?)', (thread,str(path),store.VERSION,'gpt-6','high',None,None))
        with sqlite3.connect(home / store.DATABASES[1]) as c:
            for table in store.HISTORY:
                c.execute('INSERT INTO ' + table + ' VALUES(?,?)',(thread,content))

    def call(self, operation, home=None, **kwargs):
        home = home or self.source
        policy = store.Policy(self.nodes, self.root / 'handoffs', home.name, lambda _:store.VERSION)
        fd = self.locks[0 if home == self.source else 1].fileno()
        return store.run(operation, home, THREAD, self.bundle, policy, maintenance_fd=fd, **kwargs)

    def test_roundtrip_settings_history_other_thread_and_commit(self):
        exported = self.call('export')
        imported = self.call('import', self.target)
        self.assertEqual(exported['digest'], imported['digest'])
        self.assertEqual(self.call('verify', self.target)['digest'], exported['digest'])
        self.assertTrue((self.target / store.MARKER).exists())
        self.call('commit', self.target)
        self.assertFalse((self.target / store.MARKER).exists())
        self.assertTrue(Path(imported['receipt']['backup']).is_dir())
        with sqlite3.connect(self.target / store.DATABASES[0]) as c:
            self.assertEqual(c.execute('SELECT COUNT(*) FROM threads').fetchone()[0],2)
            self.assertEqual(c.execute('SELECT model,reasoning_effort FROM threads WHERE id=?',(THREAD,)).fetchone(),('gpt-6','high'))

    def test_commit_is_idempotent_after_pending_marker_removed(self):
        self.call('export')
        self.call('import',self.target)
        first = self.call('commit',self.target)
        self.assertEqual(self.call('commit',self.target)['digest'],first['digest'])
        self.assertTrue(self.call('check',self.target)['stopped'])

    def test_recover_restores_previous_database_and_removes_import(self):
        self.call('export')
        self.call('import',self.target)
        self.assertTrue(self.call('recover',self.target)['recovered'])
        with sqlite3.connect(self.target / store.DATABASES[0]) as c:
            self.assertEqual(c.execute('SELECT id FROM threads').fetchall(),[(OTHER,)])
        self.assertFalse(self.call('recover',self.target)['recovered'])

    def test_divergent_target_rejected_without_marker(self):
        self.add(self.target, THREAD, 'divergent')
        self.call('export')
        with self.assertRaisesRegex(ValueError,'diverge'):
            self.call('import',self.target)
        self.assertFalse((self.target / store.MARKER).exists())

    def test_tampered_bundle_rejected(self):
        self.call('export')
        with (self.bundle / 'rollout.jsonl').open('a') as stream:
            stream.write('tampered')
        with self.assertRaisesRegex(ValueError,'integrity'):
            self.call('import',self.target)

    def test_live_pid_and_socket_refused(self):
        pid = self.source / 'app-server-daemon/daemon.pid'
        pid.parent.mkdir()
        pid.write_text(json.dumps({'pid':os.getpid()}))
        with self.assertRaisesRegex(ValueError,'alive'):
            self.call('export')
        pid.unlink()
        path = self.source / 'app-server-control/app-server-control.sock'
        path.parent.mkdir()
        with socket.socket(socket.AF_UNIX) as server:
            server.bind(str(path))
            server.listen()
            with self.assertRaisesRegex(ValueError,'responds'):
                self.call('export')

    def test_dependency_and_wrong_home_refused(self):
        with sqlite3.connect(self.source / store.DATABASES[0]) as c:
            c.execute('INSERT INTO thread_attachments VALUES(?,?)',(THREAD,'attachment'))
        with self.assertRaisesRegex(ValueError,'dependencies'):
            self.call('export')
        policy = store.Policy(self.nodes,self.root/'handoffs','source',lambda _:store.VERSION)
        with self.assertRaisesRegex(ValueError,'canonical private home'):
            store.run('recover',self.target,policy=policy,maintenance_fd=self.locks[1].fileno())

    def test_unheld_or_wrong_maintenance_fd_refused(self):
        fcntl.flock(self.locks[0],fcntl.LOCK_UN)
        with self.assertRaisesRegex(ValueError,'not held'):
            self.call('export')
        with self.assertRaisesRegex(ValueError,'does not identify'):
            store.maintenance_lock(self.source,self.locks[1].fileno())

    def test_prefix_target_replaced_and_rollback_restores_settings(self):
        self.add(self.target, THREAD, 'new')
        source = next((self.source / 'sessions').glob('*.jsonl'))
        with source.open('a') as stream:
            stream.write('next turn\n')
        with sqlite3.connect(self.source / store.DATABASES[0]) as c:
            c.execute('UPDATE threads SET model="new-model" WHERE id=?',(THREAD,))
        self.call('export')
        self.call('import',self.target)
        self.call('rollback',self.target)
        with sqlite3.connect(self.target / store.DATABASES[0]) as c:
            self.assertEqual(c.execute('SELECT model FROM threads WHERE id=?',(THREAD,)).fetchone()[0],'gpt-6')
        self.assertEqual(source.read_text().count('next turn'),1)

    def test_schema_and_auxiliary_dependency_refused(self):
        self.call('export')
        with sqlite3.connect(self.target / store.DATABASES[0]) as c:
            c.execute('ALTER TABLE threads ADD COLUMN extra TEXT')
        with self.assertRaisesRegex(ValueError,'schema mismatch'):
            self.call('import',self.target)
        with sqlite3.connect(self.source / 'goals_1.sqlite') as c:
            c.execute('CREATE TABLE thread_goals(thread_id TEXT,objective TEXT)')
            c.execute('INSERT INTO thread_goals VALUES(?,?)',(THREAD,'goal'))
        with self.assertRaisesRegex(ValueError,'auxiliary'):
            store.selected(self.source,THREAD)

    def test_import_failure_restores_both_databases(self):
        self.call('export')
        with patch.object(store,'verify',side_effect=ValueError('injected verify failure')):
            with self.assertRaisesRegex(ValueError,'injected'):
                self.call('import',self.target)
        self.assertFalse((self.target / store.MARKER).exists())
        with sqlite3.connect(self.target / store.DATABASES[0]) as c:
            self.assertEqual(c.execute('SELECT id FROM threads').fetchall(),[(OTHER,)])
        with sqlite3.connect(self.target / store.DATABASES[1]) as c:
            self.assertEqual(c.execute('SELECT thread_id FROM thread_items').fetchall(),[(OTHER,)])

    def test_corrupt_backup_refuses_recovery_and_keeps_marker(self):
        self.call('export')
        receipt = self.call('import',self.target)['receipt']
        (Path(receipt['backup']) / store.DATABASES[0]).write_bytes(b'broken')
        with self.assertRaisesRegex(ValueError,'backup integrity'):
            self.call('recover',self.target)
        self.assertTrue((self.target / store.MARKER).exists())

    def test_unowned_fd_cannot_borrow_somebody_elses_lock(self):
        with (self.source / '.persistent-job.lock').open('a') as other_fd:
            with self.assertRaises(BlockingIOError):
                store.maintenance_lock(self.source,other_fd.fileno())

    def validation_event(self, thread=THREAD):
        return {'timestamp':'2026-10-24T18:30:00.123Z','type':'event_msg',
                'payload':{'type':'thread_settings_applied','thread_id':thread,'thread_settings':{
                    'model':'gpt-6','model_provider_id':'openai','service_tier':'default',
                    'approval_policy':'on-request','approvals_reviewer':'auto_review',
                    'permission_profile':{'type':'managed','network':'restricted'},
                    'active_permission_profile':{'id':':workspace'},'cwd':'/tmp',
                    'runtime_workspace_roots':['/tmp'],'reasoning_effort':'high',
                    'collaboration_mode':{'mode':'default','settings':{'model':'gpt-6','reasoning_effort':'high','developer_instructions':None}},
                    'disabled_plugin_ids':[]}}}

    def append_validation(self, event=None):
        with sqlite3.connect(self.target / store.DATABASES[0]) as c:
            path = Path(c.execute('SELECT rollout_path FROM threads WHERE id=?',(THREAD,)).fetchone()[0])
            c.execute('UPDATE threads SET created_at_ms=100,updated_at=200,updated_at_ms=300 WHERE id=?',(THREAD,))
        with path.open('a') as stream:
            stream.write(json.dumps(event or self.validation_event())+'\n')
        return path

    def test_seal_validation_restores_only_proven_native_bookkeeping(self):
        self.call('export')
        self.call('import',self.target)
        path = self.append_validation()
        with self.assertRaisesRegex(ValueError,'rollout differs'):
            self.call('verify',self.target)
        self.call('seal-validation',self.target)
        self.call('verify',self.target)
        self.assertEqual(path.read_bytes(),(self.bundle/'rollout.jsonl').read_bytes())
        with sqlite3.connect(self.target / store.DATABASES[0]) as c:
            self.assertEqual(c.execute('SELECT created_at_ms,updated_at,updated_at_ms FROM threads WHERE id=?',(THREAD,)).fetchone(),(0,0,0))
        self.assertTrue((self.target/store.MARKER).exists())

    def test_seal_rejects_changed_settings_without_erasing_output(self):
        self.call('export')
        self.call('import',self.target)
        path = self.append_validation()
        with sqlite3.connect(self.target/store.DATABASES[0]) as c:
            c.execute('UPDATE threads SET model="changed" WHERE id=?',(THREAD,))
        before = path.read_bytes()
        with self.assertRaisesRegex(ValueError,'substantive'):
            self.call('seal-validation',self.target)
        self.assertEqual(path.read_bytes(),before)

    def test_seal_rejects_substantive_wrong_thread_and_malformed_appends(self):
        self.call('export')
        self.call('import',self.target)
        with sqlite3.connect(self.target/store.DATABASES[0]) as c:
            path = Path(c.execute('SELECT rollout_path FROM threads WHERE id=?',(THREAD,)).fetchone()[0])
        prefix = path.read_bytes()
        events = [json.dumps({'timestamp':'2026-10-24T00:00:00Z','type':'response_item','payload':{'type':'message'}})+'\n',
                  json.dumps(self.validation_event(OTHER))+'\n', '{broken}\n',
                  json.dumps(self.validation_event())]
        for suffix in events:
            path.write_bytes(prefix+suffix.encode())
            with self.assertRaisesRegex(ValueError,'validation'):
                self.call('seal-validation',self.target)
            self.assertEqual(path.read_bytes(),prefix+suffix.encode())

    def test_seal_requires_receipt_and_rejects_history_changes(self):
        self.call('export')
        self.call('import',self.target)
        with sqlite3.connect(self.target/store.DATABASES[1]) as c:
            c.execute('UPDATE thread_items SET value="changed" WHERE thread_id=?',(THREAD,))
        with self.assertRaisesRegex(ValueError,'substantive'):
            self.call('seal-validation',self.target)
        self.call('rollback',self.target)
        with self.assertRaisesRegex(ValueError,'matching pending'):
            self.call('seal-validation',self.target)

    def test_existing_target_reuses_rollout_and_detaches_hardlink_atomically(self):
        self.add(self.target,THREAD,'new')
        old_path = next(p for p in (self.target/'sessions').glob('*.jsonl') if THREAD in p.name)
        alias = self.root/'outside-alias.jsonl'
        os.link(old_path,alias)
        previous = alias.read_bytes()
        source_path = next((self.source/'sessions').glob('*.jsonl'))
        with source_path.open('a') as stream:
            stream.write('next turn\n')
        self.call('export')
        self.call('import',self.target)
        self.assertEqual(alias.read_bytes(),previous)
        self.assertNotEqual(alias.stat().st_ino,old_path.stat().st_ino)
        self.assertEqual(list((self.target/'sessions').rglob('*'+THREAD+'.jsonl')),[old_path])
        with sqlite3.connect(self.target/store.DATABASES[0]) as c:
            self.assertEqual(c.execute('SELECT rollout_path FROM threads WHERE id=?',(THREAD,)).fetchone()[0],str(old_path))
        self.call('rollback',self.target)
        self.assertEqual(old_path.read_bytes(),previous)
        self.assertEqual(alias.read_bytes(),previous)

    def test_only_exact_known_diagnostic_log_table_is_omitted(self):
        logs = self.source/'logs_2.sqlite'
        with sqlite3.connect(logs) as c:
            c.execute('CREATE TABLE logs(thread_id TEXT,message TEXT)')
            c.execute('INSERT INTO logs VALUES(?,?)',(THREAD,'diagnostic'))
        self.call('export')
        self.assertFalse((self.bundle/'logs_2.sqlite').exists())
        with sqlite3.connect(logs) as c:
            c.execute('CREATE TABLE unknown_state(thread_id TEXT,state TEXT)')
            c.execute('INSERT INTO unknown_state VALUES(?,?)',(THREAD,'important'))
        with self.assertRaisesRegex(ValueError,'logs_2.sqlite/unknown_state'):
            store.selected(self.source,THREAD)

    def test_settings_event_unknown_shape_is_rejected(self):
        event = self.validation_event()
        event['payload']['thread_settings']['unexpected_output']='do not discard'
        with self.assertRaisesRegex(ValueError,'settings shape'):
            store.validation_suffix((json.dumps(event)+'\n').encode(),THREAD)
        event = self.validation_event()
        event['payload']['unexpected']='do not discard'
        with self.assertRaisesRegex(ValueError,'unexpected native'):
            store.validation_suffix((json.dumps(event)+'\n').encode(),THREAD)

    def test_source_hardlink_is_rejected(self):
        path = next((self.source/'sessions').glob('*.jsonl'))
        os.link(path,self.root/'source-alias.jsonl')
        with self.assertRaisesRegex(ValueError,'hardlinked'):
            self.call('export')

    def test_wal_backup_includes_committed_data(self):
        c = sqlite3.connect(self.source / store.DATABASES[0])
        try:
            c.execute('PRAGMA journal_mode=WAL')
            c.execute('UPDATE threads SET model="wal-model" WHERE id=?',(THREAD,))
            c.commit()
            self.call('export')
            self.call('import',self.target)
            with sqlite3.connect(self.target / store.DATABASES[0]) as target:
                self.assertEqual(target.execute('SELECT model FROM threads WHERE id=?',(THREAD,)).fetchone()[0],'wal-model')
        finally:
            c.close()


if __name__ == '__main__':
    unittest.main()
