import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { getEncoding } from 'js-tiktoken';
import { createEmptyConfig } from '../src/core/config.js';
import type { LlmToolCall, StreamChatResult } from '../src/core/llm.js';
import { openEngineer, setupEngineer } from '../src/core/engineer/index.js';
import { createEngineerTools } from '../src/core/engineer/tools.js';
import type { ToolExecutionContext } from '../src/core/tools/types.js';
import { cli, digest, workspace, write } from './fixtures/engineer-reader.js';

const modelId = 'gpt-5.4';
const provider = { id: 'fixture', name: 'Fixture provider', kind: 'openai' as const, apiKey: 'fixture-key',
  baseUrl: 'https://fixture.invalid/v1', selectedModels: [modelId] };
const binding = { alias: 'fixture', provider, modelRef: { key: 'fixture::' + modelId, modelId, providerId: 'fixture', providerName: provider.name } };
const config = createEmptyConfig();
const call = (id: string, name: string, args: Record<string, unknown>): LlmToolCall => ({ id, name, arguments: args, rawArguments: JSON.stringify(args) });
const outputCalls = () => [call('memo', 'engineer_review_output', { path: 'Memo.txt' }), call('schedule', 'engineer_review_output', { path: 'Schedule.txt' })];
const answer = (text: string, toolCalls: LlmToolCall[] = []): StreamChatResult => ({ text, thinking: '', toolCalls,
  stopReason: toolCalls.length ? 'tool_use' : 'end_turn',
  usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, isEstimated: false } });

async function fixture(t: Parameters<typeof workspace>[0], value = 20) {
  const directory = workspace(t);
  const input = path.join(directory, 'input');
  const container = path.join(directory, 'container');
  const runDir = path.join(directory, 'run');
  const source = 'Depth at least 20 mm.\nInspection access is required.\n';
  const task = 'Required output: /Memo.txt\nRequired output: /Schedule.txt';
  write(input, 'RevA.txt', source);
  fs.mkdirSync(container);
  const index = await setupEngineer({ root: input, runDir, task });
  const { id: fileId } = index.fileMap.files[0];
  const read = { fileId };
  const sourceCitation = { fileId, sha256: digest(source), record: 0, offset: 0, quote: 'Depth at least 20 mm.',
    locator: { line: 1, startColumn: 1, endColumn: 22 } };
  index.governing(fileId, 'SOLVER_NOTE_913');
  index.read(read);
  const fact = await index.saveFact({ ...sourceCitation, quantity: { value: '20', unit: 'mm' } });
  assert.equal(fact.status, 'verified');
  await index.saveRule({ id: 'depth', requirement: 'Depth must be at least 20 mm.', factIds: [fact.id], classification: 'must-pass',
    checkMethod: 'recalculate', reason: 'SOLVER_REASONING_237' });
  write(runDir, 'scratch/notes.txt', 'SOLVER_TRANSCRIPT_491');
  const put = (name: string, n: number) => index.draftAction(container, { action: 'write', path: name,
    data: Buffer.from('Depth: ' + n + ' mm\n').toString('base64'), completion: 'complete' });
  await put('Memo.txt', value);
  await put('Schedule.txt', 20);
  const check = { id: 'depth-check', ruleId: 'depth', kind: 'calculation' as const, operation: 'identity' as const, relation: 'at-least' as const,
    operands: [{ kind: 'file' as const, path: 'Schedule.txt', locator: { line: 1 }, unit: 'mm' }], target: { kind: 'fact' as const, factId: fact.id },
    tolerance: { value: '0', unit: 'mm' } };
  assert.equal((await index.check(container, check)).status, 'passed');
  await index.saveRule({ id: 'objective', requirement: 'Maximize depth.', factIds: [fact.id], classification: 'nice-to-have',
    checkMethod: 'recalculate', reason: 'Declared objective' });
  assert.equal((await index.check(container, { ...check, id: 'objective', ruleId: 'objective' })).status, 'passed');
  assert.equal((await index.draftAction(container, { action: 'checkpoint', objective: { direction: 'maximize', checkId: 'objective' } })).status, 'verified');
  return { directory, container, runDir, index, task, read, sourceCitation };
}

