// Actual built PWA + WebSocket: each snapshot must paint before completion.
// npm run build --workspace packages/client && node test/streaming-client-browser.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { WebSocketServer } from 'ws';
const { chromium } = await import(process.env.MA_PLAYWRIGHT_MODULE || 'playwright');
const parentId = 'native-parent', childId = 'native-child';
const reason = 'Codex manages this subagent through its parent. Send instructions in the parent conversation.';
const base = {host:'lab',publicHost:'lab',agent:'codex',cwd:'/work',state:'running',seq:0,createdAt:1,lastActivity:1};
const parent = {...base,sessionId:parentId,title:'Parent task',busy:false,native:{threadId:'parent-thread',node:'cnode05'}};
const child = {...base,sessionId:childId,title:'Research child',parentId,rootId:parentId,depth:1,busy:true,native:{threadId:'child-thread',node:'cnode05',subagent:{parentThreadId:'parent-thread',agentPath:'parent/child',readOnly:true,reason}}};
let peer, seq = 0, attached;
const received = [];
const send = message => peer.send(JSON.stringify(message));
const emit = event => send({type:'event',sessionId:parentId,seq:++seq,ts:Date.now(),event});
const server = createServer(async (req,res) => {
 try {
  const path = new URL(req.url,'http://local').pathname;
  const body = await readFile(join(process.cwd(),'packages/client/dist',path==='/'?'index.html':path.slice(1)));
  res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css'}[path==='/'?'.html':extname(path)]||'application/octet-stream'));res.end(body);
 } catch {res.statusCode=404;res.end();}
});
const wss = new WebSocketServer({server,path:'/ws'});
wss.on('connection', socket => {
 peer=socket;
 socket.on('message', raw => {
  const message=JSON.parse(raw);received.push(message);
  if(message.type==='auth') {
   send({type:'authed',hosts:['lab'],historyHosts:[],historySources:[],hostAgents:{lab:['codex']},defaultAgents:{lab:'codex'},version:'test'});
   send({type:'sessions',sessions:[parent,child]});
  } else if(message.type==='attach') {
   attached=message.sessionId;
   send({type:'attached',sessionId:attached,since:0,seq:attached===parentId?seq:0,gap:false,busy:attached===childId,hasOlder:false});
   if(attached===childId) send({type:'event',sessionId:childId,seq:1,ts:Date.now(),event:{type:'message_end',nativeKey:'child/turn/message',nativeRevision:'1',message:{role:'assistant',content:[{type:'text',text:'Research in progress.'}]}}});
  } else if(message.type==='ping') send({type:'pong'});
  else if(message.type==='models') send({type:'models',sessionId:message.sessionId,models:[],available:false,reasoningLevels:[]});
 });
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser=await chromium.launch({headless:true,...(process.env.MA_CHROME_PATH?{executablePath:process.env.MA_CHROME_PATH}:{})});
try {
 const page=await browser.newPage({viewport:{width:1280,height:900}});
 page.setDefaultTimeout(5000);
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 await page.addInitScript(()=>localStorage.setItem('agent-remote.token','test-token'));
 await page.goto(`http://127.0.0.1:${server.address().port}/#/s/${parentId}`);
 await page.locator('#input').waitFor();
 // A pending link can precede the native tool, while discovery finishes later.
 emit({type:'native_subagent_link',toolCallId:'spawn',nativeChildSessionId:childId});
 emit({type:'tool_execution_start',nativeKey:'parent/turn/spawn',nativeRevision:'1',toolCallId:'spawn',toolName:'subAgentActivity',args:{task:'Research'}});
 const card=page.locator('#transcript .open-child');await card.waitFor();
 assert.match(await card.textContent(),/Research child/);
 assert.match(await card.textContent(),/Working/);
 emit({type:'tool_execution_end',nativeKey:'parent/turn/spawn',nativeRevision:'2',toolCallId:'spawn',toolName:'subAgentActivity',result:{content:[]}});
 await page.waitForFunction(()=>!document.querySelector('#transcript .spinner'));
 assert.match(await card.textContent(),/Working/,'tool completion does not finish child');
 // Existing sidebar tree and transcript card both point to the same session.
 const disclosure=page.locator(`[data-tree="${parentId}"]`);
 await disclosure.waitFor();
 if(await disclosure.getAttribute('aria-expanded')!=='true') await disclosure.click();
 const treeChild=page.locator(`.session-entry.child [data-id="${childId}"]`).first();
 await treeChild.waitFor();await treeChild.click();
 await page.locator('#subagent-readonly').waitFor();
 assert.equal(await page.locator('#subagent-readonly').textContent(),reason);
 await page.getByText('Research in progress.',{exact:true}).waitFor();
 send({type:'event',sessionId:childId,seq:2,ts:Date.now(),event:{type:'native_request',request:{id:'approval',method:'item/commandExecution/requestApproval',params:{}}}});
 send({type:'event',sessionId:childId,seq:3,ts:Date.now(),event:{type:'native_state',data:{interrupted:true,canContinue:true}}});
 await page.waitForTimeout(100);
 assert.equal(await page.locator('#native-panel button').count(),0,'read-only child exposes no native approvals or Continue');
 for(const selector of ['#input','#send','#model','#reasoning','#resume','#composer']) assert.equal(await page.locator(selector).count(),0,selector+' unavailable on read-only child');
 // A synthetic submit also cannot reach the transport without a composer.
 await page.locator('#session-composer').dispatchEvent('submit',{bubbles:true,cancelable:true});
 assert.equal(received.some(message=>message.sessionId===childId&&['prompt','abort','set_model','set_reasoning','native_action','native_reply'].includes(message.type)),false);
 for (const state of ['dead','archived']) {
  child.state=state;child.busy=false;send({type:'sessions',sessions:[parent,child]});
  const reconnect=page.getByRole('button',{name:'Reconnect view',exact:true});await reconnect.waitFor();
  assert.equal(await page.locator('#input,#send,#model,#reasoning').count(),0);
  const previousResumes=received.filter(message=>message.type==='resume'&&message.sessionId===childId).length;
  await reconnect.click();
  await page.waitForFunction(()=>document.querySelector('#resume')?.textContent==='Reconnecting view…');
  assert.equal(received.filter(message=>message.type==='resume'&&message.sessionId===childId).length,previousResumes+1,'only view reconnect requested');
  send({type:'error',sessionId:childId,message:'No active allocation is available.'});
  await page.getByRole('button',{name:'Reconnect view',exact:true}).waitFor();
  assert.equal(received.some(message=>message.sessionId===childId&&['prompt','abort','set_model','set_reasoning','native_action','native_reply'].includes(message.type)),false);
 }
 await page.locator(`.lineage[data-session="${parentId}"]`).click();
 await page.locator('#input').waitFor();
 assert.equal(new URL(page.url()).hash,`#/s/${parentId}`);
 assert.deepEqual(errors,[]);
 console.log('PASS native child uses existing session tree/cards and parent navigation, remains read-only, and follows roster busy state');
} finally {
 await browser.close();for(const socket of wss.clients) socket.terminate();wss.close();await new Promise(resolve=>server.close(resolve));
}
