import gzip
import importlib.util
import json
from pathlib import Path
import tempfile

spec = importlib.util.spec_from_file_location('compact', Path(__file__).resolve().parents[1] / 'scripts/compact-session-logs.py')
c = importlib.util.module_from_spec(spec)
spec.loader.exec_module(c)
message = {'role': 'assistant', 'content': [{'type': 'text', 'text': 'final'}]}
events = [
 {'type':'message_update','message':{'role':'assistant','content':[{'type':'text','text':'fi'}]}},
 {'type':'message_update','message':message,'assistantMessageEvent':{'partial':message,'delta':'nal'}},
 {'type':'message_end','message':message},
 {'type':'agent_end','messages':[message],'reason':'done'},
 {'type':'agent_end','messages':[dict(message, error='unique')]},
 {'type':'message_update','message':message,'nativeKey':'key','nativeRevision':'old'},
 {'type':'message_update','message':message,'nativeKey':'key','nativeRevision':'new'},
 {'type':'message_update','message':message,'extra':'preserve me'},
 {'type':'message_update','message':message},
 {'type':'message_update'},
]
with tempfile.TemporaryDirectory() as temp:
 root=Path(temp); source=root/'source';target=root/'out';backup=root/'backup.gz'
 original=b''.join(c.encoded({'type':'event','sessionId':'test','event':e,'rseq':i,'seq':i,'ts':i})+b'\n' for i,e in enumerate(events,1))
 source.write_bytes(original)
 report=c.compact(source,target,backup,tail_bytes=0)
 rows=[json.loads(line) for line in target.read_bytes().splitlines()]
 assert rows[0]['event']=={'type':'message_update'}
 assert rows[1]['event']['message']==message
 assert rows[1]['event']['assistantMessageEvent']=={'delta':'nal'}
 assert rows[3]['event']=={'type':'agent_end','reason':'done'}
 assert rows[4]['event']==events[4]
 assert [r['event'] for r in rows[5:]]==events[5:]
 assert gzip.decompress(backup.read_bytes())==original==source.read_bytes()
 assert report['rows']==len(events)
 # Recovery readers see exactly the same bounded suffix.
 protected=root/'protected'
 c.compact(source,protected,root/'protected.gz',tail_bytes=len(original))
 assert protected.read_bytes()==original
 prefix=sum(len(line) for line in original.splitlines(keepends=True)[:2])
 tail=len(original)-prefix
 c.compact(source,root/'suffix',root/'suffix.gz',tail_bytes=tail)
 assert (root/'suffix').read_bytes()[-tail:]==original[-tail:]
 assert json.loads((root/'suffix').read_bytes().splitlines()[0])['event']=={'type':'message_update'}
 # An interrupted or damaged log is refused, never partially applied.
 source.write_bytes(original+b'{"seq":11')
 try:c.compact(source,root/'torn-out',root/'torn.gz')
 except ValueError:pass
 else:raise AssertionError('accepted torn log')
 print('PASS compaction: exact backups, cursors, final snapshots, native revisions, unknown fields and torn-log refusal')