function measuredReview(read: { fileId: string }, sourceCitation: Record<string, unknown>, value: number, explanation = 'Memo falls below the minimum.', severity = 'Blocker') {
  const citations = (n: number) => {
    const quote = 'Depth: ' + n + ' mm';
    return { fileId: 'Memo.txt', sha256: digest(quote + '\n'), record: 0, offset: 0,
      locator: { line: 1, startColumn: 1, endColumn: quote.length + 1 }, quote, quantity: { value: String(n), unit: 'mm' } };
  };
  const source = { ...sourceCitation, quantity: { value: '20', unit: 'mm' } };
  const output = citations(value);
  let turn = 0;
  return async ({ messages }: { messages: any[] }) => {
    if (turn++ === 0) return answer('', [call('source', 'engineer_read', read), ...outputCalls()]);
    if (turn === 2) return answer('', [call('comparison', 'engineer_review_compare', { left: output, right: source, relation: 'at-least',
      tolerance: { value: '0', unit: 'mm' } })]);
    const comparison = JSON.parse(messages.at(-1).content);
    assert.equal(comparison.status, 'failed', JSON.stringify(comparison));
    assert.ok(Math.abs(comparison.delta - ((value - 20) / 1000)) < 1e-12);
    return answer(JSON.stringify({ findings: [
      { severity, category: 'units', ruleId: 'depth', explanation, sources: [source], outputs: [output], calculationId: comparison.id },
      { severity, category: 'units', ruleId: 'depth', explanation: 'Another wording', sources: [source], outputs: [output], calculationId: comparison.id },
    ] }));
  };
}

test('fresh provider requests use the declared model, stable instructions and new isolated tool receipts', async t => {
  const { index, container, task, read, runDir } = await fixture(t);
  assert.equal(typeof index.runReview, 'function', 'fresh-eyes production entry point');
  const requests: any[] = [];
  t.mock.method(globalThis, 'fetch', async (_url: string, init: RequestInit) => {
    const payload = JSON.parse(init.body as string);
    requests.push(payload);
    assert.equal(payload.model, modelId);
    assert.equal(payload.reasoning_effort, 'high');
    assert.doesNotMatch(init.body as string, /SOLVER_(NOTE|REASONING|TRANSCRIPT)/);
    assert.equal(payload.tools.some((definition: any) => ['shell', 'read', 'engineer_evidence', 'engineer_draft'].includes(definition.function.name)), false);
    const first = payload.messages.length === 2;
    if (first) {
      assert.match(payload.messages[0].content, /^Fresh-eyes check/);
      assert.equal(payload.messages[1].content, task);
    }
    const tools = [
      ['engineer_read', read],
      ['engineer_review_evidence', { kind: 'rules' }],
      ['engineer_review_evidence', { kind: 'deliverables' }],
      ['engineer_review_output', { path: 'Memo.txt' }],
      ['engineer_review_output', { path: 'Schedule.txt' }],
    ].map(([name, args], toolIndex) => ({ id: 'item' + toolIndex, index: toolIndex, type: 'function', function: { name, arguments: JSON.stringify(args) } }));
    const delta = first ? { tool_calls: tools } : { content: '{"findings":[]}' };
    return new Response('data: ' + JSON.stringify({ choices: [{ delta, finish_reason: first ? 'tool_calls' : 'stop' }] }) + '\n\ndata: [DONE]\n\n',
      { headers: { 'Content-Type': 'text/event-stream' } });
  });
  const options = { config, binding, profile: 'contest' as const, declaredModel: modelId, maxPasses: 3,
    warmMessages: [{ role: 'system', content: 'SOLVER_REASONING_237' }],
    pdfScope: { instructions: 'SOLVER_TRANSCRIPT_491', tools: [] } };
  const outcome = await index.runReview(container, options);
  assert.equal(outcome.stopReason, 'two-blocker-free', JSON.stringify(outcome.attempts.map(item => item.diagnostic)));
  assert.deepEqual(outcome.attempts.map((item: any) => item.consecutiveBlockerFree), [1, 2]);
  assert.notEqual(outcome.attempts[0].id, outcome.attempts[1].id);
  assert.equal(requests.length, 4);
  assert.deepEqual(requests[0].messages, requests[2].messages);
  assert.deepEqual(requests[0].tools, requests[3].tools);
  assert.equal(JSON.parse(cli('review', runDir, container, 'status')).stopReason, 'two-blocker-free');
});

test('malformed, empty, incomplete and failed reviews cannot contribute a clean pass', async t => {
  const { index, container, runDir, read } = await fixture(t);
  assert.equal(typeof index.runReview, 'function');
  for (const [reply, expected] of [
    [async () => answer(''), 'invalid'],
    [async () => answer('{"findings":[]}'), 'incomplete'],
    [async ({ messages }: any) => messages.length === 2 ? answer('', [call('source', 'engineer_read', read)]) : answer('{"findings":[]}'), 'incomplete'],
    [async () => { throw new Error('provider failed'); }, 'failed'],
    [async ({ messages }: any) => messages.length === 2 ? answer('', [call('read', 'engineer_read', read)]) :
      answer(JSON.stringify({ findings: [{ severity: 'Critical', explanation: 'No usable citation' }] })), 'invalid'],
  ] as const) {
    const outcome = await openEngineer(runDir).runReview(container, { config, binding, maxPasses: 1, llmRunner: reply });
    assert.equal(outcome.attempts.at(-1)?.status, expected);
    assert.equal(outcome.consecutiveBlockerFree, 0);
  }
});

