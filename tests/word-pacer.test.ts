import assert from 'node:assert/strict';
import test from 'node:test';
import { createWordPacer, splitIntoWordChunks } from '../src/core/wordPacer.js';

test('splitIntoWordChunks preserves every character, space, and newline losslessly', () => {
  const sample = '  Hello **world**!\n\n- `code_item`:\n  next line\tindented  ';
  const chunks = splitIntoWordChunks(sample);
  assert.ok(chunks.length >= 6);
  assert.equal(chunks.join(''), sample);
  assert.deepEqual(splitIntoWordChunks(''), []);
});

test('createWordPacer emits word-by-word progressively and resolves drain cleanly', async () => {
  const snapshots: string[] = [];
  const pacer = createWordPacer({
    intervalMs: 10,
    onUpdate: (txt) => snapshots.push(txt),
  });

  const full = 'One two three four five six';
  pacer.pushTarget(full);
  assert.equal(snapshots.length, 0);

  await pacer.drain();
  assert.equal(snapshots.length, 6);
  assert.equal(snapshots[0], 'One ');
  assert.equal(snapshots[1], 'One two ');
  assert.equal(snapshots[snapshots.length - 1], full);
  pacer.dispose();
});

test('createWordPacer adapts pace for large backlogs and stops immediately on AbortSignal', async () => {
  const manyWords = Array.from({ length: 120 }, (_, i) => `w${i}`).join(' ');
  const updates: string[] = [];
  const pacerFast = createWordPacer({
    intervalMs: 10,
    onUpdate: (txt) => updates.push(txt),
  });
  pacerFast.pushTarget(manyWords);
  await pacerFast.drain();
  assert.ok(updates.length < 120, `Expected adaptive batching (<120 ticks), got ${updates.length}`);
  assert.equal(updates[updates.length - 1], manyWords);
  pacerFast.dispose();

  const ac = new AbortController();
  const abortedUpdates: string[] = [];
  const pacerAborted = createWordPacer({
    intervalMs: 15,
    signal: ac.signal,
    onUpdate: (txt) => abortedUpdates.push(txt),
  });
  pacerAborted.pushTarget('Alpha beta gamma delta epsilon');
  const drainPromise = pacerAborted.drain();
  ac.abort();
  await drainPromise;
  assert.ok(abortedUpdates.length < 5);
  pacerAborted.dispose();
});
