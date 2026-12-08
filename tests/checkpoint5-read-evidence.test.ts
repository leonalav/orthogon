import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { microCompactMessages } from '../src/core/compaction.js';
import type { LlmMessage } from '../src/core/llm.js';
import { loadCoderSessionMessages, saveCoderSessionMessages } from '../src/core/orchestrator/stateStore.js';
import { editTool } from '../src/core/tools/builtin/edit.js';
import { readTool } from '../src/core/tools/builtin/read.js';
import { buildConversationReadEvidence, FileStateCache } from '../src/core/tools/fileState.js';
import type { ToolExecutionContext, ToolExecutionResult } from '../src/core/tools/types.js';

const target = { path: 'sample.txt' };

function workspace(t: TestContext, text: string): ToolExecutionContext {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-read-evidence-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, target.path), text);
  return {
    workspaceCwd: cwd,
    isSshWorkspace: false,
    sessionId: 'test-conversation',
    mode: 'CODE',
    signal: new AbortController().signal,
    fileState: new FileStateCache(),
  };
}

function deliveredRead(
  input: Record<string, unknown>,
  result: ToolExecutionResult,
  name = 'read',
): LlmMessage[] {
  const call = { id: 'read-1', name, arguments: input, rawArguments: JSON.stringify(input) };
  const message = {
    role: 'tool' as const,
    toolCallId: call.id,
    toolName: call.name,
    content: result.output,
    isError: result.isError,
    readEvidence: result.readEvidence,
  };
  return [{ role: 'assistant', content: '', toolCalls: [call] }, message];
}

test('fresh sibling reads sharing a disk snapshot both receive the file', async (t) => {
  const ctx = workspace(t, 'provenance\ntzdata');
  const sibling = { ...ctx, hasReadEvidence: buildConversationReadEvidence([]) };
  const results = await Promise.all([readTool.execute(target, ctx), readTool.execute(target, sibling)]);
  for (const read of results) assert.equal(read.output, '1: provenance\n2: tzdata');
});

test('a snapshot does not skip a read before the result is delivered', async (t) => {
  const ctx = workspace(t, 'hello');
  await readTool.execute(target, ctx);
  const repeated = await readTool.execute(target, ctx);
  assert.equal(repeated.output, '1: hello');
});

test('retained evidence can skip a covered slice, including EOF-clamped ranges', async (t) => {
  const ctx = workspace(t, 'alpha\nbeta\ngamma');
  fs.writeFileSync(path.join(ctx.workspaceCwd, 'other.txt'), 'alpha\nbeta\ngamma');
  const input = { ...target, offset: 2, limit: 20 };
  const first = await readTool.execute(input, ctx);
  assert.equal(first.output, '2: beta\n3: gamma');
  assert.ok(first.readEvidence, 'complete slice should offer evidence for the runner');
  // History retains the model's original name even when execution resolves a read alias.
  ctx.hasReadEvidence = buildConversationReadEvidence(deliveredRead(input, first, 'read_file'));

  const sameRange = await readTool.execute({ path: './sample.txt', offset: 2, limit: 99 }, ctx);
  assert.match(sameRange.output, /File unchanged since last read: sample\.txt \(lines 2-3\)/);
  const subset = await readTool.execute({ ...target, offset: 3, limit: 1 }, ctx);
  assert.match(subset.output, /File unchanged since last read: sample\.txt \(lines 3-3\)/);
  assert.equal((await readTool.execute(target, ctx)).output, '1: alpha\n2: beta\n3: gamma');
  assert.equal((await readTool.execute({ ...input, path: 'other.txt' }, ctx)).output, '2: beta\n3: gamma');
});

test('the default 2000-line window is not evidence for a larger request', async (t) => {
  const ctx = workspace(t, `${'body\n'.repeat(2000)}tail`);
  const first = await readTool.execute(target, ctx);
  assert.match(first.output, /Showing lines 1-2000 of 2001/);
  assert.ok(first.readEvidence, 'the default window was delivered in full');
  ctx.hasReadEvidence = buildConversationReadEvidence(deliveredRead(target, first));

  assert.match((await readTool.execute(target, ctx)).output, /unchanged.*lines 1-2000/i);
  assert.match((await readTool.execute({ ...target, limit: 2001 }, ctx)).output, /2001: tail$/);
});

