// Exercise the built PWA across real WebSocket frames, not just final state.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {join,extname} from 'node:path';
import {WebSocketServer} from 'ws';
const {chromium}=await import(process.env.MA_PLAYWRIGHT_MODULE || 'playwright');
const sessionId='native-send-test';
let peer,seq=0,prompt,busy=false;
const send=message=>peer.send(JSON.stringify(message));
const emit=event=>send({type:'event',sessionId,seq:++seq,ts:Date.now(),event});
const server=createServer(async(req,res)=>{
 try {
  const path=new URL(req.url,'http://local').pathname;
  const body=await readFile(join(process.cwd(),'packages/client/dist',path==='/'?'index.html':path.slice(1)));
  res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css'}[path==='/'?'.html':extname(path)] || 'application/octet-stream'));
  res.end(body);
 } catch {res.statusCode=404;res.end();}
});
const wss=new WebSocketServer({server,path:'/ws'});
wss.on('connection',socket=>{
 peer=socket;
 socket.on('message',raw=>{
  const message=JSON.parse(raw);
  if(message.type==='auth') {
   send({type:'authed',hosts:['lab'],historyHosts:[],historySources:[],hostAgents:{lab:['codex']},defaultAgents:{lab:'codex'},version:'test'});
   send({type:'sessions',sessions:[{sessionId,host:'lab',agent:'codex',title:'Native send',cwd:'/work',state:'running',seq:0,busy:false,createdAt:1,lastActivity:1,native:{threadId:'thread'}}]});
  } else if(message.type==='attach') send({type:'attached',sessionId,since:seq,seq,gap:false,busy,hasOlder:false});
  else if(message.type==='prompt') prompt=message;
  else if(message.type==='ping') send({type:'pong'});
  else if(message.type==='models') send({type:'models',sessionId,models:[],available:false,reasoningLevels:[]});
 });
});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const browser=await chromium.launch({headless:true,...(process.env.MA_CHROME_PATH?{executablePath:process.env.MA_CHROME_PATH}:{})});
try {
 const page=await browser.newPage({viewport:{width:430,height:932}});
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 await page.addInitScript(()=>localStorage.setItem('agent-remote.token','test-token'));
 await page.goto(`http://127.0.0.1:${server.address().port}/#/s/${sessionId}`);
 await page.locator('#input').fill('Inspect home');
 await page.locator('#input').press('Enter');
 await page.locator('#transcript .bubble.user').waitFor();
 for(let i=0;!prompt && i<100;i++) await page.waitForTimeout(20);
 assert(prompt,'browser sends a stable request ID');
 await page.evaluate(()=>{
  window.sentBubble=document.querySelector('#transcript .bubble.user');
  window.badFrames=[];
  const check=()=>{
   const root=document.querySelector('#transcript');
   const users=root.querySelectorAll('.bubble.user');
   if(users.length!==1 || users[0]!==window.sentBubble || !root.firstElementChild?.contains(users[0])) window.badFrames.push({text:root.textContent,count:users.length,same:users[0]===window.sentBubble});
   window.frameCheck=requestAnimationFrame(check);
  };
  window.frameCheck=requestAnimationFrame(check);
 });
 const prefix='thread/turn/';
 emit({type:'native_receipt',requestId:prompt.requestId,turnId:'turn'});
 send({type:'prompt_accepted',sessionId,requestId:prompt.requestId,seq});
 await page.waitForTimeout(200); // Acceptance must not remove the bubble.
 busy=true;emit({type:'agent_start'});
 await page.waitForTimeout(200); // Activity arrives before the native user item.
 emit({type:'user_message',nativeKey:prefix+'live-user',nativeRevision:'1',text:'Inspect home'});
 await page.waitForTimeout(200);
 emit({type:'message_update',nativeKey:prefix+'reason',nativeRevision:'1',nativeActivity:true,message:{role:'assistant',content:[{type:'thinking',thinking:'Checking files'}]}});
 await page.waitForTimeout(100);
 emit({type:'native_turn_snapshot',threadId:'thread',turnId:'turn',keys:[prefix+'saved-user'],messageRoles:{[prefix+'saved-user']:'userMessage'},preserveActivity:true});
 emit({type:'user_message',nativeKey:prefix+'saved-user',nativeRevision:'1',text:'Inspect home'});
 await page.waitForTimeout(200);
 const frames=await page.evaluate(()=>{cancelAnimationFrame(window.frameCheck);return window.badFrames;});
 assert.deepEqual(frames,[],'every animation frame retains exactly the same user bubble above activity');
 // The same composer meter used by Pi also accepts native Codex readings.
 send({type:'sessions',sessions:[{sessionId,host:'lab',agent:'codex',title:'Native send',cwd:'/work',state:'running',seq,busy:true,createdAt:1,lastActivity:1,native:{threadId:'thread'},
  contextUsage:{state:'ready',tokens:23000,contextWindow:258400,model:'openai/model-a',approximate:false}}]});
 await page.waitForFunction(()=>document.querySelector('#context-ring')?.getAttribute('aria-label')?.includes('8% context used'));
 await page.locator('#context-ring').click();
 assert.equal(await page.locator('#context-details').isVisible(),true);
 assert.match(await page.locator('#context-summary').textContent(),/23,000 \/ 258,400 tokens/);
 assert.match(await page.locator('#context-remaining-value').textContent(),/235,400 tokens/);
 assert.deepEqual(errors,[]);
 console.log('PASS native send: original bubble stays visible and above activity through acknowledgement, delayed echo and canonical IDs');
} finally {
 await browser.close();for(const socket of wss.clients) socket.terminate();wss.close();
 await new Promise(resolve=>server.close(resolve));
}