test('deadline before a review and while a provider is running persists a stop without taking further calls', async t => {
  const { index, container, runDir } = await fixture(t);
  assert.equal(typeof index.runReview, 'function');
  let now = 100;
  let calls = 0;
  const expired = await index.runReview(container, { config, binding, maxPasses: 4, deadline: 100, now: () => now,
    llmRunner: async () => { calls++; return answer(''); } });
  assert.equal(expired.stopReason, 'deadline');
  assert.equal(calls, 0);
  const expiredDuringCall = await index.runReview(container, { config, binding, maxPasses: 4, deadline: 101, now: () => now,
    llmRunner: async () => { calls++; now = 102; return answer('{"findings":[]}'); } });
  assert.equal(expiredDuringCall.stopReason, 'deadline');
  assert.equal(calls, 1);
  assert.equal(expiredDuringCall.attempts.at(-1)?.status, 'interrupted');
  assert.equal(JSON.parse(cli('review', runDir, container, 'status')).stopReason, 'deadline');
});

test('independent calculation deduplicates blockers, rejects a bad repair and publishes a verified fix', async t => {
  const { index, container, runDir, read, sourceCitation } = await fixture(t, 2);
  const result = await index.runReview(container, { config, binding, maxPasses: 1, llmRunner: measuredReview(read, sourceCitation, 2) });
  assert.equal(result.attempts[0].status, 'completed', JSON.stringify(result.attempts[0]));
  assert.equal(result.findings.length, 1);
  const finding = result.findings[0];
  assert.equal(finding.comparison?.left, 0.002);
  assert.equal(finding.comparison?.right, 0.02);
  assert.equal(JSON.parse(cli('guard', runDir, container)).review.openBlockers[0].id, finding.id);
  const reopened = openEngineer(runDir);
  const rephrased = await reopened.runReview(container, { config, binding, maxPasses: 1,
    llmRunner: measuredReview(read, sourceCitation, 2, 'Depth unit was transcribed incorrectly.', 'Minor') });
  assert.deepEqual(rephrased.findings.map(item => item.id), [finding.id]);
  assert.equal(rephrased.findings[0].severity, 'Blocker');
  assert.equal(rephrased.consecutiveBlockerFree, 0);
  assert.equal(typeof reopened.runFix, 'function');
  const fix = (n: number, regress = false) => async ({ messages }: { messages: any[] }) => messages.length === 2
    ? answer('', [call('fix', 'engineer_fix_write', { path: 'Memo.txt', text: 'Depth: ' + n + ' mm\n' }),
      ...(regress ? [call('schedule', 'engineer_fix_write', { path: 'Schedule.txt', text: 'Depth: 19 mm\n' })] : [])])
    : answer('Fixed');
  const rejected = await reopened.runFix(container, finding.id, { config, binding, repairCap: 2, llmRunner: fix(20, true) });
  assert.equal(rejected.status, 'rejected');
  assert.equal(fs.readFileSync(path.join(container, 'Memo.txt'), 'utf8'), 'Depth: 2 mm\n');
  assert.equal(fs.readFileSync(path.join(container, 'Schedule.txt'), 'utf8'), 'Depth: 20 mm\n');
  const accepted = await openEngineer(runDir).runFix(container, finding.id, { config, binding, repairCap: 2, llmRunner: fix(20) });
  assert.equal(accepted.status, 'accepted', accepted.diagnostic);
  assert.equal(fs.readFileSync(path.join(container, 'Schedule.txt'), 'utf8'), 'Depth: 20 mm\n');
  const final = await openEngineer(runDir).runReview(container, { config, binding, maxPasses: 3,
    llmRunner: async ({ messages }) => messages.length === 2 ? answer('', [call('source', 'engineer_read', read), ...outputCalls()]) : answer('{"findings":[]}') });
  assert.deepEqual(final.attempts.map(item => item.consecutiveBlockerFree), [0, 0, 1, 2]);
  const guard = JSON.parse(cli('guard', runDir, container));
  assert.equal(guard.status, 'passed');
  assert.equal(guard.outputs.find((item: any) => item.path === '/Memo.txt').sha256, digest('Depth: 20 mm\n'));
});

