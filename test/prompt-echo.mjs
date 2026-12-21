// A failed or expired optimistic send must not duplicate later user bubbles.
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const dir = mkdtempSync(join(tmpdir(), 'prompt-echo-'));
try {
  const outfile = join(dir, 'transcript.mjs');
  await build({ entryPoints: ['packages/client/src/render/transcript.ts'], outfile, bundle: true, format: 'esm', logLevel: 'silent' });
  const { Transcript } = await import(outfile);
  const texts = t => t.items.filter(i => i.kind === 'user').map(i => i.text);
  const echo = (t, text) => t.apply({ type: 'user_message', text });
  for (const reason of ['refused', 'expired']) {
    const t = new Transcript();
    t.echoLocal('failed prompt', 'failed');
    t.rejectLocal('failed');
    t.notice(`Message not sent: ${reason}`, 'error');
    t.echoLocal('next prompt', 'next');
    echo(t, 'next prompt');
    assert.deepEqual(texts(t), ['next prompt']);
    // Retrying the failed text must also create just one bubble.
    t.echoLocal('failed prompt', 'retry');
    echo(t, 'failed prompt');
    assert.deepEqual(texts(t), ['next prompt', 'failed prompt']);
  }
  const t = new Transcript();
  t.echoLocal('same', 'one');
  t.echoLocal('same', 'two');
  t.rejectLocal('two');
  assert.equal(t.items[0].id, 'u0');
  echo(t, 'same');
  assert.deepEqual(texts(t), ['same']);
  t.rejectLocal('one'); // A late failure cannot erase a confirmed bubble.
  assert.deepEqual(texts(t), ['same']);
  t.echoLocal('first', 'first');
  t.echoLocal('second', 'second');
  echo(t, 'second');
  echo(t, 'first');
  assert.deepEqual(texts(t), ['same', 'first', 'second']);
  echo(t, 'same'); // An intentional repeated prompt is not globally deduplicated.
  assert.deepEqual(texts(t), ['same', 'first', 'second', 'same']);
  const concurrent = new Transcript();
  concurrent.echoLocal('same', 'first');
  concurrent.echoLocal('same', 'second');
  concurrent.apply({ type: 'user_message', text: 'same', requestId: 'second' });
  concurrent.rejectLocal('first');
  assert.deepEqual(texts(concurrent), ['same']);
  assert.equal(concurrent.items[0].id, 'u1');
  // Another device's identical text must not consume our pending request.
  concurrent.echoLocal('same', 'third');
  concurrent.apply({ type: 'user_message', text: 'same', requestId: 'other-device' });
  concurrent.rejectLocal('third');
  assert.deepEqual(texts(concurrent), ['same', 'same']);
  t.reset();
  echo(t, 'persisted');
  t.rejectLocal('unknown');
  assert.deepEqual(texts(t), ['persisted']);
  console.log('PASS: failed and expired sends, retries, identical text, late failures, out-of-order echoes, repeated prompts, and history');
} finally { rmSync(dir, { recursive: true, force: true }); }
