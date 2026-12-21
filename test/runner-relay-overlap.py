"""Two real runners can renew on one node without sharing service listeners."""
import importlib.util
import json
import os
from pathlib import Path
import signal
import socket
import subprocess
import sys
import tempfile
import time
import unittest
from types import SimpleNamespace

ROOT = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('runner', ROOT / 'cluster/runner.py')
runner = importlib.util.module_from_spec(spec)
spec.loader.exec_module(runner)

FAKE_SSH = '''
import json, os, socket, sys, time
if os.environ.get('FAIL_RELAY'):
    print('bind [127.0.0.1]:8788: Address already in use', flush=True)
    sys.exit(255)
listeners=[]
for i,arg in enumerate(sys.argv):
    if arg == '-L':
        port=int(sys.argv[i+1].split(':')[1])
        s=socket.socket();s.bind(('127.0.0.1',port));s.listen(8);listeners.append(s)
s=socket.socket();s.bind(('127.0.0.1',0));s.listen(8);listeners.append(s)
with open(os.path.join(os.environ['FAKE_RELAY_DIR'],str(os.getpid())+'.json'),'w') as f:
    json.dump([s.getsockname()[1] for s in listeners],f)
print('Allocated port %d for remote forward' % s.getsockname()[1],flush=True)
while True:time.sleep(1)
'''

class RelayOverlapTests(unittest.TestCase):
    def test_two_runners_and_failed_startup(self):
        with tempfile.TemporaryDirectory() as temp:
            root=Path(temp);ssh=root/'ssh'
            ssh.write_text('#!'+sys.executable+'\n'+FAKE_SSH);ssh.chmod(0o700)
            # Represent the outgoing allocation's legacy fixed listener.
            occupied=socket.socket();occupied.bind(('127.0.0.1',0));occupied.listen(1)
            remote_port=occupied.getsockname()[1]
            env=dict(os.environ,PATH=str(root)+os.pathsep+os.environ['PATH'],FAKE_RELAY_DIR=str(root))
            procs=[];connections=[];streams=[]
            try:
                for number in (1,2):
                    endpoint=root/('endpoint-%d.json'%number)
                    proc=subprocess.Popen([sys.executable,str(ROOT/'cluster/runner.py'),
                        '--endpoint',str(endpoint),'--relay-host','fake-login',
                        '--relay-control-port',str(remote_port),'--idle-timeout','0'],
                        env=env,stdout=subprocess.DEVNULL,stderr=subprocess.PIPE,start_new_session=True)
                    procs.append(proc)
                    deadline=time.monotonic()+8
                    while not endpoint.exists() and proc.poll() is None and time.monotonic()<deadline:time.sleep(.02)
                    self.assertIsNone(proc.poll(),'replacement must start while the old runner is alive')
                    self.assertTrue(endpoint.exists(),'runner must publish its endpoint')
                    ep=json.loads(endpoint.read_text())
                    connection=socket.create_connection(('127.0.0.1',ep['port']),timeout=3)
                    connections.append(connection);stream=connection.makefile('r');streams.append(stream)
                    # A real child reports the environment it actually received.
                    child="import os,json; print(json.dumps({'type':'probe','url':os.environ['AGENT_REMOTE_CONTROL_URL']}),flush=True)"
                    command={'type':'open','sessionId':'probe-%d'%number,'cwd':temp,
                        'argv':[sys.executable,'-c',child],
                        'env':{'AGENT_REMOTE_CONTROL_URL':'http://127.0.0.1:%d'%remote_port}}
                    connection.sendall((json.dumps(command)+'\n').encode())
                    while True:
                        row=json.loads(stream.readline())
                        if row.get('type')=='line':
                            payload=json.loads(row['line'])
                            if payload.get('type')=='probe':break
                    url=payload['url'];port=int(url.rsplit(':',1)[1])
                    self.assertNotEqual(port,remote_port)
                    with socket.create_connection(('127.0.0.1',port),timeout=3):pass
                    if number==1:first_port=port
                    else:self.assertNotEqual(first_port,port)
                # Kill one SSH child and exercise the real runner reconnect
                # loop. The existing child's service URL must work again.
                relay_files=[p for p in root.glob('*.json') if p.stem.isdigit()]
                old_relay=next(p for p in relay_files if first_port in json.loads(p.read_text()))
                os.kill(int(old_relay.stem),signal.SIGTERM)
                deadline=time.monotonic()+9
                replacements=[]
                while time.monotonic()<deadline:
                    replacements=[p for p in root.glob('*.json') if p.stem.isdigit() and p not in relay_files]
                    if replacements:break
                    time.sleep(.05)
                self.assertTrue(replacements,'SSH relay should reconnect')
                self.assertIn(first_port,json.loads(replacements[0].read_text()))
                with socket.create_connection(('127.0.0.1',first_port),timeout=3):pass
                failed=root/'failed.json'
                result=subprocess.run([sys.executable,str(ROOT/'cluster/runner.py'),'--endpoint',str(failed),
                    '--relay-host','fake-login'],env=dict(env,FAIL_RELAY='1'),capture_output=True,text=True,timeout=8)
                self.assertNotEqual(result.returncode,0,'relay startup failure must not be COMPLETED 0:0')
                self.assertIn('Address already in use',result.stderr)
                self.assertFalse(failed.exists())
                # A failed replacement must not erase the outgoing runner's
                # rendezvous when both jobs use the same endpoint path.
                failed.write_text(json.dumps({'pid':procs[0].pid,'port':12345}))
                previous=failed.read_bytes()
                result=subprocess.run([sys.executable,str(ROOT/'cluster/runner.py'),'--endpoint',str(failed),
                    '--relay-host','fake-login'],env=dict(env,FAIL_RELAY='1'),capture_output=True,text=True,timeout=8)
                self.assertNotEqual(result.returncode,0)
                self.assertEqual(failed.read_bytes(),previous)
            finally:
                for stream in streams:stream.close()
                for connection in connections:connection.close()
                for proc in procs:
                    try:os.killpg(proc.pid,signal.SIGTERM)
                    except ProcessLookupError:pass
                    proc.wait(timeout=5)
                    proc.stderr.close()
                occupied.close()

    def test_urls_and_ports_stay_stable(self):
        r=object.__new__(runner.Runner)
        r.args=SimpleNamespace(relay_llm_port=8787,relay_control_port=8788,
            relay_known_hosts='known_hosts',relay_identity='',relay_host='login')
        r.relay_service_ports={8787:41001,8788:41002}
        original={'AGENT_REMOTE_LLM_PROXY':'http://127.0.0.1:8787',
                  'AGENT_REMOTE_CONTROL_URL':'http://127.0.0.1:8788','OTHER':'unchanged'}
        self.assertEqual(r.child_env(original)['AGENT_REMOTE_CONTROL_URL'],'http://127.0.0.1:41002')
        self.assertEqual(r.child_env(original)['AGENT_REMOTE_LLM_PROXY'],'http://127.0.0.1:41001')
        self.assertEqual(original['AGENT_REMOTE_CONTROL_URL'],'http://127.0.0.1:8788')
        self.assertEqual(r.child_env({'AGENT_REMOTE_CONTROL_URL':'https://custom/'}),{'AGENT_REMOTE_CONTROL_URL':'https://custom/'})
        first=r.relay_command(40000)
        self.assertIn('127.0.0.1:41002:127.0.0.1:8788',first)
        self.assertEqual(first,r.relay_command(40000),'reconnect cannot change child URLs')
        r.relay_service_ports={}
        self.assertEqual(r.child_env(original),original,'direct/local transport stays unchanged')

if __name__=='__main__':unittest.main()
