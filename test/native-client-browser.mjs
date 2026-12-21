// Built PWA + a real WebSocket, with native request and history fixtures.
// npm run build --workspace packages/client && node test/native-client-browser.mjs
// MA_PLAYWRIGHT_MODULE may point to an external playwright install.
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile, mkdir } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { WebSocketServer } from 'ws';
const { chromium } = await import(process.env.MA_PLAYWRIGHT_MODULE || 'playwright');
const approval = {id:1,method:'item/commandExecution/requestApproval',params:{command:'git status',availableDecisions:['accept',{acceptWithExecpolicyAmendment:{execpolicy_amendment:['git','status']}},'decline']},generation:'g'};
const question = {id:2,method:'item/tool/requestUserInput',params:{questions:[{id:'target',question:'Choose a target',options:[{label:'Test',description:'Test environment'},{label:'Production'}]}]},generation:'g'};
const unknown = {id:3,method:'unsupported/request',params:{description:'terminal only'},generation:'g'};
const native = {guardianOverrideSupported:true,threadId:'thread-1',node:'cnode1',daemonVersion:'test',approvalPolicy:'on-request',sandboxPolicy:{type:'workspace-write'},model:'codex-test',effort:'high',requests:[approval,question,unknown],queue:[{text:'queued follow-up'}],denials:[],interrupted:false};
const session = {sessionId:'session-1',host:'hidden-native',publicHost:'lab',agent:'codex',title:'Native conversation',cwd:'/work',state:'running',createdAt:Date.now(),lastActivity:Date.now(),seq:0,busy:true,native};
const messages=[];
let promptCount=0, peer, nextPromptError;
let eventSequence=0;
const send=(socket,message)=>socket.send(JSON.stringify(message.type==='event'?{...message,seq:++eventSequence}:message));
const server=createServer(async(req,res)=>{
 const path = new URL(req.url,'http://local').pathname;
 try {
  const asset=path==='/'?'index.html':path.slice(1);
  if(asset.includes('..')) throw new Error('path');
  const body=await readFile(join(process.cwd(),'packages/client/dist',asset));
  res.setHeader('Content-Type',({'.html':'text/html','.js':'text/javascript','.css':'text/css'}[extname(asset)] || 'application/octet-stream'));
  res.end(body);
 }catch {res.statusCode=404;res.end();}
});
const wss=new WebSocketServer({server,path:'/ws'});
wss.on('connection',socket=>{peer=socket;socket.on('message',raw=>{
 const msg=JSON.parse(raw);messages.push(msg);
 if(msg.type==='auth'){
  send(socket,{type:'authed',hosts:['lab'],historyHosts:['lab'],historySources:[{host:'lab',agent:'codex'}],hostAgents:{lab:['codex']},defaultAgents:{lab:'codex'},version:'test'});
  send(socket,{type:'sessions',sessions:[session]});
 }else if(msg.type==='attach') send(socket,{type:'attached',sessionId:'session-1',since:0,seq:0,gap:false,busy:true,hasOlder:false});
 else if(msg.type==='ping')send(socket,{type:'pong'});
 else if(msg.type==='models')send(socket,{type:'models',sessionId:'session-1',models:[],available:false,reasoningLevels:[],current:'codex-test'});
 else if(msg.type==='native_reply'){
  native.requests=native.requests.filter(request=>request.id!==msg.requestId);
  send(socket,{type:'event',sessionId:'session-1',seq:messages.length,event:{type:'native_resolved',requestId:msg.requestId}});
 }else if(msg.type==='prompt'){
  promptCount++;
  if(nextPromptError){send(socket,{type:'error',sessionId:msg.sessionId,requestId:msg.requestId,...nextPromptError});nextPromptError=undefined;}
  else if(promptCount===1){
   send(socket,{type:'event',sessionId:msg.sessionId,event:{type:'user_message',nativeKey:'thread/turn/terminal-equal-text',nativeRevision:'r1',text:msg.message}});
   setTimeout(()=>send(socket,{type:'error',code:'delivery_unconfirmed',message:'Delivery unconfirmed',sessionId:msg.sessionId,requestId:msg.requestId}),400);
  }
  else send(socket,{type:'prompt_accepted',sessionId:msg.sessionId,requestId:msg.requestId,seq:messages.length});
 }else if(msg.type==='codex_history_list')send(socket,{type:'codex_history_page',requestId:msg.requestId,host:'lab',agent:'codex',threads:[{host:'lab',agent:'codex',threadId:'conflict',name:'Divergent conversation',cwd:'/work',bytes:100,modified:Date.now(),resolution:'conflict',sourceId:'cnode2',sources:[{sourceId:'cnode1',codexHome:'/home/u/.codex-cnode1'},{sourceId:'cnode2',codexHome:'/home/u/.codex-cnode2'}]}],hasMore:false});
 else if(msg.type==='codex_history_read')send(socket,{type:'codex_history_chunk',requestId:msg.requestId,host:msg.host,threadId:msg.threadId,entries:[],through:0,hasOlder:false});
});});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const address=server.address();
const browser=await chromium.launch({headless:true,...(process.env.MA_CHROME_PATH?{executablePath:process.env.MA_CHROME_PATH}:{})});
try{
 const context=await browser.newContext({viewport:{width:430,height:932}});
 await context.addInitScript(()=>localStorage.setItem('agent-remote.token','test-token'));
 const page=await context.newPage();
 const errors=[];page.on('pageerror',error=>errors.push(error.message));
 const base=`http://127.0.0.1:${address.port}`;
 const artifactDir=process.env.MA_SCREENSHOT_DIR || '/tmp/mcodex-client-screenshots';await mkdir(artifactDir,{recursive:true});
 await page.goto(`${base}/#/s/session-1`);
 await page.locator('.native-request').filter({hasText:'Codex has a question'}).waitFor();
 assert.equal(await page.locator('.session-subtitle').textContent(),'Codex · lab · cnode1 · /work');
 await page.screenshot({path:join(artifactDir,'native-requests-mobile.png'),fullPage:true});
 const commandCard=page.locator('.native-request').filter({hasText:'Codex needs a decision'}).filter({hasText:'git status'});
 await commandCard.getByRole('button',{name:'accept',exact:true}).click();
 await page.waitForFunction(()=>!document.querySelector('#native-panel')?.textContent.includes('git status'));
 assert.deepEqual(messages.find(msg=>msg.type==='native_reply'&&msg.requestId===1).result,{decision:'accept'});
 const questionCard=page.locator('.native-request').filter({hasText:'Codex has a question'});
 await questionCard.locator('select').selectOption('Test');
 await page.evaluate(()=>window.nativeDraftInput=document.querySelector('.native-request select'));
 send(peer,{type:'event',sessionId:'session-1',seq:40,event:{type:'native_state',data:{model:'updated-model',queue:[{text:'updated queue'}],tokenUsage:{total:100}}}});
 await page.waitForTimeout(75);
 assert.equal(await questionCard.locator('select').inputValue(),'Test','unrelated native state keeps question draft');
 assert.equal(await page.evaluate(()=>window.nativeDraftInput===document.querySelector('.native-request select')),true,'question DOM stays keyed across token/model/queue updates');
 await questionCard.getByRole('button',{name:'Send answers'}).click();
 await page.waitForFunction(()=>!document.querySelector('#native-panel')?.textContent.includes('Choose a target'));
 assert.deepEqual(messages.find(msg=>msg.type==='native_reply'&&msg.requestId===2).result,{answers:{target:{answers:['Test']}}});
 const unknownCard=page.locator('.native-request').filter({hasText:'unsupported/request'});
 assert.equal(await unknownCard.getByRole('button').count(),0);
 assert.match(await unknownCard.textContent(),/Answer in mcodex/);
 await page.locator('#input').fill('Preserve this prompt');
 await page.locator('#composer').evaluate(form=>form.requestSubmit());
 await page.waitForFunction(()=>document.querySelectorAll('#transcript .bubble.user').length===2);
 await page.locator('.delivery-unconfirmed').waitFor();
 await page.waitForFunction(()=>document.querySelectorAll('#transcript .bubble.user').length===1);
 await page.screenshot({path:join(artifactDir,'delivery-unconfirmed-mobile.png'),fullPage:true});
 const first=messages.find(msg=>msg.type==='prompt');
 assert.equal(await page.locator('.delivery-unconfirmed pre').textContent(),'Preserve this prompt');
 await page.reload();
 await page.locator('.delivery-unconfirmed').waitFor();
 assert.equal(promptCount,1,'unconfirmed prompt is not resent on reconnect');
 page.once('dialog',dialog=>dialog.accept());
 await page.getByRole('button',{name:'Retry as a new message…'}).click();
 await page.waitForFunction(()=>!document.querySelector('.delivery-unconfirmed'));
 const retried=messages.filter(msg=>msg.type==='prompt');
 assert.equal(retried.length,2);assert.notEqual(retried[1].requestId,first.requestId);
 await page.waitForFunction(()=>document.querySelectorAll('#transcript .bubble.user').length===0);
 send(peer,{type:'event',sessionId:'session-1',seq:100,event:{type:'native_review',method:'guardian/review',params:{command:'rm dangerous',review:{status:'denied',reason:'blocked'}}}});
 await page.getByRole('button',{name:'Override this decision…'}).waitFor();
 page.once('dialog',dialog=>dialog.dismiss());
 await page.getByRole('button',{name:'Override this decision…'}).click();
 assert.equal(messages.filter(msg=>msg.type==='native_action').length,0,'dismissed confirmation does not override');
 page.once('dialog',dialog=>dialog.accept());
 await page.getByRole('button',{name:'Override this decision…'}).click();
 await page.waitForTimeout(50);
 assert.equal(messages.find(msg=>msg.type==='native_action').action,'guardian_override');
 send(peer,{type:'event',sessionId:'session-1',seq:101,event:{type:'native_state',data:{guardianOverrideSupported:false,guardianOverrideExplanation:'Override is not validated for this daemon.'}}});
 await page.waitForTimeout(50);
 assert.equal(await page.getByRole('button',{name:'Override this decision…'}).isDisabled(),true);
 assert.match(await page.locator('#native-panel').textContent(),/Override is not validated/);
 nextPromptError={code:'delivery_unconfirmed',message:'Continue delivery is unknown'};
 send(peer,{type:'event',sessionId:'session-1',event:{type:'native_state',data:{interrupted:true}}});
 await page.getByRole('button',{name:'Continue response',exact:true}).click();
 await page.locator('.delivery-unconfirmed').waitFor();
 assert.equal(await page.locator('.delivery-unconfirmed pre').textContent(),'Continue.');
 assert.equal(messages.filter(msg=>msg.type==='prompt').at(-1).message,'Continue.');
 await page.getByRole('button',{name:'Dismiss',exact:true}).click();
 await page.screenshot({path:join(artifactDir,'native-mobile.png'),fullPage:true});
 await page.locator('.draft-preview').click();
 await page.locator('#model').click();
 await page.locator('#picker-settings-toggle').click();
 assert.equal(await page.locator('#model-default').count(),0,'native settings omit new-session defaults');
 assert.match(await page.locator('#picker-sheet').textContent(),/Conversation settings — also affect mcodex/);
 await page.evaluate(()=>{const stale=document.createElement('input');stale.id='model-default';stale.type='checkbox';stale.checked=true;document.querySelector('#picker-sheet').append(stale);document.querySelector('#model-custom-details').open=true;});
 await page.locator('#model-custom').fill('openai/selected-test-model');
 await page.locator('#model-use').click();
 await page.waitForTimeout(50);
 assert.equal(messages.find(msg=>msg.type==='set_model').forNewSessions,false,'native settings ignore stale default checkbox');
 await page.goto(`${base}/#/history`);
 await page.getByRole('button',{name:/Divergent conversation/}).click();
 await page.locator('#history-source').waitFor();
 assert.equal(messages.filter(msg=>msg.type==='codex_history_read').length,0,'conflict preview does not choose a source implicitly');
 assert.equal(await page.locator('#continue-codex').isDisabled(),true);
 await page.locator('#history-source').selectOption('cnode1');
 await page.waitForTimeout(50);
 assert.equal(messages.find(msg=>msg.type==='codex_history_read').source,'cnode1');
 await page.screenshot({path:join(artifactDir,'history-source-mobile.png'),fullPage:true});
 await page.locator('#continue-codex').click();
 await page.waitForTimeout(50);
 assert.equal(messages.find(msg=>msg.type==='adopt_codex').source,'cnode1');
 assert.deepEqual(errors,[]);
 console.log(`Native browser UI passed: approvals, questions, decline, persistent delivery, explicit retry, guardian confirmation, conflict source. Screenshots: ${artifactDir}`);
 await context.close();
}finally{
 await browser.close();for(const socket of wss.clients)socket.terminate();await new Promise(resolve=>wss.close(resolve));await new Promise(resolve=>server.close(resolve));
}