test('an equal-size change outside the requested slice invalidates evidence even with the same mtime', async (t) => {
  const ctx = workspace(t, 'head\nbody\ntail A');
  const file = path.join(ctx.workspaceCwd, target.path);
  const fixedTime = new Date('2025-01-01T00:00:00Z');
  fs.utimesSync(file, fixedTime, fixedTime);
  const before = fs.statSync(file);
  const input = { ...target, offset: 2, limit: 1 };
  const first = await readTool.execute(input, ctx);
  assert.ok(first.readEvidence, 'the original slice must be available as evidence');
  ctx.hasReadEvidence = buildConversationReadEvidence(deliveredRead(input, first));

  fs.writeFileSync(file, 'head\nbody\ntail B');
  fs.utimesSync(file, fixedTime, fixedTime);
  const after = fs.statSync(file);
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs);
  assert.match((await readTool.execute(input, ctx)).output, /^2: body\n/);
});

test('an edit updates the snapshot but does not deliver the resulting file', async (t) => {
  const ctx = workspace(t, 'original\nsecond line');
  const first = await readTool.execute(target, ctx);
  assert.ok(first.readEvidence);
  ctx.hasReadEvidence = buildConversationReadEvidence(deliveredRead(target, first));

  const edit = await editTool.execute({ ...target, old_string: 'original', new_string: 'updated' }, ctx);
  assert.ok(!edit.isError);
  assert.equal((await readTool.execute(target, ctx)).output, '1: updated\n2: second line');
});

for (const [label, content, notice] of [
  ['a clipped long line', 'x'.repeat(2500), /\[line truncated\]/],
  ['an output cap', Array.from({ length: 40 }, () => 'y'.repeat(1800)).join('\n'), /50 KiB cap/],
] as const) {
  test(`${label} does not produce evidence for the requested range`, async (t) => {
    const ctx = workspace(t, content);
    const first = await readTool.execute(target, ctx);
    assert.match(first.output, notice);
    assert.equal(first.readEvidence, undefined);
    ctx.hasReadEvidence = buildConversationReadEvidence(deliveredRead(target, first));
    assert.match((await readTool.execute(target, ctx)).output, notice);
  });
}

test('an intact read result survives checkpoint hydration and a skipped reread still refreshes edit state', async (t) => {
  const ctx = workspace(t, 'first\nsecond');
  const first = await readTool.execute(target, ctx);
  assert.ok(first.readEvidence, 'complete output should carry evidence for hydration');
  saveCoderSessionMessages(ctx.workspaceCwd, 'phase', deliveredRead(target, first));
  const restored = loadCoderSessionMessages(ctx.workspaceCwd, 'phase');
  assert.ok(restored);

  const resumed = {
    ...ctx,
    fileState: new FileStateCache(),
    hasReadEvidence: buildConversationReadEvidence(restored),
  };
  const skipped = await readTool.execute(target, resumed);
  assert.match(skipped.output, /File unchanged since last read/);
  assert.equal(skipped.readEvidence, undefined, 'a marker cannot keep itself alive after pruning');
  assert.equal(resumed.fileState.checkEditable(path.join(ctx.workspaceCwd, target.path)).ok, true);
});

test('only a retained, intact, successful read result can suppress a reread', async (t) => {
  const ctx = workspace(t, `${(`${'z'.repeat(1400)}\n`).repeat(6)}tail`);
  const first = await readTool.execute(target, ctx);
  assert.match(first.output, /7: tail$/);
  assert.ok(first.readEvidence, 'the intact result originally provided evidence');
  const messages = deliveredRead(target, first);
  const microcompacted = microCompactMessages(messages, { keepRecentToolResults: 0 });
  assert.equal(microcompacted.clearedCount, 1);
  saveCoderSessionMessages(ctx.workspaceCwd, 'phase', messages);
  const restored = loadCoderSessionMessages(ctx.workspaceCwd, 'phase');
  assert.ok(restored);
  assert.match(restored[1].content, /truncated on checkpoint/);
  const histories = [
    ['pruned', []],
    ['microcompacted', microcompacted.messages],
    ['checkpoint-truncated', restored],
    ['legacy', deliveredRead(target, { ...first, readEvidence: undefined })],
    ['orphaned', messages.slice(1)],
    ['failed', deliveredRead(target, { ...first, isError: true })],
    ['modified', deliveredRead(target, { ...first, output: first.output.replace('tail', 'stub') })],
    ['non-read', deliveredRead(target, first, 'edit')],
  ] as const;
  for (const [label, history] of histories) {
    ctx.hasReadEvidence = buildConversationReadEvidence(history);
    assert.match((await readTool.execute(target, ctx)).output, /7: tail$/, label);
  }
});
