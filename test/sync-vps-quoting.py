"""The deploy command must survive both local Bash 3.2 and the remote shell."""
from pathlib import Path
import subprocess

script=(Path(__file__).resolve().parents[1]/'scripts/sync-vps.sh').read_text()
helper=script[script.index('remote_quote() {'):script.index('echo "Syncing')]
for value in ['simple',"a'b",'quotes " and $dollar and $(printf expanded) and `printf expanded`',"trailing\n", "'\n'",'']:
    quoted=subprocess.check_output(['/bin/bash','-c',helper+'\nremote_quote "$1"','test',value],text=True)
    result=subprocess.check_output(['/bin/sh','-c','printf %s '+quoted],text=True)
    assert result==value,(value,quoted,result)
print('PASS deploy quoting: apostrophes, substitution literals, newlines and empty values round-trip safely')
