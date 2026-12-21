"""Runner-only deployment validates before replacement and touches no helpers."""
import os
from pathlib import Path
import subprocess
import sys
import tempfile

script=Path(__file__).resolve().parents[1]/'scripts/deploy-cluster.sh'
with tempfile.TemporaryDirectory() as temp:
 root=Path(temp);bin=root/'bin';bin.mkdir();remote=root/'remote';remote.mkdir()
 installed=remote/'.agent-remote/bin/runner.py';installed.parent.mkdir(parents=True);installed.write_text('# old runner\n')
 helper=installed.parent/'codex-rpc-shim.py';helper.write_text('# untouched\n')
 (bin/'ssh').write_text('#!'+sys.executable+'''\nimport os,subprocess,sys
command=sys.argv[-1].replace('$HOME',os.environ['MOCK_REMOTE'])
sys.exit(subprocess.call(['/bin/bash','-c',command],cwd=os.environ['MOCK_REMOTE']))
''')
 (bin/'scp').write_text('#!'+sys.executable+'''\nimport os,pathlib,shutil,sys
source,destination=sys.argv[-2:];target=pathlib.Path(os.environ['MOCK_REMOTE'])/destination.split(':',1)[1]
if os.environ.get('BAD_UPLOAD'):target.write_text('def broken(')
else:shutil.copyfile(source,target)
''')
 for path in bin.iterdir():path.chmod(0o700)
 env=dict(os.environ,PATH=str(bin)+os.pathsep+os.environ['PATH'],MOCK_REMOTE=str(remote))
 failed=subprocess.run(['bash',str(script),'mock','--runner-only'],env=dict(env,BAD_UPLOAD='1'),capture_output=True,text=True)
 assert failed.returncode!=0
 assert installed.read_text()=='# old runner\n'
 assert not list(installed.parent.glob('*.deploy-*'))
 good=subprocess.run(['bash',str(script),'mock','--runner-only'],env=env,capture_output=True,text=True)
 assert good.returncode==0,good.stdout+good.stderr
 assert installed.read_bytes()==(script.parents[1]/'cluster/runner.py').read_bytes()
 assert helper.read_text()=='# untouched\n'
 assert set(p.name for p in installed.parent.iterdir())=={'runner.py','codex-rpc-shim.py'}
 print('PASS runner-only deploy: validate before atomic replacement, failure cleanup, and no unrelated uploads')
