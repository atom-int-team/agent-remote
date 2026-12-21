// Actual built PWA + WebSocket: each snapshot must paint before completion.
// npm run build --workspace packages/client && node test/streaming-client-browser.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { WebSocketServer } from 'ws';
const { chromium } = await import(process.env.MA_PLAYWRIGHT_MODULE || 'playwright');
const parentId = '71d802bb-89c1-438c-8bb8-83f1a7cbfee5', childId = 'native-child';
const reason = 'Codex manages this subagent through its parent. Send instructions in the parent conversation.';
const base = {host:'lab',publicHost:'lab',agent:'codex',cwd:'~/',state:'running',seq:0,createdAt:1,lastActivity:1};
const parent = {...base,sessionId:parentId,title:'Home directory audit',busy:false,native:{threadId:'01a16d7f-7914-7dc1-863c-7761887a3bb0',node:'cnode05',daemonVersion:'0.162.1',model:'gpt-6-astra',effort:'medium',approvalPolicy:'on-request',approvalsReviewer:'auto_review',sandboxPolicy:{type:'workspaceWrite',writableRoots:[],networkAccess:false},turnId:null}};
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
   send({type:'sessions',sessions:[parent]});
  } else if(message.type==='attach') {
   attached=message.sessionId;
   send({type:'attached',sessionId:attached,since:0,seq:attached===parentId?seq:0,gap:false,busy:attached===childId,hasOlder:false});
   if (attached===parentId) {
    for (const [state,detail] of [['starting','checking the queue on lab'],['reconnecting','reconnecting'],['reconnecting','reconnecting'],['running','reattached']]) send({type:'status',sessionId:parentId,seq:++seq,state,detail});
    emit({type:'user_message',text:'Could you check what can safely be cleaned up in my home directory?'});
    emit({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'I’ll check the project folders and caches, and ask subagents to inspect MLIP, LAMMPS, and UPET.'}]}});
    emit({type:'message_end',message:{role:'assistant',content:[{type:'text',text:'The audit is complete. **About 5.2 GiB could be reclaimed** without removing the environments or models your workflows use.\n\n- **Package cache:** 3.28 GiB of downloaded packages.\n- **Build artifacts:** old static libraries and object files.\n- **Keep:** active environments, trained models, and the LAMMPS executable used by your workflow.\n\nNo files have been changed.'}]}});
   }
  } else if(message.type==='ping') send({type:'pong'});
  else if(message.type==='models') send({type:'models',sessionId:message.sessionId,requestId:message.requestId,models:[{id:'openai/gpt-6-astra',name:'GPT-6 Astra'}],available:true,current:'openai/gpt-6-astra',reasoning:'medium',reasoningLevels:['low','medium','high']});
 });
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser=await chromium.launch({headless:true,...(process.env.MA_CHROME_PATH?{executablePath:process.env.MA_CHROME_PATH}:{})});
const shots=process.env.MA_CONNECTION_SHOTS || '/tmp/agent-remote-connection-preview';
await mkdir(shots,{recursive:true});
try {
 for (const width of [1280,390]) {
  parent.state="running"; parent.detail=""; parent.native.interrupted=false;
  const context=await browser.newContext({viewport:{width,height:844},deviceScaleFactor:2,colorScheme:'light',isMobile:width<600,hasTouch:width<600});
  const page=await context.newPage();page.setDefaultTimeout(5000);
  const errors=[];page.on('pageerror',e=>errors.push(e.message));
  await page.addInitScript(()=>localStorage.setItem('agent-remote.token','test-token'));
  await page.goto(`http://127.0.0.1:${server.address().port}/#/s/${parentId}`);
  await page.locator('#input').waitFor();
  await page.waitForFunction(()=>document.querySelector('#connection-button')?.dataset.connection==='connected');
  await page.getByText('No files have been changed.',{exact:false}).waitFor();
  const before=await page.locator('#transcript').boundingBox();
  const button=page.locator('#connection-button');
  await page.screenshot({path:join(shots,`connection-closed-${width}.png`)});
  await button.click();
  await page.waitForFunction(()=>document.querySelector('#session-status')?.matches(':popover-open') && document.querySelector('#connection-button')?.getAttribute('aria-expanded')==='true');
  const after=await page.locator('#transcript').boundingBox();
  assert.deepEqual(after,before,'opening details does not move or resize the conversation');
  const box=await page.locator('#session-status').boundingBox();
  assert.ok(box.height<=844*.4+1 && box.x>=0 && box.x+box.width<=width,'compact popover fits viewport');
  assert.equal(await button.getAttribute('aria-expanded'),'true');
  assert.equal(await page.locator('#native-details').isVisible(),false,'technical metadata collapsed');
  await page.screenshot({path:join(shots,`connection-open-${width}.png`)});
  await page.locator('#connection-technical > summary').click();
  assert.match(await page.locator('#native-details').innerText(),/Workspace writes · Network disabled/);
  assert.ok((await page.locator('#session-status').boundingBox()).height<=844*.4+1,'expanded technical details scroll within cap');
  await page.keyboard.press('Escape');
  assert.equal(await page.locator('#session-status').isVisible(),false);
  await page.waitForFunction(()=>document.querySelector('#connection-button')?.getAttribute('aria-expanded')==='false');
  await button.click();await page.locator(width < 600 ? '.draft-preview' : '#input').click();
  assert.equal(await page.locator('#session-status').isVisible(),false,'outside tap dismisses');
  for (const [state,detail,expected] of [['reconnecting','Reconnecting to cnode05','connecting'],['dead','connection refused','error'],['archived','','disconnected'],['running','','connected']]) {
   parent.state=state;parent.detail=detail;parent.native.interrupted=true;
   send({type:'sessions',sessions:[parent]});
   await page.waitForFunction(expected=>document.querySelector('#connection-button')?.dataset.connection===expected,expected);
   if(expected==='connecting') {
    assert.notEqual(await button.locator('svg').evaluate(el=>getComputedStyle(el).animationName),'none');
    await page.emulateMedia({reducedMotion:'reduce'});
    assert.equal(await button.locator('svg').evaluate(el=>getComputedStyle(el).animationName),'none');
    await page.emulateMedia({reducedMotion:'no-preference'});
   }
   if(width===1280) await page.locator('.session-topbar').screenshot({path:join(shots,`connection-${expected}.png`)});
  }
  assert.deepEqual(errors,[]);
  await context.close();
 }
 console.log('PASS connection popover: desktop/mobile size, stable transcript, dismissal, metadata, connection states. Screenshots: '+shots);
} finally {await browser.close();for(const socket of wss.clients)socket.terminate();wss.close();await new Promise(resolve=>server.close(resolve));}