test('reworded blockers keep the same cap after reopening and bounded review collections reconstruct', async t => {
  const { index, container, runDir, read, sourceCitation } = await fixture(t, 2);
  const found = await index.runReview(container, { config, binding, maxPasses: 1,
    llmRunner: measuredReview(read, sourceCitation, 2, 'The cited minimum is still unmet. '.repeat(1000)) });
  const finding = found.findings[0];
  assert.ok(finding);
  let fixes = 0;
  const noChange = async () => { fixes++; return answer('Fixed'); };
  assert.equal((await index.runFix(container, finding.id, { config, binding, repairCap: 1, llmRunner: noChange })).status, 'rejected');
  const reopened = openEngineer(runDir);
  await reopened.runReview(container, { config, binding, maxPasses: 1,
    llmRunner: measuredReview(read, sourceCitation, 2) });
  assert.equal((await reopened.runFix(container, finding.id, { config, binding, repairCap: 9, llmRunner: noChange })).status, 'cap-exhausted');
  assert.equal(fixes, 1);
  const status = JSON.parse(cli('review', runDir, container, 'status'));
  assert.equal(status.stopReason, 'repair-cap');
  const tool = createEngineerTools(reopened).find(item => item.name === 'engineer_evidence')!;
  const encoding = getEncoding('cl100k_base');
  for (const [kind, expected] of Object.entries({ findings: status.findings, 'review-attempts': status.attempts, repairs: status.repairs })) {
    const page = async (continuation?: string, budget?: number) => {
      const { output } = await tool.execute({ kind, continuation, budget }, {} as ToolExecutionContext);
      assert.ok(encoding.encode(output, [], []).length <= (budget ?? 3000));
      return JSON.parse(output);
    };
    assert.equal((await page('invalid')).error, 'INVALID_POINTER');
    await page();
    let cursor: string | undefined;
    const pointers = new Set<string>();
    const text = new Map<number, string>();
    do {
      const result = await page(cursor, 155);
      assert.ok(result.items.length);
      for (const item of result.items) text.set(item.record, (text.get(item.record) ?? '') + item.text);
      cursor = result.continuation;
      if (cursor) {
        assert.equal(pointers.has(cursor), false);
        pointers.add(cursor);
      }
    } while (cursor);
    assert.deepEqual([...text.values()].map(record => JSON.parse(record)), expected);
  }
  assert.equal(JSON.parse(cli('guard', runDir, container)).review.openBlockers.length, 1);
});

test('deadline during a repair provider call retains the blocker and recovers the prior deliverables', async t => {
  const { index, container, runDir, read, sourceCitation } = await fixture(t, 2);
  const found = await index.runReview(container, { config, binding, maxPasses: 1, llmRunner: measuredReview(read, sourceCitation, 2) });
  let now = 0;
  let calls = 0;
  let release: (() => void) | undefined;
  const interrupted = await index.runFix(container, found.findings[0].id, { config, binding, deadline: 150,
    now: () => now, llmRunner: async () => {
      calls++;
      if (calls === 1) return answer('', [call('fix', 'engineer_fix_write', { path: 'Memo.txt', text: 'Depth: 20 mm\n' })]);
      now = 151;
      await new Promise<void>(resolve => { release = resolve; });
      return answer('Fixed');
    } });
  release?.();
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(calls, 2);
  assert.equal(fs.readFileSync(path.join(container, 'Memo.txt'), 'utf8'), 'Depth: 2 mm\n');
  const guard = JSON.parse(cli('guard', runDir, container));
  assert.equal(guard.review.stopReason, 'deadline');
  assert.equal(guard.review.openBlockers[0].id, found.findings[0].id);
  assert.equal(guard.status, 'failed');
});

test('Fix adds a newly discovered sourced rule and checks its required clause before publication', async t => {
  const { index, container, runDir, read, sourceCitation } = await fixture(t);
  const quote = 'Inspection access is required.';
  const source = { ...sourceCitation, record: 1, quote, locator: { line: 2, startColumn: 1, endColumn: quote.length + 1 } };
  const output = { fileId: 'Memo.txt', sha256: digest('Depth: 20 mm\n'), record: 0, offset: 0, quote: 'Depth: 20 mm',
    locator: { line: 1, startColumn: 1, endColumn: 13 } };
  let turn = 0;
  const review = await index.runReview(container, { config, binding, maxPasses: 1, llmRunner: async () => turn++ === 0
    ? answer('', [call('source', 'engineer_read', read), ...outputCalls()])
    : answer(JSON.stringify({ findings: [{ severity: 'Blocker', category: 'omission',
      omittedRequirement: 'Document inspection access.', explanation: 'The original governs inspection access.', sources: [source], outputs: [output] }] })) });
  assert.equal(review.findings.length, 1, JSON.stringify(review.attempts[0]));
  assert.equal((await index.evidenceRecords('rules')).length, 2);
  let fixTurn = 0;
  const fixed = await index.runFix(container, review.findings[0].id, { config, binding, llmRunner: async () => {
    switch (fixTurn++) {
      case 0: return answer('', [call('rule', 'engineer_fix_rule', { id: 'access', requirement: 'Document inspection access.',
        source: 0, path: 'Memo.txt', locator: { line: 2 } })]);
      case 1: return answer('', [call('fix', 'engineer_fix_write', { path: 'Memo.txt', text: 'Depth: 20 mm\n' + quote + '\n' })]);
      default: return answer('Fixed');
    }
  } });
  assert.equal(fixed.status, 'accepted', JSON.stringify({ fixed, attempts: JSON.parse(cli('draft', runDir, container, 'status')).improvements }));
  const guard = JSON.parse(cli('guard', runDir, container));
  assert.equal(guard.status, 'passed');
  assert.equal(guard.rules.find((rule: any) => rule.id === 'access').status, 'passed');
  assert.equal(guard.review.openBlockers.length, 0);
});

