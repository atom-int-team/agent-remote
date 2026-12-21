import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'native-handoff-'));
class Node {
 constructor(tag) { this.tag = tag; this.children = []; this.dataset = {}; }
 append(...nodes) { this.children.push(...nodes); }
 replaceChildren(...nodes) { this.children = nodes; }
 addEventListener(_, action) { this.click = action; }
 setAttribute() {}
 querySelectorAll() { return []; }
 insertBefore(node) { this.children.push(node); }
 get firstChild() { return this.children[0]; }
}
globalThis.document = { createElement: tag => new Node(tag) };
globalThis.window = { confirm: () => true };
const flatten = node => [node, ...node.children.flatMap(flatten)];
try {
 const outfile = join(dir, 'native.mjs');
 await build({entryPoints:['packages/client/src/native.ts'],outfile,bundle:true,format:'esm',logLevel:'silent'});
 const { canMoveNative, renderNativeDetails, renderNativePanel, applyNativeEvent } = await import(outfile);
 const state = {threadId:'t',handoffAvailable:true};
 let replay=state;
 for (const phase of ['preparing','activating']) replay=applyNativeEvent(replay,{type:'native_state',data:{...state,handoff:{phase}}});
 replay=applyNativeEvent(replay,{type:'native_state',data:JSON.parse(JSON.stringify({...state,handoff:undefined}))});
 assert.equal(replay.handoff,undefined,'a completed replay clears the earlier handoff fence');
 assert.equal(canMoveNative(replay),true);

 assert.equal(canMoveNative({threadId:'t'}),false,'experimental feature is hidden by default');
 assert.equal(canMoveNative(state), true);
 for (const blocked of [{...state,requests:[{}]},{...state,queue:[{}]},{...state,turnId:'turn'},{...state,handoff:{}}]) assert.equal(canMoveNative(blocked), false);
 assert.equal(canMoveNative(state,true),false);
 const actions = [];
 const details = new Node('div');
 renderNativeDetails(details,state,{handoff: action => actions.push(action)});
 flatten(details).find(node=>node.textContent==='Move to active mcodex node').click();
 assert.deepEqual(actions,['move']);
 renderNativeDetails(details,state,{busy:true,handoff:()=>{}});
 assert.equal(flatten(details).some(node=>node.tag==='button'),false,'busy change invalidates details render');
 for (const phase of ['preparing','activating']) {
  const panel = new Node('div');
  renderNativePanel(panel,{...state,handoff:{id:'h',source:'a',target:'b',phase,error:'Try again'}},{reply(){},action(){},handoff:action=>actions.push(action)});
  const nodes = flatten(panel);
  nodes.find(node=>node.textContent==='Retry').click();
  assert.equal(actions.at(-1),'retry');
  const cancel = nodes.find(node=>node.textContent==='Keep on original node');
  assert.equal(!!cancel,phase==='preparing');
  if (cancel) { cancel.click(); assert.equal(actions.at(-1),'cancel'); }
 }
 console.log('PASS native handoff controls and eligibility');
} finally { rmSync(dir,{recursive:true,force:true}); }
