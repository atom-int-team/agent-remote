#!/usr/bin/env python3
"""Filesystem fixtures for canonical history; no Codex/cluster required."""
import importlib.util
from concurrent.futures import ThreadPoolExecutor
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

spec = importlib.util.spec_from_file_location('catalog', Path(__file__).resolve().parents[1] / 'cluster/codex-history-catalog.py')
m = importlib.util.module_from_spec(spec)
spec.loader.exec_module(m)
ID = '01a01453-f7f6-71d2-a7a1-c30f4cfff175'


class CatalogTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name).resolve() / '.codex'
        self.cache = Path(self.tmp.name).resolve() / 'cache'
        environment = patch.dict(os.environ, {'CODEX_HISTORY_CACHE_DIR': str(self.cache), 'CODEX_HISTORY_ROOT': str(self.root), 'MCODEX_NODES': 'cnode04,cnode05', 'MCODEX_LOGIN_HOST': 'login01'})
        environment.start()
        self.addCleanup(environment.stop)

    def write(self, source, texts, noise=False):
        home = self.root if source == 'base' else self.root / 'nodes' / source
        path = home / 'sessions' / ('rollout-' + ID + '.jsonl')
        path.parent.mkdir(parents=True, exist_ok=True)
        records = [dict(type='session_meta', payload=dict(id=ID, cwd='/work'))]
        for ordinal, text in enumerate(texts, 1):
            records.append(dict(timestamp='2026-01-01T00:00:00Z', ordinal=ordinal, type='response_item', payload=dict(type='message', role='user', content=[dict(type='input_text', text=text)])))
        if noise:
            records.extend([dict(type='session_meta', payload=dict(id=ID, originator='import')), dict(type='turn_context', payload=dict(cwd='/different')), dict(type='event_msg', payload=dict(type='token_count', count=9000)), dict(type='response_item', payload=dict(type='message', role='user', content=[dict(type='input_text', text='<environment_context>injected</environment_context>')]))])
            for record in records:
                record['ordinal'] = record.get('ordinal', 0) + 50
                record['timestamp'] = '2026-10-01T00:00:00Z'
        path.write_text('\n'.join(json.dumps(r) for r in records) + '\n')
        return path

    def row(self):
        return m.catalog(self.root)[0]

    def test_identical_imports_are_unowned(self):
        self.write('base', ['first'])
        path = self.write('cnode04', ['first'], noise=True)
        os.utime(path, (1, 1))
        row = self.row()
        self.assertEqual(row['resolution'], 'unowned')
        self.assertIsNone(row['ownerSource'])
        self.assertEqual(row['sources'][0]['recordDigests'], row['sources'][1]['recordDigests'])

    def test_strict_extension_ignores_mtime(self):
        path = self.write('base', ['first'])
        os.utime(path, (9999999999, 9999999999))
        path = self.write('cnode05', ['first', 'second'])
        os.utime(path, (1, 1))
        self.assertEqual(self.row()['ownerSource'], 'cnode05')

    def test_independent_branches_conflict(self):
        self.write('base', ['first'])
        self.write('cnode04', ['first', 'branch A'])
        self.write('cnode05', ['first', 'branch B'])
        self.assertEqual(self.row()['resolution'], 'conflict')
        self.assertIsNone(self.row()['ownerSource'])

    def test_latest_unique_base_is_browse_only(self):
        self.write('base', ['first', 'second'])
        self.write('login01', ['first'])
        self.assertEqual(self.row()['resolution'], 'browse-only')
        self.assertIsNone(self.row()['ownerSource'])

    def test_unique_compute_source_owned(self):
        self.write('cnode04', ['first'])
        self.assertEqual(self.row()['ownerSource'], 'cnode04')

    def test_unique_login_source_is_browse_only(self):
        self.write('login01', ['first'])
        self.assertEqual(self.row()['resolution'], 'browse-only')
        self.assertIsNone(self.row()['ownerSource'])
        self.assertIn('migrate', self.row()['continuationBlockedReason'])

    def test_login_strict_extension_is_browse_only(self):
        self.write('cnode04', ['first'])
        self.write('login01', ['first', 'continued on login'])
        self.assertEqual(self.row()['resolution'], 'browse-only')
        self.assertIsNone(self.row()['ownerSource'])

    def test_symlinked_home_sources_are_canonical(self):
        source = self.write('cnode04', ['first'])
        dest = self.root / 'nodes' / 'cnode05' / 'sessions' / source.name
        dest.parent.mkdir(parents=True)
        os.link(source, dest)
        alias = Path(self.tmp.name) / 'home-link'
        alias.symlink_to(self.root, target_is_directory=True)
        row = m.catalog(alias)[0]
        self.assertEqual(row['codexHome'], str((self.root / 'nodes' / 'cnode04').resolve()))
        for item in row['sources']:
            self.assertEqual(item['codexHome'], str(Path(item['codexHome']).resolve()))
            for other in item.get('aliases', []):
                self.assertEqual(other['codexHome'], str(Path(other['codexHome']).resolve()))

    def test_hardlinks_collapse(self):
        source = self.write('cnode04', ['first'])
        dest = self.root / 'nodes' / 'cnode05' / 'sessions' / source.name
        dest.parent.mkdir(parents=True)
        os.link(source, dest)
        self.assertEqual(len(self.row()['sources']), 1)

    def test_tool_changes_are_substantive(self):
        one = dict(type='response_item', payload=dict(type='function_call', name='shell', call_id='call1', arguments='ls'))
        two = dict(one, payload=dict(one['payload'], arguments='rm'))
        self.assertNotEqual(m.normalize(one), m.normalize(two))

    def test_cache_hits_skip_rollout_parse(self):
        self.write('base', ['first'])
        self.write('cnode04', ['first', 'second'])
        cache = m.FileCache(self.cache)
        first = m.catalog(self.root, cache=cache)
        self.assertEqual(cache.misses, 2)
        with patch.object(m, 'snapshot', side_effect=AssertionError('unexpected rollout read')):
            second = m.catalog(self.root, cache=cache)
        self.assertEqual(cache.hits, 2)
        self.assertEqual(first, second)
        self.assertEqual(second[0]['ownerSource'], 'cnode04')

    def test_same_size_rewrite_preserved_mtime_invalidates_cache(self):
        path = self.write('base', ['first'])
        self.write('cnode04', ['first'])
        cache = m.FileCache(self.cache)
        self.assertEqual(m.catalog(self.root, cache=cache)[0]['resolution'], 'unowned')
        before = path.stat()
        path.write_text(path.read_text().replace('first', 'other'))
        os.utime(path, ns=(before.st_atime_ns, before.st_mtime_ns))
        self.assertEqual(path.stat().st_size, before.st_size)
        self.assertEqual(path.stat().st_mtime_ns, before.st_mtime_ns)
        self.assertNotEqual(path.stat().st_ctime_ns, before.st_ctime_ns)
        self.assertEqual(m.catalog(self.root, cache=cache)[0]['resolution'], 'conflict')
        self.assertEqual(cache.misses, 3)

    def test_cache_and_entries_are_private(self):
        self.write('cnode04', ['first'])
        self.row()
        self.assertEqual(self.cache.stat().st_mode & 0o777, 0o700)
        entries = list(self.cache.glob('*.json'))
        self.assertEqual(len(entries), 1)
        self.assertEqual(entries[0].stat().st_mode & 0o777, 0o600)

    def test_cache_rejects_symlink_directory_and_entries(self):
        self.write('cnode04', ['first'])
        self.row()
        link = self.cache.parent / 'cache-link'
        link.symlink_to(self.cache, target_is_directory=True)
        with self.assertRaises(ValueError):
            m.FileCache(link)
        cached = next(self.cache.glob('*.json'))
        other = self.cache / 'unrelated'
        cached.rename(other)
        cached.symlink_to(other)
        with self.assertRaisesRegex(ValueError, 'safely'):
            self.row()

    def test_requested_uuid_avoids_unrelated_rollout_reads(self):
        self.write('cnode04', ['first'])
        other = self.write('cnode05', ['unrelated'])
        other_id = '01a01453-f7f6-71d2-a7a1-c30f4cfff176'
        other.rename(other.with_name(other.name.replace(ID, other_id)))
        cache = m.FileCache(self.cache)
        rows = m.catalog(self.root, thread_id=ID, cache=cache)
        self.assertEqual(len(rows), 1)
        self.assertEqual(cache.misses, 1)

    def test_append_during_read_uses_the_prefix_present_when_reading_began(self):
        path = self.write('cnode04', ['first'])
        original = m.snapshot
        def racing_snapshot(value, limit=None):
            with path.open('a') as file:
                file.write(json.dumps(dict(type='event_msg', payload=dict(type='user_message', message='new work'))) + '\n')
            return original(value, limit)
        with patch.object(m, 'snapshot', side_effect=racing_snapshot):
            row = self.row()
        self.assertEqual(row['ownerSource'], 'cnode04', 'an active turn does not fail the catalog')
        self.assertEqual(row['sources'][0]['substantiveCount'], 1, 'the appended record is not mixed in')
        self.assertFalse(list(self.cache.glob('*.json')), 'a superseded file state is not cached')
        self.assertEqual(self.row()['sources'][0]['substantiveCount'], 2)

    def test_rewrite_during_read_cannot_choose_owner_from_mixed_snapshot(self):
        path = self.write('cnode04', ['first'])
        original = m.snapshot
        def replacing_snapshot(value, limit=None):
            result = original(value, limit)
            replacement = path.with_name(path.name + '.new')
            replacement.write_text(path.read_text().replace('first', 'other'))
            replacement.replace(path)
            return result
        with patch.object(m, 'snapshot', side_effect=replacing_snapshot), patch.object(m.time, 'sleep'):
            with self.assertRaisesRegex(ValueError, 'history changed while reading'):
                self.row()
        self.assertFalse(list(self.cache.glob('*.json')))

    def test_uncached_rewrite_and_growth_rejects_old_digests(self):
        path = self.write('cnode04', ['first'])
        cache = m.FileCache(self.cache)
        original = m.snapshot
        def racing_snapshot(value, limit=None):
            result = original(value, limit)
            path.write_text(path.read_text().replace('first', 'different longer branch'))
            return result
        with patch.object(m, 'snapshot', side_effect=racing_snapshot):
            with self.assertRaises(m.HistoryChanged):
                cache.read(path)
        self.assertFalse(list(self.cache.glob('*.json')))

    def test_cached_rewrite_and_growth_rejects_old_digests(self):
        path = self.write('cnode04', ['first'])
        cache = m.FileCache(self.cache)
        cache.read(path)
        original = m.json.load
        def racing_load(file):
            result = original(file)
            path.write_text(path.read_text().replace('first', 'different longer branch'))
            return result
        with patch.object(m.json, 'load', side_effect=racing_load):
            with self.assertRaises(m.HistoryChanged):
                cache.read(path)

    def test_cached_append_preserves_verified_initial_prefix(self):
        path = self.write('cnode04', ['first'])
        cache = m.FileCache(self.cache)
        initial = cache.read(path)
        original = m.json.load
        def racing_load(file):
            result = original(file)
            with path.open('a') as target:
                target.write(json.dumps(dict(type='event_msg', payload=dict(type='user_message', message='second'))) + '\n')
            return result
        with patch.object(m.json, 'load', side_effect=racing_load):
            current = cache.read(path)
        self.assertEqual(current[:4], initial[:4])
        self.assertEqual(len(cache.read(path)[1]), 2)

    def test_continuous_append_during_prefix_verification(self):
        path = self.write('cnode04', ['first'])
        cache = m.FileCache(self.cache)
        before = path.stat()
        digest = cache.prefix_digest(path, before.st_size)
        original = cache.prefix_digest
        def append():
            with path.open('a') as target:
                target.write(json.dumps(dict(type='event_msg', payload=dict(type='user_message', message='next'))) + '\n')
        append()
        def racing_digest(*args):
            result = original(*args)
            append()
            return result
        with patch.object(cache, 'prefix_digest', side_effect=racing_digest):
            after = cache.verify(path, before, digest)
        self.assertGreater(after.st_size, before.st_size)

    def test_rewrite_during_prefix_verification_is_rejected(self):
        path = self.write('cnode04', ['first'])
        cache = m.FileCache(self.cache)
        cache.read(path)
        original_load = m.json.load
        original_digest = cache.prefix_digest
        def append_during_load(file):
            result = original_load(file)
            with path.open('a') as target:
                target.write(json.dumps(dict(type='event_msg', payload=dict(type='user_message', message='second'))) + '\n')
            return result
        def rewrite_after_digest(value, limit, destination=None):
            result = original_digest(value, limit, destination)
            # Same size: only the full stat signature exposes this write after
            # hashing the old prefix and before verification's final stat.
            path.write_text(path.read_text().replace('first', 'other'))
            return result
        with patch.object(m.json, 'load', side_effect=append_during_load), \
                patch.object(cache, 'prefix_digest', side_effect=rewrite_after_digest):
            with self.assertRaises(m.HistoryChanged):
                cache.read(path)

    def test_summary_and_digests_use_same_initial_content(self):
        path = self.write('cnode04', [])
        cache = m.FileCache(self.cache)
        original = m.reader.summarise
        def racing_summary(value):
            with path.open('a') as target:
                target.write(json.dumps(dict(type='event_msg', payload=dict(type='user_message', message='later name'))) + '\n')
            return original(value)
        with patch.object(m.reader, 'summarise', side_effect=racing_summary):
            row, digests, *_ = cache.read(path)
        self.assertEqual(row['name'], '')
        self.assertEqual(digests, [])
        self.assertEqual(cache.read(path)[0]['name'], 'later name')

    def test_configured_compute_nodes_replace_the_legacy_homes(self):
        self.write('cnode06', ['first'])
        self.assertEqual(m.catalog(self.root), [], 'unconfigured node homes are not scanned')
        row = m.catalog(self.root, compute=['cnode06'])[0]
        self.assertEqual((row['resolution'], row['ownerSource']), ('owned', 'cnode06'))
        self.write('login01', ['first'])
        self.assertEqual(m.catalog(self.root, compute=['cnode06'])[0]['resolution'], 'unowned', 'login copies stay visible')
        # Without MCODEX_LOGIN_HOST, the current login hostname is used automatically.
        self.write('headnode', ['first', 'from head'])
        with patch.dict(os.environ, {'MCODEX_LOGIN_HOST': ''}), patch.object(m.socket, 'gethostname', return_value='headnode.local'):
            self.assertEqual(m.catalog(self.root, compute=['cnode06'])[0]['resolution'], 'browse-only')
        with self.assertRaises(ValueError):
            m.catalog(self.root, compute=['../escape'])
        with patch('sys.argv', ['catalog', '--inspect', ID, '--compute', 'cnode06']):
            self.assertEqual(m.main()['thread']['sources'][0]['sourceId'], 'cnode06')

    def test_concurrent_identical_cache_writes_are_harmless(self):
        self.write('cnode04', ['first', 'second'])
        with ThreadPoolExecutor(max_workers=4) as pool:
            rows = list(pool.map(lambda _: m.catalog(self.root), range(4)))
        self.assertTrue(all(row == rows[0] for row in rows))
        self.assertEqual(len(list(self.cache.glob('*.json'))), 1)
        self.assertFalse(list(self.cache.glob('.entry-*')))
        self.assertEqual(self.row()['ownerSource'], 'cnode04')

    def test_corrupt_cache_json_is_recomputed(self):
        self.write('cnode04', ['first'])
        self.row()
        cached = next(self.cache.glob('*.json'))
        cached.write_text('[]')
        self.assertEqual(self.row()['ownerSource'], 'cnode04')

    def test_list_omits_sequences_but_inspect_keeps_owner_evidence(self):
        self.write('base', ['first'])
        self.write('cnode04', ['first', 'second'])
        with patch('sys.argv', ['catalog', '--list']):
            listed = m.main()
        self.assertTrue(listed['ok'])
        self.assertNotIn('recordDigests', listed['threads'][0]['sources'][0])
        self.assertIn('digest', listed['threads'][0]['sources'][0])
        with patch('sys.argv', ['catalog', '--inspect', ID]):
            inspected = m.main()
        self.assertTrue(inspected['ok'])
        self.assertTrue(inspected['thread']['sources'][0]['recordDigests'])

    def test_derived_cache_does_not_require_synchronous_commit(self):
        self.write('cnode04', ['first'])
        with patch.object(m.os, 'fsync', side_effect=AssertionError('cache must not fsync shared filesystem')):
            self.assertEqual(self.row()['ownerSource'], 'cnode04')
        entry = next(self.cache.glob('*.json'))
        self.assertEqual(entry.stat().st_mode & 0o777, 0o600)
        self.assertEqual(self.row()['ownerSource'], 'cnode04')


if __name__ == '__main__':
    unittest.main()