test('review and repair loop transitions 1, 0, 1, 2 and stops after the repaired set is reviewed twice', async t => {
  const { directory, index, container, runDir, read, sourceCitation } = await fixture(t, 2);
  assert.equal(typeof index.runReviewLoop, 'function');
  const draft = (action: Record<string, unknown>) => {
    const request = write(directory, 'action.json', JSON.stringify(action));
    return JSON.parse(cli('draft', runDir, container, request));
  };
  const candidate = draft({ action: 'begin' }).candidate;
  const writeCandidate = (id: string, value: number) => draft({ action: 'write', candidate: id, path: 'Schedule.txt',
    completion: 'complete', data: Buffer.from('Depth: ' + value + ' mm\n').toString('base64') });
  writeCandidate(candidate, 22);
  assert.equal(draft({ action: 'finish', candidate }).status, 'promoted');
  const regression = draft({ action: 'begin' }).candidate;
  writeCandidate(regression, 19);
  assert.equal(draft({ action: 'finish', candidate: regression }).status, 'rejected');
  let passes = 0;
  let repairs = 0;
  let report: ReturnType<typeof measuredReview> | undefined;
  const clean = (messages: unknown[]) => messages.length === 2 ? answer('', [call('source', 'engineer_read', read), ...outputCalls()]) : answer('{"findings":[]}');
  const result = await index.runReviewLoop(container, { config, binding, maxPasses: 6, llmRunner: async ({ messages }) => {
    if (messages[0].content.startsWith('Fix.')) {
      if (messages.length !== 2) return answer('Fixed');
      repairs++;
      return answer('', [call('fix', 'engineer_fix_write', { path: 'Memo.txt', text: 'Depth: 22 mm\n' })]);
    }
    if (messages.length === 2) {
      passes++;
      if (passes === 2) report = measuredReview(read, sourceCitation, 2);
    }
    return passes === 2 ? report!({ messages }) : clean(messages);
  } });
  assert.equal(result.stopReason, 'two-blocker-free');
  assert.equal(passes, 4);
  assert.equal(repairs, 1);
  const persisted = JSON.parse(cli('review', runDir, container, 'status'));
  assert.deepEqual(persisted.attempts.map((item: any) => item.consecutiveBlockerFree), [1, 0, 1, 2]);
  const guard = JSON.parse(cli('guard', runDir, container));
  assert.equal(guard.status, 'passed');
  assert.deepEqual(guard.outputs.map((item: any) => item.sha256), [digest('Depth: 22 mm\n'), digest('Depth: 22 mm\n')]);
  assert.equal(JSON.parse(cli('draft', runDir, container, 'status')).active.objective.value, 0.022);
});

