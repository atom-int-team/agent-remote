// Real, pinned libraries and inline scientific data, with no runtime downloads.
// Prepare fixtures separately; see fixtures/html-preview/README.md.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { chromium, firefox, webkit } from 'playwright';
import { createHttpServer } from '../packages/hub/dist/http.js';
import { attachWebSocket } from '../packages/hub/dist/ws-client.js';

const directory = new URL('./fixtures/html-preview/generated/', import.meta.url);
let manifest;
try { manifest = JSON.parse(readFileSync(new URL('manifest.json', directory), 'utf8')); }
catch { throw new Error('Missing HTML compatibility fixtures. Run: npm ci --prefix test/fixtures/html-preview --ignore-scripts && node test/fixtures/html-preview/prepare.mjs'); }
assert.deepEqual(manifest.versions, { 'plotly.js-dist-min':'2.35.2', chemiscope:'1.1.0', jquery:'3.7.1' });
const fixtures = new Map(['plotly','chemiscope'].map((name) => {
  const source = readFileSync(new URL(`${name}.html`, directory));
  assert.equal(createHash('sha256').update(source).digest('hex'), manifest.sha256[`${name}.html`], `${name} fixture hash`);
  return [`/work/${name}.html`, source];
}));
const engine = process.env.MA_HTML_PREVIEW_BROWSER || 'chromium';
assert.ok(['chromium','firefox','webkit'].includes(engine), 'MA_HTML_PREVIEW_BROWSER must be chromium, firefox or webkit');
const shots = process.argv.includes('--shots') ? process.argv[process.argv.indexOf('--shots') + 1] : undefined;
if (shots) mkdirSync(shots, {recursive:true});
const sessionId = '77777777-7777-7777-7777-777777777777';
const token = 'compat-test-token';
const entries = [
  {type:'event',sessionId,seq:1,ts:1,event:{type:'message_end',message:{role:'assistant',content:[{type:'text',text:'Offline results: [Plotly](/work/plotly.html) and [Chemiscope](/work/chemiscope.html).'}]}}},
  {type:'event',sessionId,seq:2,ts:2,event:{type:'agent_end'}},
];
const summary = {sessionId,host:'lab',cwd:'/work',title:'Offline scientific HTML',agent:'pi',state:'running',busy:false,seq:2,createdAt:1,lastActivity:2};
const session = {meta:summary,seq:2,replay:async()=>[],historyBefore:()=>({entries,hasOlder:false})};
const registry = {
  subscribe:()=>()=>{},subscribeRoster:()=>()=>{},hostRoster:()=>({hosts:['lab'],historyHosts:[],historyAgents:{}}),
  hostStatuses:()=>[],list:()=>[summary],get:(id)=>id===sessionId?session:undefined,isBusy:()=>false,
  ensureAttached:async()=>{},models:async(id)=>({sessionId:id,models:[],available:false,reasoningLevels:[]}),
};
const downloads=[];
const server=createHttpServer({root:fileURLToPath(new URL('../packages/client/dist',import.meta.url)),log:()=>{},routes:[(req,res,url)=>{
  if(url.pathname!=='/file') return false;
  const source=fixtures.get(url.searchParams.get('path'));
  const authorized=req.headers.authorization===`Bearer ${token}` && url.searchParams.get('session')===sessionId && url.searchParams.get('preview')==='html';
  downloads.push({path:url.searchParams.get('path'),authorized});
  if(!authorized||!source){res.writeHead(403,{'content-type':'application/json'});res.end(JSON.stringify({error:'invalid fixture request'}));return true;}
  res.writeHead(200,{'content-type':'application/octet-stream','content-disposition':'attachment','x-content-type-options':'nosniff','x-frame-options':'DENY','x-file-kind':'html','x-file-name':encodeURIComponent(url.searchParams.get('path').split('/').pop()),'x-file-host':'lab','x-file-size':String(source.length),'x-file-truncated':'0','cache-control':'no-store'});
  res.end(source);return true;
}]});
const wss=attachWebSocket({server,registry,presence:{attach(){},detach(){},drop(){}},token,version:'compat-test',log:()=>{}});
await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
const base=`http://127.0.0.1:${server.address().port}`;
let browser;
let page;
try {
  browser=await ({chromium,firefox,webkit}[engine]).launch(engine==='chromium'?{args:['--enable-unsafe-swiftshader']}:{});
  const context=await browser.newContext({viewport:{width:1280,height:820},deviceScaleFactor:1,reducedMotion:'reduce'});
  await context.addInitScript(value=>{if(window===window.top)localStorage.setItem('agent-remote.token',value)},token);
  const externalRequests=[];
  const frameRequests=[];
  await context.route('**/*',route=>{
    const request=route.request();
    if(!request.url().startsWith(`${base}/`)){externalRequests.push(request.url());return route.abort();}
    if(!request.serviceWorker() && request.frame().parentFrame()) frameRequests.push(request.url());
    return route.continue();
  });
  page=await context.newPage();
  const errors=[];
  page.on('pageerror',error=>errors.push(error.message));
  await page.goto(`${base}/#/s/${sessionId}`);
  assert.match(await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content'),/frame-src 'none'/,'the outer app keeps frame-src none');
  const open=async(name)=>{
    await page.locator('#transcript .file-link',{hasText:name}).click();
    const iframe=page.locator('#html-preview-frame');
    await iframe.waitFor({timeout:15000});
    assert.equal(await iframe.getAttribute('sandbox'),'allow-scripts','the real viewer uses an opaque scripts-only sandbox');
    assert.equal(await iframe.getAttribute('referrerpolicy'),'no-referrer');
    await page.locator('#file-expand').click();
    const frame=await (await iframe.elementHandle()).contentFrame();
    await frame.waitForFunction(()=>window.fixtureReady===true||window.fixtureErrors?.length>0,null,{timeout:30000});
    assert.deepEqual(await frame.evaluate(()=>window.fixtureErrors),[],`${name} initializes without script failures`);
    assert.equal(await frame.evaluate(()=>window.fixtureReady),true,`${name} really initializes`);
    const policy=await frame.locator('meta[http-equiv="Content-Security-Policy"]').first().getAttribute('content');
    for(const directive of ["default-src 'none'","script-src 'unsafe-inline' 'unsafe-eval'","style-src 'unsafe-inline'","img-src data: blob:","font-src data: blob:","connect-src 'none'","frame-src 'none'","worker-src 'none'","object-src 'none'","base-uri 'none'","form-action 'none'"]) assert.ok(policy.includes(directive),`preview retains ${directive}`);
    assert.equal(await frame.evaluate(()=>{try{return parent.document.title}catch{return 'opaque'}}),'opaque','the library cannot access the app DOM');
    return frame;
  };

  const plot=await open('Plotly');
  assert.equal(await plot.evaluate(()=>Plotly.version),'2.35.2');
  const point=plot.locator('#plot .scatterlayer .trace').first().locator('.point').nth(2);
  const pointBox=await point.boundingBox();
  await page.mouse.move(pointBox.x+pointBox.width/2,pointBox.y+pointBox.height/2);
  await plot.locator('.hoverlayer .hovertext').first().waitFor();
  assert.match(await plot.locator('.hoverlayer').textContent(),/4/,'real point hover exposes its energy');
  const range=await plot.evaluate(()=>document.querySelector('#plot')._fullLayout.xaxis.range.slice());
  await plot.locator('[data-title="Zoom in"]').click();
  await plot.waitForFunction(before=>{
    const current=document.querySelector('#plot')._fullLayout.xaxis.range;
    return current[1]-current[0]<before[1]-before[0];
  },range);
  await plot.locator('.legendtoggle').first().click();
  await plot.waitForFunction(()=>document.querySelector('#plot').data[0].visible==='legendonly');
  await plot.locator('.legendtoggle').first().click();
  await plot.waitForFunction(()=>document.querySelector('#plot').data[0].visible===true);
  const width=await plot.evaluate(()=>document.querySelector('#plot')._fullLayout.width);
  await page.setViewportSize({width:780,height:720});
  await plot.waitForFunction(before=>document.querySelector('#plot')._fullLayout.width<before-100,width);
  await page.setViewportSize({width:390,height:844});
  await plot.waitForFunction(()=>document.querySelector('#plot')._fullLayout.width<=390);
  assert.ok(await plot.locator('#plot .main-svg').first().isVisible(),'the plot survives a phone-size resize');
  if(shots) await page.screenshot({path:join(shots,`plotly-${engine}.png`)});
  await page.locator('#file-close').click();

  await page.setViewportSize({width:1280,height:820});
  const chem=await open('Chemiscope');
  assert.equal(await chem.evaluate(()=>fixtureViewer.dataset().structures.length),3);
  const canvas=chem.locator('#structure canvas').first();
  await canvas.waitFor();
  assert.ok((await canvas.boundingBox()).width>100,'the actual molecular viewer has a canvas');
  assert.deepEqual(await chem.evaluate(()=>fixtureViewer.structure.pinned().map(item=>item.structure)),[0],'water initially selected');
  const beforeStructure=await chem.evaluate(()=>fixtureViewer.structure.exportActivePNG());
  const molecularPixels=await chem.evaluate(async source=>{
    const image=new Image();image.src=source;await image.decode();
    const canvas=document.createElement('canvas');canvas.width=image.width;canvas.height=image.height;
    const context=canvas.getContext('2d');context.drawImage(image,0,0);
    const pixels=context.getImageData(0,0,canvas.width,canvas.height).data;
    let colored=0;
    for(let i=0;i<pixels.length;i+=4) if(pixels[i+3]>128 && Math.min(pixels[i],pixels[i+1],pixels[i+2])<200) colored++;
    return colored;
  },beforeStructure);
  assert.ok(molecularPixels>100,`the molecular canvas renders actual atoms (${molecularPixels} colored pixels)`);
  // Chemiscope uses Plotly scattergl, so its points are WebGL pixels, not SVG nodes.
  const mapPoint=await chem.locator('#map .js-plotly-plot').evaluate(node=>{
    const box=node.getBoundingClientRect();
    const {xaxis,yaxis}=node._fullLayout;
    return {x:box.x+xaxis._offset+xaxis.l2p(1),y:box.y+yaxis._offset+yaxis.l2p(3)};
  });
  const mapBox=await chem.locator('#map .js-plotly-plot').boundingBox();
  const mapLocalBox=await chem.locator('#map .js-plotly-plot').evaluate(node=>{const box=node.getBoundingClientRect();return {x:box.x,y:box.y}});
  await page.mouse.click(mapBox.x+mapPoint.x-mapLocalBox.x,mapBox.y+mapPoint.y-mapLocalBox.y);
  await chem.waitForFunction(()=>fixtureViewer.structure.pinned()[0].structure===1);
  assert.deepEqual(await chem.evaluate(()=>fixtureViewer.saveSettings().pinned),[1],'clicking a real map point selects methane');
  await chem.waitForFunction(before=>fixtureViewer.structure.exportActivePNG()!==before,beforeStructure);
  // Camera settings come from 3Dmol's view-change callback after a real drag.
  const camera=await chem.evaluate(()=>JSON.stringify(fixtureViewer.structure.saveSettings()[0].camera));
  const box=await canvas.boundingBox();
  await page.mouse.move(box.x+box.width*0.45,box.y+box.height*0.45);
  await page.mouse.down();
  await page.mouse.move(box.x+box.width*0.65,box.y+box.height*0.62,{steps:12});
  await page.mouse.up();
  await chem.waitForFunction(before=>JSON.stringify(fixtureViewer.structure.saveSettings()[0].camera)!==before,camera);
  const canvasWidth=await canvas.evaluate(node=>node.width);
  await page.setViewportSize({width:850,height:700});
  await chem.waitForFunction(before=>{
    const canvas=document.querySelector('#structure').shadowRoot?.querySelector('canvas');
    // The canvas can be nested inside the viewer's own shadow root.
    const find=(root)=>{for(const element of root.querySelectorAll('*')){if(element.tagName==='CANVAS')return element;if(element.shadowRoot){const match=find(element.shadowRoot);if(match)return match}}};
    return (canvas||find(document.querySelector('#structure')))?.width<before-50;
  },canvasWidth);
  await chem.waitForFunction(()=>{
    const host=document.querySelector('#map');
    const plot=host.firstElementChild.shadowRoot.querySelector('.js-plotly-plot');
    const box=host.getBoundingClientRect();
    return Math.abs(plot._fullLayout.width-box.width)<=2 && Math.abs(plot._fullLayout.height-box.height)<=2;
  });
  const mapDimensions=await chem.locator('#map .js-plotly-plot').evaluate(node=>({width:node._fullLayout.width,height:node._fullLayout.height}));
  const panelDimensions=await chem.locator('#map').boundingBox();
  assert.ok(Math.abs(mapDimensions.width-panelDimensions.width)<=2 && Math.abs(mapDimensions.height-panelDimensions.height)<=2,'the WebGL property map reflows inside its own panel');
  assert.deepEqual(await chem.evaluate(()=>fixtureViewer.saveSettings().pinned),[1],'resize preserves the selected structure');
  assert.deepEqual(await chem.evaluate(()=>fixtureErrors),[]);
  if(shots) await page.screenshot({path:join(shots,`chemiscope-${engine}.png`)});
  await page.locator('#file-close').click();
  assert.equal(await page.locator('#html-preview-frame').count(),0);
  assert.ok(downloads.length===2 && downloads.every(request=>request.authorized),'fixtures only use the authenticated bounded preview path');
  assert.deepEqual(frameRequests,[],'self-contained visualizations do not request resources from the app origin');
  assert.deepEqual(externalRequests,[],'no library tries to fetch a CDN or other external resource');
  assert.deepEqual(errors,[],'no browser script errors');
  console.log(`html-preview-compat (${engine}): Plotly 2.35.2 hover/zoom/legend/resize and Chemiscope 1.1.0 selection/rotation/resize passed offline`);
} catch(error) {
  if(page) {
    const handle=await page.locator('#html-preview-frame').elementHandle().catch(()=>null);
    const frame=await handle?.contentFrame();
    if(frame) console.error('Fixture diagnostics:',await frame.evaluate(()=>({ready:window.fixtureReady,errors:window.fixtureErrors,warnings:window.fixtureWarnings,selected:window.fixtureViewer?.structure.pinned()})).catch(()=>null));
  }
  if(shots && page) await page.screenshot({path:join(shots,`failure-${engine}.png`)}).catch(()=>{});
  throw error;
} finally {
  await browser?.close();
  for(const socket of wss.clients) socket.terminate();
  wss.close();
  await new Promise(resolve=>server.close(resolve));
}
