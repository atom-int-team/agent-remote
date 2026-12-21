#!/usr/bin/env python3
"""Exercise an already-ready mcodex bridge without submitting/restarting jobs.

python3 test/mcodex-live-smoke.py --descriptor /tmp/mcodex-descriptor.json \
  --python /home/USER/miniconda3/bin/python3 --exercise

--exercise creates one disposable legacy thread, sends two harmless text-only
inputs (start + steer), interrupts its observed turn, and archives only that
thread. Without it the test verifies Unix forwarding and adapter readiness only.
Never automatically retry a native input after an unknown receipt.
"""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import socket
import subprocess
import tempfile
import time
import uuid


def main():
    p = argparse.ArgumentParser(description=__doc__)
    p.add_argument('--descriptor', required=True)
    p.add_argument('--alias', default='lab')
    p.add_argument('--python', required=True, help='validated remote Python >=3.9')
    p.add_argument('--exercise', action='store_true')
    p.add_argument('--keep-thread', action='store_true')
    p.add_argument('--sleep-tool', action='store_true', help='wait for inherited-policy sleep30 command execution, then Stop its exact turn')
    p.add_argument('--interrupt-immediately', action='store_true', help='skip steer; interrupt a fresh long no-tools turn immediately after acceptance')
    args = p.parse_args()
    descriptor = json.loads(Path(args.descriptor).read_text())
    node = descriptor['node']
    if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_.-]*', node): raise RuntimeError('Invalid node')
    if not descriptor['socketPath'].startswith('/tmp/ar-mcodex-'): raise RuntimeError('Not a private bridge descriptor')
    def login(command):
        return subprocess.check_output(['ssh','-T','-o','BatchMode=yes',args.alias,command],text=True,timeout=30).strip()
    user = login('id -un')
    work = Path(tempfile.mkdtemp(prefix='mcodex-live-',dir=os.path.realpath(tempfile.gettempdir())))
    known = work/'known_hosts'
    keys = login('ssh-keygen -F '+shlex.quote(node))
    known.write_text('\n'.join(line for line in keys.splitlines() if line and not line.startswith('#'))+'\n');known.chmod(0o600)
    if not known.read_text().strip(): raise RuntimeError('No previously trusted node key on login host')
    identities=[]
    resolved=subprocess.check_output(['ssh','-G',args.alias],text=True,timeout=15)
    for line in resolved.splitlines():
        if line.startswith('identityfile '):
            identity=os.path.expanduser(line.split(' ',1)[1])
            if os.path.exists(identity):identities.extend(['-i',identity])
    options = identities + ['-T','-o','BatchMode=yes','-o','StrictHostKeyChecking=yes','-o','UserKnownHostsFile='+str(known),'-o','ControlPath=none','-J',args.alias]
    target = user+'@'+node
    session = 'mcodex-live-smoke-'+uuid.uuid4().hex
    tunnel = None; sock = None; thread_id = None; state = {}; closed = False; tools = {}
    def remote(code):
        return subprocess.check_output(['ssh']+options+[target,shlex.quote(args.python)+' -c '+shlex.quote(code)],text=True,timeout=40).strip()
    try:
        local = str(work/'runner.sock')
        tunnel = subprocess.Popen(['ssh']+options+['-o','ExitOnForwardFailure=yes','-o','StreamLocalBindMask=0177','-o','StreamLocalBindUnlink=no','-N','-L',local+':'+descriptor['socketPath'],target],stderr=subprocess.PIPE)
        deadline=time.monotonic()+30
        while not os.path.exists(local):
            if tunnel.poll() is not None: raise RuntimeError(tunnel.stderr.read().decode())
            if time.monotonic()>deadline: raise RuntimeError('Unix forward timeout')
            time.sleep(.05)
        if os.stat(local).st_mode & 0o077: raise RuntimeError('Local socket is not private')
        sock=socket.socket(socket.AF_UNIX);sock.settimeout(90);sock.connect(local)
        reader=sock.makefile('r')
        def send(message):sock.sendall((json.dumps(message)+'\n').encode())
        def receive():
            nonlocal state,thread_id
            line=reader.readline()
            if not line:raise RuntimeError('Runner connection closed')
            msg=json.loads(line)
            if msg.get('sessionId') not in (None,session): return {}
            if msg.get('type')=='line':
                event=json.loads(msg['line'])
                if event.get('type') in ('tool_execution_start','tool_execution_end'):
                    tools[event.get('toolCallId')] = event
                if event.get('type')=='native_state':
                    state=event['data'];thread_id=state.get('threadId') or thread_id
                return event
            if msg.get('type')=='stderr':print('adapter diagnostic:',msg.get('text','').strip(),flush=True)
            return msg
        def wait(predicate,timeout=90):
            deadline=time.monotonic()+timeout
            while time.monotonic()<deadline:
                message=receive()
                if message.get('type')=='error':raise RuntimeError(message.get('message'))
                if predicate(message):return message
            raise RuntimeError('Expected native/runner message timed out')
        def command(value):
            identity='smoke-rpc-'+uuid.uuid4().hex
            send({'type':'send','sessionId':session,'line':json.dumps(dict(value,id=identity))})
            result=wait(lambda message:message.get('type')=='response' and message.get('id')==identity)
            if result.get('success') is not True:raise RuntimeError('Native command failed (never retried): '+json.dumps(result))
            return result.get('data',{})
        send({'type':'hello'})
        hello=wait(lambda message:message.get('type')=='hello')
        for key in ('node','jobId','runtimeId','generation','ownerPid'):
            if hello.get(key)!=descriptor.get(key):raise RuntimeError('Runner descriptor/hello mismatch: '+key)
        print('PASS: private Unix forward + exact bridge hello identity',flush=True)
        security=json.loads(remote("""import json,os,pathlib,stat
path=pathlib.Path(%r);pid=%r
fds=set()
for fd in pathlib.Path('/proc/'+str(pid)+'/fd').iterdir():
 try:
  target=os.readlink(str(fd))
  if target.startswith('socket:['):fds.add(target[8:-1])
 except OSError:pass
listeners=0
for table in ('/proc/net/tcp','/proc/net/tcp6'):
 for line in pathlib.Path(table).read_text().splitlines()[1:]:
  cols=line.split()
  if cols[3]=='0A' and cols[9] in fds:listeners+=1
print(json.dumps({'owned':path.stat().st_uid==os.getuid(),'directoryMode':path.parent.stat().st_mode & 511,'socketMode':path.stat().st_mode & 511,'tcpListeners':listeners}))
"""%(descriptor['socketPath'],hello['pid'])))
        if security!={'owned':True,'directoryMode':0o700,'socketMode':0o600,'tcpListeners':0}:raise RuntimeError('Bridge transport security mismatch: '+json.dumps(security))
        print('PASS: owned node-local0700 directory/socket0600, runner has no TCP listener',flush=True)
        argv=[args.python,'/home/'+user+'/.agent-remote/bin/codex-app-server-shim.py']
        env={'AGENT_REMOTE_SESSION_ID':session,'AGENT_REMOTE_CODEX':descriptor['managedCodexPath'],'AGENT_REMOTE_CODEX_SOCKET':descriptor['daemonSocketPath'],'AGENT_REMOTE_CODEX_VERSION':descriptor['managedCodexVersion'],'AGENT_REMOTE_CODEX_GENERATION':descriptor['generation'],'AGENT_REMOTE_CODEX_NODE':node}
        send({'type':'open','sessionId':session,'argv':argv,'cwd':'/tmp','env':env})
        wait(lambda message:message.get('type')=='opened')
        snapshot=command({'type':'get_state'})['native']
        thread_id=snapshot['threadId']
        print('Disposable threadId='+thread_id,flush=True)
        if snapshot.get('codexHome')!=descriptor['codexHome']:raise RuntimeError('Native owner home mismatch')
        print('PASS: deployed adapter readiness/default journal + inherited native settings; version='+snapshot['daemonVersion'],flush=True)
        if args.exercise:
            message = 'This is a disposable transport test. Do not use tools, run commands, or read or write files. '
            message += 'Write a detailed five-thousand-word essay about counting and number systems. Keep writing until the full requested length is reached.' if args.interrupt_immediately else 'Count upward from one to fifty in separate paragraphs with one short comment per number.'
            if args.sleep_tool: message = 'This is a disposable transport validation. Use the shell to run exactly sleep 30, then reply done. Do not read or write files and do not run any other command. Keep inherited approval and sandbox settings.'
            accepted=command({'type':'prompt','requestId':'smoke-start-'+uuid.uuid4().hex,'message':message})
            turn=accepted.get('turnId')
            if not turn:raise RuntimeError('Native start receipt has no turn identity')
            print('PASS: native turn/start acknowledged',flush=True)
            if not args.interrupt_immediately and not args.sleep_tool:
                steered=command({'type':'prompt','requestId':'smoke-steer-'+uuid.uuid4().hex,'expectedTurnId':turn,'message':'Transport steer test: stop counting at ten. Continue without using any tools.'})
                if steered.get('turnId') not in (None,turn):raise RuntimeError('Steer changed native turn identity')
                print('PASS: native steer acknowledged for observed turn',flush=True)
            if args.sleep_tool:
                deadline=time.monotonic()+60
                while time.monotonic()<deadline:
                    if any(event.get('type')=='tool_execution_start' and event.get('toolName')=='commandExecution' and 'sleep 30' in event.get('args',{}).get('command','') for event in tools.values()):break
                    if state.get('denials') or state.get('requests'):raise RuntimeError('Inherited native policy requires a decision or denied the tool; no override sent')
                    receive()
                else:raise RuntimeError('No running sleep30 native tool was observed')
                print('PASS: inherited-policy native commandExecution sleep30 observed running',flush=True)
            try:
                command({'type':'abort','expectedTurnId':turn})
            except RuntimeError as error:
                if 'no active turn to interrupt' not in str(error):raise
                ended=command({'type':'get_state'})['native']
                if not ended.get('interrupted') or ended.get('interruptedTurnId')!=turn:raise
                print('PASS: Stop terminal-state race reconciled to exact interrupted turn',flush=True)
            deadline=time.monotonic()+40
            while time.monotonic()<deadline:
                snapshot=command({'type':'get_state'})['native']
                if not snapshot.get('turnId'):
                    if not snapshot.get('interrupted'):raise RuntimeError('Turn ended without interrupted native status')
                    break
                time.sleep(.1)
            else:raise RuntimeError('Native interrupt did not settle')
            print('PASS: Stop interrupted exact native turn; explicit Continue available',flush=True)
        send({'type':'close','sessionId':session})
        wait(lambda message:message.get('type')=='closed');closed=True
        print('PASS: detached/closed only disposable adapter; bridge remains owned by batch job',flush=True)
    finally:
        if sock:
            if not closed:
                try:
                    if state.get('turnId'):command({'type':'abort','expectedTurnId':state['turnId']})
                    send({'type':'close','sessionId':session})
                    wait(lambda message:message.get('type')=='closed',timeout=15);closed=True
                except Exception as error:print('Own-session cleanup:',error,flush=True)
            sock.close()
        if closed:
            digest=hashlib.sha256(session.encode()).hexdigest()
            code="""from pathlib import Path
for name in (%r,%r):
 path=Path.home().resolve()/'.agent-remote/native-submissions'/name
 if path.is_symlink():raise RuntimeError('Unsafe journal cleanup path')
 path.unlink(missing_ok=True)
"""%(digest+'.json',digest+'.json.lock')
            try:remote(code)
            except Exception as error:print('Own-journal cleanup:',error,flush=True)
        if thread_id and not args.keep_thread:
            code="""import sys,os
os.environ['CODEX_HOME']=%r
sys.path.insert(0,str(__import__('pathlib').Path.home().resolve()/'.agent-remote/bin'))
from codex_app_server import Rpc
rpc=Rpc([%r,'app-server','proxy','--sock',%r],websocket=True,startup_timeout=30)
try:
 rpc.initialize();rpc.call('thread/archive',{'threadId':%r});print('PASS: disposable native thread archived')
finally:rpc.close()
"""%(descriptor['codexHome'],descriptor['managedCodexPath'],descriptor['daemonSocketPath'],thread_id)
            try:print(remote(code),flush=True)
            except Exception as error:print('Own-thread archive unavailable:',error,flush=True)
        if tunnel:
            tunnel.terminate()
            try:tunnel.wait(timeout=5)
            except subprocess.TimeoutExpired:tunnel.kill();tunnel.wait()
        shutil.rmtree(work)


if __name__=='__main__':main()