test('partial addendum and original exception support four distinct evidence-bearing findings', async t => {
  const directory = workspace(t);
  const input = path.join(directory, 'input');
  const container = path.join(directory, 'container');
  const runDir = path.join(directory, 'run');
  const original = 'Revision A\nDepth at least 20 mm.\nException: inspection access is required.\n';
  const addendum = 'Revision B\nReplace the title block revision only.\n';
  const memo = 'Revision A\nDepth: 0.2 cm\n';
  const schedule = 'Depth: 20 mm\n';
  const scheduleWithRevision = schedule + 'Revision B\n';
  write(input, 'RevA.txt', original);
  write(input, 'RevB.txt', addendum);
  fs.mkdirSync(container);
  const index = await setupEngineer({ root: input, runDir, task: 'Required output: /Memo.txt\nRequired output: /Schedule.txt' });
  const file = (name: string) => index.fileMap.files.find(item => item.relativePath === name)!.id;
  const old = file('RevA.txt');
  const revised = file('RevB.txt');
  index.governing(old, 'Unchanged minimum and exception');
  index.governing(revised, 'Partial addendum');
  const cite = (fileId: string, bytes: string, record: number, quote: string, value?: string, unit?: string) => ({
    fileId, sha256: digest(bytes), record, offset: 0, quote,
    locator: { line: record + 1, startColumn: 1, endColumn: quote.length + 1 },
    ...(value && unit ? { quantity: { value, unit } } : {}),
  });
  const depth = cite(old, original, 1, 'Depth at least 20 mm.', '20', 'mm');
  const revision = cite(revised, addendum, 0, 'Revision B');
  const oldRevision = cite(old, original, 0, 'Revision A');
  const exception = cite(old, original, 2, 'Exception: inspection access is required.');
  const deliveredRevision = cite('Memo.txt', memo, 0, 'Revision A');
  const deliveredDepth = cite('Memo.txt', memo, 1, 'Depth: 0.2 cm', '0.2', 'cm');
  const scheduledDepth = cite('Schedule.txt', scheduleWithRevision, 0, 'Depth: 20 mm', '20', 'mm');
  const facts = await Promise.all([depth, revision, oldRevision].map(item => index.saveFact(item)));
  assert.ok(facts.every(item => item.status === 'verified'));
  await index.saveRule({ id: 'depth', requirement: '20 mm minimum', classification: 'must-pass', factIds: [facts[0].id],
    checkMethod: 'recalculate', reason: 'Unchanged clause' });
  await index.saveRule({ id: 'revision', requirement: 'Revision B title block', classification: 'must-pass', factIds: [facts[1].id],
    precedence: { status: 'resolved', rationale: 'Partial addendum changes the title block', factIds: [facts[1].id, facts[2].id] },
    checkMethod: 'lookup', reason: 'Addendum' });
  index.read({ fileId: old });
  index.read({ fileId: revised });
  for (const [name, contents] of [['Memo.txt', memo], ['Schedule.txt', scheduleWithRevision]]) {
    assert.equal((await index.draftAction(container, { action: 'write', path: name, completion: 'complete',
      data: Buffer.from(contents).toString('base64') })).status, 'complete');
  }
  const checkDepth = { id: 'solver-depth', ruleId: 'depth', kind: 'calculation' as const,
    operation: 'identity' as const, relation: 'at-least' as const, tolerance: { value: '0', unit: 'mm' },
    operands: [{ kind: 'file' as const, path: 'Schedule.txt', locator: { line: 1 }, unit: 'mm' }],
    target: { kind: 'fact' as const, factId: facts[0].id } };
  const checkRevision = { id: 'title', ruleId: 'revision', kind: 'quote' as const, path: 'Schedule.txt',
    locator: { line: 2 }, factId: facts[1].id };
  assert.equal((await index.check(container, checkDepth)).status, 'passed');
  assert.equal((await index.check(container, checkRevision)).status, 'passed');
  assert.equal((await index.draftAction(container, { action: 'checkpoint' })).status, 'verified');
  let turn = 0;
  const reviewed = await index.runReview(container, { config, binding, maxPasses: 1, llmRunner: async ({ messages }) => {
    switch (turn++) {
      case 0: return answer('', [
        call('old', 'engineer_read', { fileId: old }), call('revised', 'engineer_read', { fileId: revised }),
        call('memo', 'engineer_review_output', { path: 'Memo.txt' }), call('schedule', 'engineer_review_output', { path: 'Schedule.txt' }),
      ]);
      case 1: return answer('', [
        call('units', 'engineer_review_compare', { left: deliveredDepth, right: depth, relation: 'at-least', tolerance: { value: '0', unit: 'mm' } }),
        call('agreement', 'engineer_review_compare', { left: deliveredDepth, right: scheduledDepth, relation: 'equal', tolerance: { value: '0', unit: 'mm' } }),
      ]);
      default: {
        const [units, agreement] = messages.slice(-2).map(message => JSON.parse(message.content));
        return answer(JSON.stringify({ findings: [
          { category: 'revision', severity: 'Blocker', ruleId: 'revision', sources: [revision, oldRevision], outputs: [deliveredRevision], explanation: 'Title block still has A.' },
          { category: 'omission', severity: 'Blocker', omittedRequirement: 'Retain inspection access.', sources: [exception], outputs: [deliveredDepth], explanation: 'The addendum changed only the title block.' },
          { category: 'units', severity: 'Blocker', ruleId: 'depth', sources: [depth], outputs: [deliveredDepth], calculationId: units.id, explanation: '0.2 cm is 2 mm.' },
          { category: 'agreement', severity: 'Blocker', ruleId: 'depth', sources: [depth], outputs: [deliveredDepth, scheduledDepth], calculationId: agreement.id, explanation: 'The schedule shows 20 mm and the memo shows 2 mm.' },
        ] }));
      }
    }
  } });
  assert.equal(reviewed.attempts[0].status, 'completed', JSON.stringify(reviewed.attempts[0]));
  assert.deepEqual(reviewed.findings.map(item => item.category), ['revision', 'omission', 'units', 'agreement']);
  assert.equal(new Set(reviewed.findings.map(item => item.id)).size, 4);
  for (const finding of reviewed.findings.slice(2)) {
    assert.equal(finding.comparison?.left, 0.002);
    assert.equal(finding.comparison?.right, 0.02);
    assert.ok(Math.abs(finding.comparison!.delta + 0.018) < 1e-12);
  }
  await index.check(container, { ...checkRevision, id: 'memo-title', path: 'Memo.txt', locator: { line: 1 } });
  const revise = (contents: string) => async ({ messages }: { messages: any[] }) => messages.length === 2
    ? answer('', [call('write', 'engineer_fix_write', { path: 'Memo.txt', text: contents })]) : answer('Repaired');
  const correctTitle = 'Revision B\nDepth: 0.2 cm\n';
  const correctedRevision = await index.runFix(container, reviewed.findings[0].id, { config, binding, llmRunner: revise(correctTitle) });
  assert.equal(correctedRevision.status, 'accepted', correctedRevision.diagnostic);
  let fixTurn = 0;
  assert.equal((await index.runFix(container, reviewed.findings[1].id, { config, binding, llmRunner: async () => {
    switch (fixTurn++) {
      case 0: return answer('', [call('rule', 'engineer_fix_rule', { id: 'inspection', requirement: 'Include inspection exception.',
        source: 0, path: 'Memo.txt', locator: { line: 3 } })]);
      case 1: return answer('', [call('write', 'engineer_fix_write', { path: 'Memo.txt', text: correctTitle + exception.quote + '\n' })]);
      default: return answer('Exception included');
    }
  } })).status, 'accepted');
  const goodMemo = (n: number) => 'Revision B\nDepth: ' + n + ' cm\n' + exception.quote + '\n';
  assert.equal((await index.runFix(container, reviewed.findings[2].id, { config, binding, llmRunner: revise(goodMemo(2.2)) })).status, 'accepted');
  assert.equal((await index.runFix(container, reviewed.findings[3].id, { config, binding, llmRunner: revise(goodMemo(2)) })).status, 'accepted');
  const final = await openEngineer(runDir).runReview(container, { config, binding, maxPasses: 2, llmRunner: async ({ messages }) =>
    messages.length === 2 ? answer('', [
      call('old', 'engineer_read', { fileId: old }), call('new', 'engineer_read', { fileId: revised }), ...outputCalls(),
    ]) : answer('{"findings":[]}') });
  assert.equal(final.stopReason, 'two-blocker-free');
  const handIn = JSON.parse(cli('guard', runDir, container));
  assert.equal(handIn.status, 'passed');
  assert.deepEqual(handIn.review.openBlockers, []);
  assert.deepEqual(handIn.outputs.map((item: any) => item.sha256), [digest(goodMemo(2)), digest(scheduleWithRevision)]);
});

