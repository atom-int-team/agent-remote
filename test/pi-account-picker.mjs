// Cross-provider account choice must select a matching model, without logging in.
import assert from 'node:assert/strict';
import { chromium } from 'playwright';
import { resolve } from 'node:path';
import { createHttpServer } from '../packages/hub/dist/http.js';
import { attachWebSocket } from '../packages/hub/dist/ws-client.js';
const id='11111111-1111-1111-1111-111111111111',token='fixture-picker-token';
const models=[{id:'anthropic/claude-opus-4-5',name:'Claude Opus 4.5',provider:'anthropic'},{id:'openai-codex/gpt-5.6-sol',name:'GPT-5.6 Sol',provider:'openai-codex'}];
const summary={sessionId:id,host:'hub',agent:'pi',cwd:'/tmp',title:'Account picker',state:'running',createdAt:Date.now(),lastActivity:Date.now(),seq:1,model:models[1].id,piAccounts:{anthropic:'a','openai-codex':'b'}};
const state={available:true,ready:true,capabilities:{savedAccounts:true},hosts:[{host:'hub',agent:'pi'}],providers:[{id:'anthropic',name:'Anthropic',methods:[]},{id:'openai-codex',name:'OpenAI Codex',methods:[]}],accounts:[{id:'a',provider:'anthropic',label:'Personal Claude',method:'oauth',status:'connected'},{id:'b',provider:'openai-codex',label:'Personal OpenAI',method:'oauth',status:'connected'}],defaults:{anthropic:'a','openai-codex':'b'},operation:{id:'old',running:false,message:'Sign-in cancelled or timed out.'}};
for(let i=0;i<30;i++)models.push({id:`anthropic/fixture-${i}`,name:`Claude fixture ${i}`,provider:'anthropic'});
let selection;
const registry={subscribe:()=>()=>{},subscribeRoster:()=>()=>{},hostRoster:()=>({hosts:['hub'],historyHosts:[]}),hostStatuses:()=>[],list:()=>[summary],get:()=>({meta:summary,seq:1,replay:async()=>[]}),isBusy:()=>false,ensureAttached:async()=>{},models:async()=>({sessionId:id,models,available:true,current:models[1].id,reasoning:'medium',reasoningLevels:['low','medium','high'],catalog:{source:'registry',stale:false}}),selectPiAccount:async(...args)=>{selection=args}};
const accounts={snapshot:()=>state,subscribe:()=>()=>{},refresh:()=>{},act:()=>{throw Error('Unexpected login')}};
const server=createHttpServer({root:resolve('packages/client/dist'),log:()=>{}});
const wss=attachWebSocket({server,registry,piAccounts:accounts,presence:{attach(){},detach(){},drop(){}},token,version:'test',log:()=>{}});
await new Promise(r=>server.listen(0,'127.0.0.1',r));const browser=await chromium.launch();
try{for(const width of [390,1280]){
 selection=undefined;const ctx=await browser.newContext({viewport:{width,height:844},serviceWorkers:'block'});await ctx.addInitScript(t=>localStorage.setItem('agent-remote.token',t),token);const page=await ctx.newPage();const errors=[];page.on('pageerror',e=>{errors.push(e.message);console.error(e.stack)});await page.goto(`http://127.0.0.1:${server.address().port}/#/s/${id}`);
 if(width<600)await page.locator('.draft-preview').click();
 await page.locator('#model').click();await page.locator('[data-model="openai-codex/gpt-5.6-sol"]').waitFor();assert.equal(await page.getByLabel('Model provider',{exact:true}).inputValue(),'');
 await page.locator('#model-search').fill('fixture');assert.equal(await page.locator('.options [data-model^="anthropic/"]').count(),30);assert.match(await page.locator('.options .sub').first().innerText(),/anthropic/);
 await page.locator('#model-search').fill('unlisted-model');
 await page.locator('.sheet .options').filter({hasText:/agent didn’t report.*unlisted-model/}).waitFor();
 await page.locator('#model-search').fill('');await page.locator('#picker-settings-toggle').click();await page.getByLabel('Model provider',{exact:true}).selectOption('anthropic');assert.equal(await page.locator('.options [data-model^="anthropic/"]').count(),31);
 const scroll=await page.locator('.sheet .options').evaluate(el=>({client:el.clientHeight,scroll:el.scrollHeight}));assert.ok(scroll.scroll>scroll.client);await page.locator('[data-model="anthropic/fixture-29"]').scrollIntoViewIfNeeded();await page.screenshot({path:`/tmp/pi-model-redesign-${width}.png`});assert.equal(await page.locator('#pi-account-chip').evaluate(el=>!!el.closest('.composer-controls')),false);await page.locator('#model-search').focus();await page.keyboard.press('Escape');
 assert.deepEqual(errors,[]);await page.locator('#pi-account-chip').click();assert.equal(await page.locator('.pi-saved-account').count(),2);assert.equal((await page.locator('.pi-accounts-dialog').innerText()).includes('Sign-in cancelled'),false);
 await page.locator('.pi-saved-account').filter({hasText:'Personal Claude'}).getByRole('button',{name:'Use account',exact:true}).click();assert.equal(selection,undefined);await page.getByRole('button',{name:'Claude Opus 4.5',exact:true}).click();await page.waitForTimeout(150);assert.deepEqual(selection,[id,'a','anthropic/claude-opus-4-5']);assert.deepEqual(errors,[]);await ctx.close();console.log(`PASS provider-filtered models and cross-provider saved account selection at ${width}px`);
}}finally{await browser.close();for(const ws of wss.clients)ws.terminate();await new Promise(r=>wss.close(r));await new Promise(r=>server.close(r))}
