import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'native-subagent-'));
try {
 for (const name of ['native','render/transcript','render/activity']) await build({entryPoints:[`packages/client/src/${name}.ts`],outfile:join(dir,name.replace('/','-')+'.mjs'),bundle:true,format:'esm',logLevel:'silent'});
 const { Transcript } = await import(join(dir,'render-transcript.mjs'));
 const { toolLabel } = await import(join(dir,'render-activity.mjs'));
 const { nativeReadOnlyReason, renderNativePanel, canMoveNative } = await import(join(dir,'native.mjs'));
 for (const native of [false,true]) for (const phase of ['start','update','end']) {
  const transcript = new Transcript();
  const base = {toolCallId:'tool',toolName:'subAgentActivity',...(native ? {nativeKey:'thread/turn/tool',nativeRevision:'1'} : {})};
  if (phase === 'update' && !native) transcript.apply({...base,type:'tool_execution_start'});
  transcript.apply({...base,type:`tool_execution_${phase}`,nativeChildSessionId:'child'});
  const tool = transcript.items.find(item=>item.kind==='tool');
  assert.equal(tool.childId,'child',`${native?'native':'normal'} ${phase} links existing child UI`);
  assert.equal(toolLabel(tool),phase==='end'?'Updated subagent activity':'Following subagent');
 }
 for (const native of [false,true]) for (const linkFirst of [false,true]) {
  const transcript = new Transcript();
  const link={type:'native_subagent_link',toolCallId:'linked',nativeChildSessionId:'delayed-child'};
  const tool={type:'tool_execution_start',toolCallId:'linked',toolName:'subAgentActivity',...(native?{nativeKey:'t/u/linked',nativeRevision:'1'}:{})};
  transcript.apply(linkFirst?link:tool);transcript.apply(linkFirst?tool:link);
  assert.equal(transcript.items.length,1,'link adds no activity item');
  assert.equal(transcript.items[0].childId,'delayed-child','async link survives either arrival order');
 }
 const childView = new Transcript();
 const inherited = {type:'user_message',text:'same',nativeKey:'child/parent-turn/item-1',nativeRevision:'1'};
 const own = {...inherited,nativeKey:'child/own-turn/item-2'};
 childView.apply(inherited); childView.apply(own);
 assert.equal(childView.hideInheritedNativeTurns('child',['parent-turn']),true);
 assert.equal(childView.items.length,1,'late metadata removes inherited content');
 childView.apply({...inherited,nativeRevision:'2'});
 childView.prependHistory([{type:'event',seq:1,sessionId:'child',event:inherited}]);
 assert.equal(childView.items.length,1,'replay and pagination cannot resurrect parent content');
 assert.equal(childView.items[0].text,'same','identical text in a child turn stays visible');
 childView.reset(); childView.apply(inherited);
 assert.equal(childView.items.length,1,'opening another chat clears suppression');
 const transcript = new Transcript();
 transcript.apply({type:'tool_execution_end',toolCallId:'session',toolName:'session_start',result:{details:{sessionId:'pi-child',agent:'pi'}}});
 assert.equal(transcript.items.find(item=>item.kind==='tool').childId,'pi-child','Pi session details mapping remains intact');
 const state = {threadId:'t',handoffAvailable:true,subagent:{parentThreadId:'p',agentPath:'p/child',readOnly:true,reason:'Controlled by the parent.'},requests:[{id:1}],denials:[{}],interrupted:true};
 assert.equal(nativeReadOnlyReason(state),'Controlled by the parent.');
 assert.equal(canMoveNative({...state,requests:[],denials:[]}),false);
 const root = {dataset:{},replaceChildren(){this.cleared=true;}};
 renderNativePanel(root,state,{reply(){throw Error('unexpected action');},action(){throw Error('unexpected action');}});
 assert.equal(root.hidden,true); assert.equal(root.cleared,true,'read-only child never exposes native action cards');
 assert.equal(nativeReadOnlyReason({...state,subagent:{...state.subagent,readOnly:false}}),undefined);
 assert.match(toolLabel({name:'collabAgentToolCall',state:'done'}),/Coordinated agents/);
 console.log('PASS native child links, labels, read-only controls and Pi compatibility');
} finally { rmSync(dir,{recursive:true,force:true}); }