test('deadline at independent repair validation prevents publication of a checked candidate', async t => {
  const { index, container, runDir, read, sourceCitation } = await fixture(t, 2);
  const found = await index.runReview(container, { config, binding, maxPasses: 1, llmRunner: measuredReview(read, sourceCitation, 2) });
  let now = 0;
  const operand = index.reviewOperand.bind(index);
  const validation = t.mock.method(index, 'reviewOperand', async (...args: Parameters<typeof operand>) => {
    const value = await operand(...args);
    assert.equal(value.normalized.value, 0.02);
    now = 1001;
    return value;
  });
  const result = await index.runFix(container, found.findings[0].id, { config, binding, deadline: 1000, now: () => now,
    llmRunner: async ({ messages }) => messages.length === 2
      ? answer('', [call('fix', 'engineer_fix_write', { path: 'Memo.txt', text: 'Depth: 20 mm\n' })])
      : answer('Fixed') });
  assert.equal(validation.mock.callCount(), 1);
  assert.equal(result.status, 'interrupted');
  assert.equal(fs.readFileSync(path.join(container, 'Memo.txt'), 'utf8'), 'Depth: 2 mm\n');
  assert.equal(JSON.parse(cli('guard', runDir, container)).review.stopReason, 'deadline');
});

test('Fix verifies a replacement revision against the current rule and exact governing quote', async t => {
  const { index, container, runDir, read, sourceCitation } = await fixture(t);
  const mark = async (text: string, candidate: string) => index.draftAction(container, { action: 'write', path: 'Memo.txt',
    data: Buffer.from(text).toString('base64'), completion: 'complete', candidate });
  const begun = await index.draftAction(container, { action: 'begin' });
  assert.ok('candidate' in begun);
  const initial = 'Depth: 20 mm\nRevision A\n';
  await mark(initial, begun.candidate!);
  await index.draftAction(container, { action: 'write', path: 'Schedule.txt',
    data: Buffer.from('Depth: 21 mm\n').toString('base64'), completion: 'complete', candidate: begun.candidate! });
  assert.equal((await index.draftAction(container, { action: 'finish', candidate: begun.candidate! })).status, 'promoted');
  const quote = 'Inspection access is required.';
  const source = { ...sourceCitation, record: 1, quote, locator: { line: 2, startColumn: 1, endColumn: quote.length + 1 } };
  const output = { fileId: 'Memo.txt', sha256: digest(initial), record: 1, offset: 0, quote: 'Revision A',
    locator: { line: 2, startColumn: 1, endColumn: 11 } };
  const fact = await index.saveFact(source);
  await index.saveRule({ id: 'access', requirement: 'Replace the obsolete note with the governing access text.', classification: 'must-pass',
    factIds: [fact.id], reason: 'Current governing clause', checkMethod: 'lookup' });
  const independent = { id: 'access-check', ruleId: 'access', kind: 'quote' as const, path: 'Memo.txt', locator: { line: 2 }, factId: fact.id };
  assert.equal((await index.check(container, independent)).status, 'failed');
  let turn = 0;
  const review = await index.runReview(container, { config, binding, maxPasses: 1, llmRunner: async () => turn++ ? answer(JSON.stringify({
    findings: [{ severity: 'Blocker', category: 'revision', ruleId: 'access', explanation: 'Obsolete note remains.', sources: [source], outputs: [output] }],
  })) : answer('', [call('source', 'engineer_read', read), ...outputCalls()]) });
  assert.equal(review.findings.length, 1);
  const fixed = await index.runFix(container, review.findings[0].id, { config, binding, llmRunner: async ({ messages }) =>
    messages.length === 2 ? answer('', [call('fix', 'engineer_fix_write', { path: 'Memo.txt', text: 'Depth: 20 mm\n' + quote + '\n' })]) : answer('Corrected') });
  assert.equal(fixed.status, 'accepted', fixed.diagnostic);
  assert.equal(JSON.parse(cli('guard', runDir, container)).status, 'passed');
});

