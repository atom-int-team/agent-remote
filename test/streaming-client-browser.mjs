// Actual built PWA + WebSocket: each snapshot must paint before completion.
// npm run build --workspace packages/client && node test/streaming-client-browser.mjs
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join, extname } from 'node:path';
import { WebSocketServer } from 'ws';
const { chromium } = await import(process.env.MA_PLAYWRIGHT_MODULE || 'playwright');
const sessionId = 'stream-test';
let peer, seq = 0;
const send = message => peer.send(JSON.stringify(message));
const emit = (event, ts = Date.now()) => send({ type: 'event', sessionId, seq: ++seq, ts, event });
const server = createServer(async (req, res) => {
  try {
    const path = new URL(req.url, 'http://local').pathname;
    const body = await readFile(join(process.cwd(), 'packages/client/dist', path === '/' ? 'index.html' : path.slice(1)));
    res.setHeader('Content-Type', ({ '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' }[path === '/' ? '.html' : extname(path)] || 'application/octet-stream'));
    res.end(body);
  } catch { res.statusCode = 404; res.end(); }
});
const wss = new WebSocketServer({ server, path: '/ws' });
wss.on('connection', socket => {
  peer = socket;
  socket.on('message', raw => {
    const message = JSON.parse(raw);
    if (message.type === 'auth') {
      send({ type: 'authed', hosts: ['lab'], historyHosts: [], historySources: [], hostAgents: { lab: ['pi'] }, defaultAgents: { lab: 'pi' }, version: 'test' });
      send({ type: 'sessions', sessions: [{ sessionId, host: 'lab', agent: 'pi', title: 'Streaming', cwd: '/work', state: 'running', seq: 0, busy: true, createdAt: 1, lastActivity: 1 }] });
    } else if (message.type === 'attach') send({ type: 'attached', sessionId, since: 0, seq: 0, gap: false, busy: true, hasOlder: false });
    else if (message.type === 'ping') send({ type: 'pong' });
    else if (message.type === 'models') send({ type: 'models', sessionId, models: [], available: false, reasoningLevels: [] });
  });
});
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
const browser = await chromium.launch({ headless: true, ...(process.env.MA_CHROME_PATH ? { executablePath: process.env.MA_CHROME_PATH } : {}) });
try {
  const page = await browser.newPage({ viewport: { width: 430, height: 932 }, locale: 'en-US', timezoneId: 'Europe/Moscow', serviceWorkers: 'block' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.addInitScript(() => localStorage.setItem('agent-remote.token', 'test-token'));
  await page.goto(`http://127.0.0.1:${server.address().port}/#/s/${sessionId}`);
  await page.locator('#input').waitFor();
  await page.waitForTimeout(100);
  page.setDefaultTimeout(5000);
  for (const shape of ['snapshot', 'delta']) {
  emit({ type: 'agent_start' });
  emit({ type: 'message_start', message: { role: 'assistant', content: [] } });
  let previous = '';
  for (const text of ['First', 'First token', 'Other token', 'Other token arrives']) {
    emit(shape === 'snapshot' ? { type: 'message_update', message: { role: 'assistant', content: [{ type: 'text', text }] } } : { type: 'message_update', assistantMessageEvent: text.startsWith(previous) ? { type: 'text_delta', contentIndex: 0, delta: text.slice(previous.length) } : { type: 'text_end', contentIndex: 0, content: text } });
    previous = text;
    await page.waitForFunction(expected => document.querySelector('#transcript .assistant.streaming .prose')?.textContent === expected, text);
    assert.equal(await page.locator('.item-assistant:has(.assistant.streaming) [data-copy="reply"]').count(), 0);
  }
  const answeredAt = '2025-04-02T15:07:00.000Z';
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Other token arrives' }] } }, Date.parse(answeredAt));
  emit({ type: 'agent_end' });
  await page.waitForFunction(() => !document.querySelector('#transcript .assistant.streaming'));
  assert.equal(await page.locator('#transcript .bubble.assistant').last().textContent(), 'Other token arrives');
  assert.equal(await page.locator('.item-assistant').last().getByRole('button', { name: 'Copy reply' }).isVisible(), true);
  const timestamp = page.locator('.item-assistant').last().locator('[data-copy="reply"] + time');
  assert.equal(await timestamp.getAttribute('datetime'), answeredAt);
  assert.match(await timestamp.innerText(), /^6:07\sPM$/);
  }
  // Native messages change IDs when thread/read replaces live notifications.
  // Activity must keep its visual position and expanded state throughout.
  const prefix = 'thread/native-turn/';
  const text = (id, value) => ({type:'message_end',nativeKey:prefix+id,nativeRevision:'1',message:{role:'assistant',content:[{type:'text',text:value}]}});
  emit({type:'agent_start'});
  emit(text('live-before','Checking the directory.'));
  emit({type:'message_update',nativeKey:prefix+'reason',nativeRevision:'1',nativeActivity:true,message:{role:'assistant',content:[{type:'thinking',thinking:'Inspecting the directory'}]}});
  emit({type:'tool_execution_start',nativeKey:prefix+'cmd',nativeRevision:'1',nativeActivity:true,toolCallId:prefix+'cmd',toolName:'commandExecution',args:{command:'pwd'}});
  await page.locator('#transcript .group-label').filter({hasText:'Running command'}).waitFor();
  const activity = page.locator('#transcript .item-group').last();
  await activity.locator('.group-head').click();
  await activity.locator('.thinking').waitFor();
  const activityId = await activity.getAttribute('data-id');
  emit(text('live-after','Directory inspected.'));
  const roles = Object.fromEntries([['user','userMessage'],['saved-before','agentMessage'],['saved-after','agentMessage']].map(([key,role])=>[prefix+key,role]));
  emit({type:'native_turn_snapshot',threadId:'thread',turnId:'native-turn',keys:Object.keys(roles),messageRoles:roles,preserveActivity:true});
  emit({type:'user_message',nativeKey:prefix+'user',nativeRevision:'1',text:'Inspect directory'});
  emit(text('saved-before','Checking the directory.'));
  emit(text('saved-after','Directory inspected.'));
  emit({type:'tool_execution_end',nativeKey:prefix+'cmd',nativeRevision:'2',nativeActivity:true,toolCallId:prefix+'cmd',toolName:'commandExecution',result:{content:[{type:'text',text:'/work'}]}});
  emit({type:'agent_end'});
  await page.waitForFunction(() => !document.querySelector('#transcript .group-running'));
  const order = await page.locator('#transcript').evaluate(el => [...el.children].map(row=>({id:row.dataset.id,text:row.textContent})));
  const index = value => order.findIndex(row=>row.text.includes(value));
  assert.ok(index('Inspect directory') < index('Checking the directory.'));
  assert.ok(index('Checking the directory.') < index('Inspecting the directory'));
  assert.ok(index('Inspecting the directory') < index('Directory inspected.'));
  assert.equal(await activity.getAttribute('data-id'),activityId,'activity disclosure must not move or change identity');
  assert.equal(await activity.locator('.group-head').getAttribute('aria-expanded'),'true','expanded activity survives canonical reconciliation');

  for (const reducedMotion of ['no-preference', 'reduce']) {
    await page.emulateMedia({ reducedMotion });
    emit({ type: 'user_message', text: 'Check the directory again.' });
    emit({ type: 'agent_start' });
    const live = page.locator('.group-running .group-label');
    await page.waitForFunction(() => document.querySelector('.group-running .group-label')?.textContent === 'Thinking');
    emit({ type: 'tool_execution_start', toolCallId: reducedMotion, toolName: 'bash', args: { command: 'pwd' } });
    await page.waitForFunction(() => document.querySelector('.group-running .group-label')?.textContent === 'Running command');
    assert.equal(await live.evaluate(el => getComputedStyle(el).animationName), reducedMotion === 'reduce' ? 'none' : 'activity-sweep');
    await page.waitForTimeout(100);
    emit({ type: 'tool_execution_end', toolCallId: reducedMotion, result: {} });
    const answer = `Checked (${reducedMotion}).`;
    emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: answer }] } });
    emit({ type: 'agent_end' });
    await page.getByText(answer, { exact: true }).waitFor();
    const settled = page.locator('.item-group').last();
    const outgoing = settled.locator('.activity-outgoing');
    assert.equal(await outgoing.textContent(), 'Running command');
    assert.equal(await outgoing.evaluate(el => getComputedStyle(el).opacity), '1', 'brief commands stay readable beside the answer');
    await outgoing.waitFor({ state: 'hidden' });
    assert.equal(await settled.locator('.group-label').textContent(), 'Activity · 1 action');
    assert.equal(await settled.locator('.group-copy').evaluate(el => getComputedStyle(el).opacity), '1');
  }
  let releaseMath;
  const mathDownload = new Promise(resolve => { releaseMath = resolve; });
  await page.route('**/assets/katex-*.js', async route => { await mathDownload; await route.continue(); });
  const matrix = String.raw`\[\begin{matrix}a\\b\\c\\d\\e\\f\end{matrix}\]`;
  emit({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: Array(12).fill(matrix).join('\n\n') }] } });
  await page.locator('#transcript .math-fallback').last().waitFor();
  const gap = () => page.locator('#transcript').evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop);
  assert.ok(await gap() <= 2, 'the latest response follows the bottom while math loads');
  releaseMath();
  await page.locator('#transcript math mtable').last().waitFor({ state: 'attached' });
  assert.ok(await gap() <= 2, 'the latest response stays at the bottom after equations grow');
  assert.deepEqual(errors, []);
  console.log('PASS streaming text, native activity reconciliation, and scroll position after lazy math rendering');
} finally {
  await browser.close();
  for (const socket of wss.clients) socket.terminate();
  wss.close();
  await new Promise(resolve => server.close(resolve));
}
