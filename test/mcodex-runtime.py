#!/usr/bin/env python3
import importlib.util
import json
from pathlib import Path
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

spec=importlib.util.spec_from_file_location('ensure',Path(__file__).parents[1]/'cluster/mcodex-ensure.py')
m=importlib.util.module_from_spec(spec);spec.loader.exec_module(m)


class EnsureTests(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory();self.addCleanup(self.temp.cleanup)
        self.args=SimpleNamespace(node='cnode04',partition='agent',job_name='codex',cpus=2,time='24:00:00',probe=False,service='/service',codex='/codex',helpers='/helpers')
        self.env=patch.dict(m.os.environ,{'CODEX_CLUSTER_BASE_HOME':self.temp.name,'MCODEX_LOGIN_HOST':'login01','MCODEX_NODES':'cnode04,cnode05'});self.env.start();self.addCleanup(self.env.stop)
        self.rows='';self.states={'cnode04':('idle','0/8/0/8','none'),'cnode05':('idle','0/8/0/8','none')};self.calls=[]
        self.host=patch.object(m.socket,'gethostname',return_value='login01');self.host.start();self.addCleanup(self.host.stop)
        self.runner=patch.object(m,'run',side_effect=self.fake_run);self.runner.start();self.addCleanup(self.runner.stop)
        self.access=patch.object(m.os,'access',return_value=True);self.access.start();self.addCleanup(self.access.stop)

    def fake_run(self,args):
        self.calls.append(args)
        if args[0]=='sinfo':
            return '\n'.join(node+'|'+'|'.join(self.states[node]) for node in args[args.index('-n')+1].split(',') if node in self.states)
        if args[0]=='squeue':return self.rows
        if args[0]=='sbatch':return '50;cluster'
        raise AssertionError(args)

    def submit_calls(self):return [call for call in self.calls if call[0]=='sbatch']

    def test_pending_is_reused(self):
        self.rows='42|PENDING|codex-cnode04|mcodex-phone-v1|(null)|cnode04|Resources'
        result=m.ensure(self.args)
        self.assertEqual(result['jobId'],'42');self.assertEqual(result['status'],'pending')
        self.assertEqual(result['queueReason'],'Resources');self.assertFalse(self.submit_calls())

    def test_legacy_running_and_pending_refused(self):
        for row in ('41|RUNNING|codex|mcodex-persistent-v1|cnode04|cnode04|cnode04','41|PENDING|codex|mcodex-persistent-v1|(null)|cnode04|Resources'):
            self.rows=row
            with self.assertRaisesRegex(RuntimeError,'predates phone access'):m.ensure(self.args)
        self.assertFalse(self.submit_calls())

    def test_wrong_login_refused(self):
        with patch.object(m.socket,'gethostname',return_value='cnode04'),self.assertRaisesRegex(RuntimeError,'login01'):m.ensure(self.args)
        with patch.dict(m.os.environ,{'MCODEX_LOGIN_HOST':''}),patch.object(m.socket,'gethostname',return_value='cnode04'),self.assertRaisesRegex(RuntimeError,'cluster login host'):m.ensure(self.args)
        with patch.dict(m.os.environ,{'MCODEX_LOGIN_HOST':'','SLURM_JOB_ID':'99'}),self.assertRaisesRegex(RuntimeError,'cluster login host'):m.ensure(self.args)

    def test_unpinned_requires_configured_nodes_and_accepts_arbitrary_names(self):
        self.args.node=None
        with patch.dict(m.os.environ,{'MCODEX_NODES':''}),self.assertRaisesRegex(RuntimeError,'requires --nodes'):m.ensure(self.args)
        self.args.nodes='gpu01,gpu02'
        self.states={'gpu01':('drain','0/0/8/8','maint'),'gpu02':('idle','0/8/0/8','none')}
        result=m.ensure(self.args)
        self.assertEqual(result['node'],'gpu02')

    def test_symlink_lock_refused(self):
        state=Path(self.temp.name)/'slurm';state.mkdir(mode=0o700)
        (state/'ensure-cnode04.lock').symlink_to(Path(self.temp.name)/'elsewhere')
        with self.assertRaises(OSError):m.ensure(self.args)
        self.assertFalse((Path(self.temp.name)/'elsewhere').exists())

    def test_submit_node_singleton(self):
        result=m.ensure(self.args);command=self.submit_calls()[0]
        self.assertIn('codex-cnode04',command);self.assertIn('--dependency=singleton',command);self.assertEqual(result['jobId'],'50')

    def test_drained_pending04_does_not_capture_unpinned_selection(self):
        self.args.node=None;self.states['cnode04']=('drain','0/0/8/8','batch job complete failure')
        self.rows='42|PENDING|codex-cnode04|mcodex-phone-v1|(null)|cnode04|ReqNodeNotAvail,UnavailableNodes:cnode04'
        result=m.ensure(self.args)
        self.assertEqual(result['node'],'cnode05');self.assertIn('--nodelist=cnode05',self.submit_calls()[0])
        self.assertEqual(self.calls[0][0],'sinfo','scheduler availability precedes descriptor reuse')

    def test_explicit_drained_pending_retains_binding_and_explains_wait(self):
        self.states['cnode04']=('drain','0/0/8/8','batch job complete failure')
        self.rows='42|PENDING|codex-cnode04|mcodex-phone-v1|(null)|cnode04|ReqNodeNotAvail'
        result=m.ensure(self.args)
        self.assertEqual(result['status'],'pending');self.assertEqual(result['jobId'],'42')
        self.assertTrue(result['nodeUnavailable']);self.assertEqual(result['nodeState'],'drain')
        self.assertEqual(result['nodeReason'],'batch job complete failure');self.assertEqual(result['queueReason'],'ReqNodeNotAvail');self.assertFalse(self.submit_calls())

    def test_all_unavailable_never_submits(self):
        self.args.node=None;self.states={'cnode04':('down*','0/0/8/8','unresponsive'),'cnode05':('drain','0/0/8/8','failure')}
        with self.assertRaisesRegex(RuntimeError,'No available mcodex node'):m.ensure(self.args)
        self.assertFalse(self.submit_calls())

    def test_state_suffixes_and_missing_nodes_are_not_eligible(self):
        for state in ('down*','idle*','idle~','mix$','reserved','unknown'):
            self.args.node='cnode04';self.states['cnode04']=(state,'0/8/0/8','unavailable')
            with self.assertRaisesRegex(RuntimeError,'Cannot submit'):m.ensure(self.args)
        self.states.pop('cnode04')
        with self.assertRaisesRegex(RuntimeError,'unknown'):m.ensure(self.args)
        self.assertFalse(self.submit_calls())

    def test_malformed_cpu_metrics_are_unavailable_even_for_busy_fallback(self):
        for counts in ('0/8/0', '0/8/0/8/9', '0/no/0/8', '-1/8/0/8', 'unknown'):
            with self.subTest(counts=counts):
                self.args.node=None
                self.states={'cnode04':('idle',counts,'none'),'cnode05':('down','0/0/8/8','offline')}
                with self.assertRaisesRegex(RuntimeError,'No available mcodex node'):m.ensure(self.args)
                self.assertFalse(self.submit_calls())
        self.args.node='cnode04'
        with self.assertRaisesRegex(RuntimeError,'Cannot submit'):m.ensure(self.args)
        self.assertFalse(self.submit_calls())

    def test_healthy_ready_wins_even_when_other_node_has_capacity(self):
        self.args.node=None;self.states['cnode04']=('alloc','8/0/0/8','none')
        self.rows='42|RUNNING|codex-cnode04|mcodex-phone-v1|cnode04|cnode04|cnode04'
        state=Path(self.temp.name)/'slurm';state.mkdir(mode=0o700)
        path=state/'job-42.phone.json';path.write_text(json.dumps({'jobId':'42','node':'cnode04','socketPath':'/tmp/socket'}));path.chmod(0o600)
        result=m.ensure(self.args);self.assertEqual(result['status'],'ready');self.assertEqual(result['node'],'cnode04');self.assertFalse(self.submit_calls())

    def test_resources_pending_without_capacity_yields_to_free_other_node(self):
        self.args.node=None;self.states['cnode04']=('alloc','8/0/0/8','none')
        self.rows='42|PENDING|codex-cnode04|mcodex-phone-v1|(null)|cnode04|Resources'
        result=m.ensure(self.args);self.assertEqual(result['node'],'cnode05');self.assertEqual(len(self.submit_calls()),1)

    def test_busy_healthy_pending_reused_when_no_free_nodes(self):
        self.args.node=None
        for node in self.states:self.states[node]=('alloc','8/0/0/8','none')
        self.rows='42|PENDING|codex-cnode04|mcodex-phone-v1|(null)|cnode04|Resources'
        result=m.ensure(self.args);self.assertEqual(result['jobId'],'42');self.assertFalse(self.submit_calls())

    def test_absent_busy_healthy_node_can_queue_without_unavailable_fallback(self):
        self.args.node=None
        for node in self.states:self.states[node]=('alloc','8/0/0/8','none')
        result=m.ensure(self.args);self.assertEqual(result['node'],'cnode04');self.assertEqual(len(self.submit_calls()),1)


if __name__=='__main__':unittest.main()