const ple = process.env.ENGINEER_PLE_ROOT;
test('independent reviewer reads a pinned development workbook cache and its cited unit', { skip: !ple && 'set ENGINEER_PLE_ROOT' }, async t => {
  const directory = workspace(t);
  const input = path.join(directory, 'input');
  const output = path.join(directory, 'output');
  const bytes = fs.readFileSync(path.join(ple!, 'tasks/emergency-spillway-check/environment/files/Reports-Studies/DSR_Ph3_Hydrology_Worksheet.xlsx'));
  const hash = '7f8f6fa9a142f3698f43d49d2c1b4ef7a7e187dfcea835c0eac3609c511da169';
  assert.equal(digest(bytes), hash);
  write(input, 'source.xlsx', bytes);
  write(output, 'Memo.txt', 'Ratio: 41.9%\n');
  const index = await setupEngineer({ root: input, runDir: path.join(directory, 'run'), task: 'Output path: /Memo.txt' });
  const [file] = index.fileMap.files;
  const sheet = file.spreadsheet!.sheets[1].name;
  assert.equal(digest(sheet), 'b1c059c3c0d6b3eac402bb93249e71b53d7886588e29e87386869fc3146d5e00');
  const range = (address: string) => "'" + sheet.replaceAll("'", "''") + "'!" + address;
  index.governing(file.id, 'Solver-visible worksheet source');
  let turn = 0;
  const result = await index.runReview(output, { config, binding, maxPasses: 1, llmRunner: async ({ messages }) => {
    if (turn++ === 0) return answer('', [
      call('value', 'engineer_read', { fileId: file.id, range: range('C10') }),
      call('unit', 'engineer_read', { fileId: file.id, range: range('C5') }),
      call('output', 'engineer_review_output', { path: 'Memo.txt' }),
    ]);
    if (turn === 2) {
      const [values, units] = messages.slice(-3, -1).map(message => JSON.parse(message.content).items);
      const value = values.find((item: any) => item.field === 'value');
      const unit = units.find((item: any) => item.field === 'value');
      assert.equal(value.text, '42');
      assert.equal(value.locator.address, 'C10');
      assert.equal(unit.locator.address, 'C5');
      const offset = unit.text.indexOf('%');
      assert.ok(offset >= 0);
      return answer('', [call('independent', 'engineer_review_compare', { left: {
        fileId: file.id, sha256: hash, record: value.record, offset: value.offset, locator: value.locator, quote: '42',
        quantity: { value: '42', unit: '%' }, unitCitation: { record: unit.record, offset, locator: unit.locator, quote: '%' },
      }, right: { fileId: 'Memo.txt', sha256: digest('Ratio: 41.9%\n'), record: 0, offset: 0,
        locator: { line: 1, startColumn: 1, endColumn: 13 }, quote: 'Ratio: 41.9%', quantity: { value: '41.9', unit: '%' } },
      relation: 'equal', tolerance: { value: '0', unit: '%' } })]);
    }
    return answer('{"findings":[]}');
  } });
  const comparison = result.attempts[0].comparisons?.[0];
  assert.equal(comparison?.status, 'failed', JSON.stringify(result.attempts[0].diagnostic));
  assert.equal(comparison?.left, 0.42);
  assert.ok(Math.abs(comparison!.right - 0.419) < 1e-12);
});
