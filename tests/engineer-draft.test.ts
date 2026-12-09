import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { execFileSync, spawnSync } from 'node:child_process';
import { getEncoding } from 'js-tiktoken';
import { createEmptyConfig } from '../src/core/config.js';
import type { StreamChatResult } from '../src/core/llm.js';
import { createEngineerTools } from '../src/core/engineer/tools.js';
import { setupEngineer } from '../src/core/engineer/index.js';
import type { ToolExecutionContext } from '../src/core/tools/types.js';
import { cli, digest, python, workspace, write } from './fixtures/engineer-reader.js';

async function fixture(t: Parameters<typeof workspace>[0]) {
  const directory = workspace(t);
  const input = path.join(directory, 'input');
  const container = path.join(directory, 'container');
  const runDir = path.join(directory, 'run');
  const source = 'Minimum 20 mm.\n';
  write(input, 'requirements.txt', source);
  fs.mkdirSync(container);
  const index = await setupEngineer({ root: input, runDir, task: 'Required output: /submission/Memo.txt\nRequired output: /submission/Book.xlsx\nOutput directory: /extras/' });
  const { id: fileId } = index.fileMap.files[0];
  index.governing(fileId, 'Project specification');
  index.read({ fileId });
  const fact = await index.saveFact({ fileId, sha256: digest(source), record: 0, offset: 0, locator: { line: 1, startColumn: 1, endColumn: 15 },
    quote: 'Minimum 20 mm.', quantity: { value: '20', unit: 'mm' } });
  assert.equal(fact.status, 'verified');
  const rule = { factIds: [fact.id], reason: 'Initial', classification: 'must-pass' as const, checkMethod: 'recalculate' };
  await index.saveRule({ ...rule, id: 'depth', requirement: 'Minimum depth 20 mm' });
  await index.saveRule({ ...rule, id: 'agreement', requirement: 'Workbook and memo agree', checkMethod: 'cross-file' });
  await index.saveRule({ ...rule, id: 'score', requirement: 'Maximize depth', classification: 'nice-to-have' });
  const tolerance = { value: '0', unit: 'mm' };
  const memo = { kind: 'file' as const, path: '/submission/Memo.txt', locator: { line: 1 }, unit: 'mm' };
  const book = { kind: 'file' as const, path: '/submission/Book.xlsx', locator: { sheet: 'Results', address: 'A1' },
    unitLocator: { sheet: 'Results', address: 'B1' }, unit: 'mm' };
  const calculation = { kind: 'calculation' as const, operation: 'identity' as const, relation: 'at-least' as const,
    operands: [memo], target: { kind: 'fact' as const, factId: fact.id }, tolerance };
  const checks = [ { ...calculation, id: 'minimum', ruleId: 'depth' }, { ...calculation, id: 'objective', ruleId: 'score' },
    { id: 'agreement', ruleId: 'agreement', kind: 'agreement' as const, operands: [memo, book], tolerance } ];
  const tool = createEngineerTools(index).find(item => item.name === 'engineer_draft');
  async function act(action: Record<string, unknown>, signal?: AbortSignal) {
    assert.ok(tool, 'workflow is exposed by the production model tool pack');
    const result = await tool.execute({ root: container, ...action }, { signal } as ToolExecutionContext);
    assert.equal(result.isError, undefined, result.output);
    return JSON.parse(result.output);
  }
  const command = (...args: string[]) => JSON.parse(cli('draft', runDir, container, ...args));
  function workbook(value: number) {
    const location = path.join(directory, 'fixture.xlsx');
    execFileSync(python, ['-B', 'tests/fixtures/engineer-checks.py', 'workbook', location, String(value / 2), String(value), 'fresh']);
    return fs.readFileSync(location);
  }
  async function deliver(name: string, bytes: string | Buffer, completion = 'complete', candidate?: string) {
    return act({ action: 'write', path: name, data: Buffer.from(bytes).toString('base64'), completion, candidate });
  }
  async function baseline() {
    await deliver('/submission/Book.xlsx', workbook(20));
    await deliver('/submission/Memo.txt', 'Depth: 20 mm\n');
    await deliver('/extras/Readme.txt', 'Schedule reference\n');
    for (const check of checks) assert.equal((await index.check(container, check)).status, 'passed');
    return act({ action: 'checkpoint', objective: { checkId: 'objective', direction: 'maximize' } });
  }
  return { directory, container, runDir, index, rule, checks, act, command, workbook, deliver, baseline };
}

test('valid skeletons are visible to a fresh process and remain incomplete until replaced via the model tool', async t => {
  const { container, runDir, act, command, workbook, deliver, baseline } = await fixture(t);
  const book = workbook(20);
  await deliver('/submission/Book.xlsx', book, 'skeleton');
  await deliver('/submission/Memo.txt', 'Draft pending\n', 'skeleton');
  await deliver('/extras/Readme.txt', 'Schedule pending\n', 'skeleton');
  assert.equal(command('status').incomplete.length, 3);
  const guard = JSON.parse(cli('guard', runDir, container));
  assert.equal(guard.status, 'failed');
  assert.equal(guard.outputs.every((item: any) => item.status === 'passed'), true);
  assert.equal(guard.rules.some((item: any) => item.status === 'unchecked'), true);
  assert.deepEqual(fs.readFileSync(path.join(container, 'submission', 'Book.xlsx')), book);
  const parsed = execFileSync(python, ['-B', '-c', 'import openpyxl,sys; print(openpyxl.load_workbook(sys.argv[1],data_only=True)["Results"]["A1"].value)', path.join(container, 'submission', 'Book.xlsx')], { encoding: 'utf8' });
  assert.equal(parsed.trim(), '20');
  assert.equal((await act({ action: 'checkpoint' })).status, 'incomplete');
  const result = await baseline();
  assert.equal(result.status, 'verified');
  const { active, certification, incomplete } = command('status');
  assert.equal(certification, 'current');
  assert.deepEqual(incomplete, []);
  assert.equal(active.files.find((item: any) => item.path === 'submission/Memo.txt').sha256, digest('Depth: 20 mm\n'));
  assert.equal(active.objective.value, 0.02);
  assert.equal(active.checks.every((check: any) => check.status === 'passed' && /^[a-f0-9]+$/.test(check.revision)), true);
  assert.equal(JSON.parse(cli('guard', runDir, container)).status, 'passed');
});

test('Safe draft enters the model role with a stable prefix and writes early artifacts before its next call', async t => {
  const { container, index, workbook, checks, command } = await fixture(t);
  const book = workbook(20);
  const providers = { id: 'fake', name: 'Fixture model', kind: 'openai', apiKey: 'fixture-key', baseUrl: 'https://fixture.invalid' };
  const binding = { provider: providers, alias: 'fixture', modelRef: { key: 'fake::gpt-fixture', modelId: 'gpt-fixture', providerId: 'fake', providerName: 'Fixture model' } } as const;
  let turn = 0;
  let prefix = '';
  let definitions = '';
  const writes = (completion: string) => [
    ['submission/Book.xlsx', book], ['submission/Memo.txt', Buffer.from(completion === 'complete' ? 'Depth: 20 mm\n' : 'Pending\n')],
    ['extras/Readme.txt', Buffer.from('Schedule\n')],
  ].map(([name, bytes], i) => call('write-' + turn + '-' + i, 'engineer_draft', { action: 'write', path: name, data: bytes.toString('base64'), completion }));
  const call = (id: string, name: string, args: Record<string, unknown>) => ({ id, name, arguments: args, rawArguments: JSON.stringify(args) });
  assert.equal(typeof index.runDraftModel, 'function', 'production role is available');
  await index.runDraftModel(container, 'safe-draft', { config: createEmptyConfig(), binding,
    llmRunner: async request => {
      const invocation = JSON.stringify(request.tools);
      if (turn === 0) {
        prefix = request.messages[0].content;
        definitions = invocation;
        assert.match(prefix, /^Safe draft\./);
        assert.ok(prefix.endsWith(index.promptPrefix));
        assert.ok(request.messages[1].content.includes(index.handIn.task));
      }
      assert.equal(request.messages[0].content, prefix);
      assert.equal(invocation, definitions);
      const result = (toolCalls: StreamChatResult['toolCalls']): StreamChatResult => ({
        text: toolCalls.length ? '' : 'Draft ready', thinking: '', toolCalls, stopReason: toolCalls.length ? 'tool_use' : 'end_turn',
        usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, isEstimated: false },
      });
      switch (turn++) {
        case 0: return result(writes('skeleton'));
        case 1:
          assert.equal(command('status').incomplete.length, 3);
          assert.deepEqual(fs.readFileSync(path.join(container, 'submission/Book.xlsx')), book);
          return result(writes('complete'));
        case 2: return result(checks.map(check => call(check.id, 'engineer_check', { check })));
        case 3: return result([call('checkpoint', 'engineer_draft', { action: 'checkpoint', objective: { checkId: 'objective', direction: 'maximize' } })]);
        default: return result([]);
      }
    },
  });
  assert.equal(turn, 5);
  assert.equal(command('status').certification, 'current');
});

test('replacing a checked definition invalidates the saved certification and requires a new checkpoint', async t => {
  const { container, index, checks, command, baseline } = await fixture(t);
  await baseline();
  assert.equal(command('status').certification, 'current');
  const definition = checks[0];
  assert.equal((await index.check(container, { ...definition, tolerance: { value: '10', unit: 'mm' } } as typeof definition)).status, 'passed');
  assert.equal(command('status').certification, 'stale');
});

test('snapshot, improvement and objective evidence reconstruct exactly with token caps and invalidated pointers', async t => {
  const { act, command, deliver, baseline, index, workbook, rule } = await fixture(t);
  await index.saveRule({ ...rule, id: 'depth', requirement: 'Minimum depth 20 mm', reason: 'Extended independent source documentation. '.repeat(1000) });
  await baseline();
  const good = (await act({ action: 'begin' })).candidate;
  await deliver('/submission/Book.xlsx', workbook(26), 'complete', good);
  await deliver('/submission/Memo.txt', 'Depth: 26 mm\n' + 'Independent documentation for the measured objective. '.repeat(1000), 'complete', good);
  assert.equal((await act({ action: 'finish', candidate: good })).status, 'promoted');
  const status = command('status');
  const tool = createEngineerTools(index).find(item => item.name === 'engineer_evidence')!;
  const encoding = getEncoding('cl100k_base');
  async function read(kind: string, continuation?: string, budget?: number) {
    const { output } = await tool.execute({ kind, budget, continuation }, {} as ToolExecutionContext);
    assert.ok(encoding.encode(output, [], []).length <= (budget ?? 3000));
    return JSON.parse(output);
  }
  for (const kind of ['snapshots', 'improvements', 'objectives']) {
    assert.equal((await read(kind, 'not-a-pointer')).error, 'INVALID_POINTER');
    const records = new Map<number, string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    do {
      const page = await read(kind, cursor, 160);
      assert.equal(page.error, undefined);
      assert.ok(page.items.length);
      for (const item of page.items) records.set(item.record, (records.get(item.record) ?? '') + item.text);
      cursor = page.continuation;
      if (cursor) {
        assert.equal(cursors.has(cursor), false);
        cursors.add(cursor);
      }
    } while (cursor);
    const results = [...records.values()].map(value => JSON.parse(value));
    if (kind === 'objectives') {
      assert.equal(results.length, 2);
      assert.ok(Math.abs(results[0].value - 0.02) < 1e-12 && Math.abs(results[1].value - 0.026) < 1e-12);
    }
    if (kind === 'improvements') assert.deepEqual(results, status.improvements);
    if (kind === 'snapshots') assert.equal(results.at(-1).id, status.active.id);
  }
  const previous = await read('improvements', undefined, 160);
  assert.ok(previous.continuation);
  await act({ action: 'begin' });
  assert.equal((await read('improvements', previous.continuation, 160)).error, 'STALE_POINTER');
});

test('only a checked objective improvement is published and rejected changes retain their evidence', async t => {
  const { container, index, rule, act, command, workbook, deliver, baseline } = await fixture(t);
  await baseline();
  const good = (await act({ action: 'begin' })).candidate;
  const betterBook = workbook(25);
  await deliver('/submission/Book.xlsx', betterBook, 'complete', good);
  await deliver('/submission/Memo.txt', 'Depth: 25 mm\n', 'complete', good);
  assert.equal(fs.readFileSync(path.join(container, 'submission/Memo.txt'), 'utf8'), 'Depth: 20 mm\n');
  assert.equal((await act({ action: 'finish', candidate: good })).status, 'promoted');
  const bad = (await act({ action: 'begin' })).candidate;
  await deliver('/submission/Memo.txt', 'Depth: 30 mm\n', 'complete', bad);
  await deliver('/extras/New.txt', 'Candidate only\n', 'complete', bad);
  assert.equal((await act({ action: 'remove', path: '/submission/Book.xlsx', candidate: bad })).status, 'removed');
  assert.equal((await act({ action: 'finish', candidate: bad })).status, 'rejected');
  const status = command('status');
  assert.equal(status.active.objective.value, 0.025);
  const rejected = status.improvements.find((item: any) => item.id === bad);
  assert.equal(rejected.snapshot.objective.value, 0.03);
  assert.deepEqual(rejected.changedPaths, ['extras/New.txt', 'submission/Book.xlsx', 'submission/Memo.txt']);
  assert.equal(rejected.snapshot.checks.find((item: any) => item.id === 'agreement').status, 'unresolved');
  assert.ok(rejected.reason);
  assert.deepEqual(fs.readFileSync(path.join(container, 'submission/Book.xlsx')), betterBook);
  assert.equal(fs.readFileSync(path.join(container, 'submission/Memo.txt'), 'utf8'), 'Depth: 25 mm\n');
  assert.equal(fs.existsSync(path.join(container, 'extras/New.txt')), false);
  const stale = (await act({ action: 'begin' })).candidate;
  await index.saveRule({ ...rule, id: 'depth', requirement: 'Minimum depth now subject to amended wording' });
  await deliver('/submission/Memo.txt', 'Depth: 30 mm\n', 'complete', stale);
  assert.equal((await act({ action: 'finish', candidate: stale })).status, 'rejected');
  assert.equal(command('status').certification, 'stale');
});

test('fresh-process recovery discards an interrupted improvement and is idempotent', async t => {
  const { container, act, command, deliver, baseline } = await fixture(t);
  const prior = await baseline();
  write(container, 'Private.txt', 'Unrelated');
  const attempt = (await act({ action: 'begin' })).candidate;
  await deliver('/submission/Memo.txt', 'Depth: 40 mm\n', 'complete', attempt);
  await deliver('/extras/Candidate.txt', 'Candidate only\n', 'complete', attempt);
  assert.equal((await act({ action: 'remove', path: '/submission/Book.xlsx', candidate: attempt })).status, 'removed');
  assert.equal(command('recover').status, 'recovered');
  assert.equal(command('recover').status, 'unchanged');
  const status = command('status');
  assert.equal(status.active.id, prior.id);
  assert.equal(status.certification, 'current');
  assert.equal(status.improvements.find((item: any) => item.id === attempt).status, 'interrupted');
  assert.equal(fs.existsSync(path.join(container, 'extras/Candidate.txt')), false);
  assert.equal(fs.readFileSync(path.join(container, 'Private.txt'), 'utf8'), 'Unrelated');
  write(container, 'submission/Memo.txt', 'Depth: 21 mm\n');
  assert.equal(command('status').certification, 'stale');
});

test('abrupt exit mid-publication leaves a detectable mixed set and rollback survives its own interruption', async t => {
  const { container, runDir, act, command, workbook, deliver, baseline } = await fixture(t);
  await baseline();
  const originalBook = fs.readFileSync(path.join(container, 'submission/Book.xlsx'));
  write(container, 'Private.txt', 'Unrelated\n');
  const candidate = (await act({ action: 'begin' })).candidate;
  await deliver('/extras/New.txt', 'New schedule\n', 'complete', candidate);
  await act({ action: 'remove', candidate, path: '/extras/Readme.txt' });
  await deliver('/submission/Book.xlsx', workbook(24), 'complete', candidate);
  await deliver('/submission/Memo.txt', 'Depth: 24 mm\n', 'complete', candidate);
  const compiled = process.env.ENGINEER_TEST_COMPILED === '1';
  const script = `
    import fs from 'node:fs';
    import path from 'node:path';
    import { openEngineer } from '${compiled ? './dist/core/engineer/index.js' : './src/core/engineer/index.ts'}';
    const [run, container, phase, candidate] = process.argv.slice(1);
    const rename = fs.renameSync;
    fs.renameSync = (from, to) => {
      rename(from, to);
      if (to === path.join(container, phase === 'finish' ? 'submission/Book.xlsx' : 'extras/Readme.txt')) process.exit(83);
    };
    await openEngineer(run).draftAction(container, { action: phase, candidate });
  `;
  const interrupt = (phase: string) => spawnSync(process.execPath,
    [...(compiled ? [] : ['--import', 'tsx']), '--input-type=module', '-e', script, runDir, container, phase, candidate], { encoding: 'utf8' });
  const publication = interrupt('finish');
  assert.equal(publication.status, 83, publication.stderr);
  assert.equal(command('status').certification, 'stale');
  assert.equal(JSON.parse(cli('guard', runDir, container)).status, 'failed');
  assert.equal(fs.existsSync(path.join(container, 'extras/Readme.txt')), false);
  assert.equal(fs.existsSync(path.join(container, 'extras/New.txt')), true);
  const recovery = interrupt('recover');
  assert.equal(recovery.status, 83, recovery.stderr);
  assert.equal(command('recover').status, 'recovered');
  assert.equal(command('recover').status, 'unchanged');
  assert.equal(command('status').certification, 'current');
  assert.deepEqual(fs.readFileSync(path.join(container, 'submission/Book.xlsx')), originalBook);
  assert.equal(fs.readFileSync(path.join(container, 'extras/Readme.txt'), 'utf8'), 'Schedule reference\n');
  assert.equal(fs.readFileSync(path.join(container, 'Private.txt'), 'utf8'), 'Unrelated\n');
  assert.equal(fs.existsSync(path.join(container, 'extras/New.txt')), false);
  assert.equal(JSON.parse(cli('guard', runDir, container)).status, 'passed');
});

test('interrupting draft and candidate validation preserves completed outputs and leaves outstanding work', async t => {
  const { container, runDir, index, act, command, workbook, deliver, baseline } = await fixture(t);
  const book = workbook(20);
  await deliver('/submission/Book.xlsx', book);
  await deliver('/submission/Memo.txt', 'Pending\n', 'skeleton');
  const cancelled = AbortSignal.abort(new Error('Draft interrupted'));
  await assert.rejects(index.draftAction(container, { action: 'checkpoint' }, cancelled), /Draft interrupted/);
  assert.deepEqual(command('status').incomplete, ['submission/Memo.txt']);
  assert.deepEqual(fs.readFileSync(path.join(container, 'submission/Book.xlsx')), book);
  assert.equal(JSON.parse(cli('guard', runDir, container)).status, 'failed');
  await baseline();
  const candidate = (await act({ action: 'begin' })).candidate;
  await deliver('/submission/Memo.txt', 'Depth: 22 mm\n', 'complete', candidate);
  await assert.rejects(index.draftAction(container, { action: 'finish', candidate }, cancelled), /Draft interrupted/);
  assert.equal(command('recover').status, 'recovered');
  assert.equal(fs.readFileSync(path.join(container, 'submission/Memo.txt'), 'utf8'), 'Depth: 20 mm\n');
});

test('a crash before a newly added output is renamed leaves no staged bytes in the grading scope after recovery', async t => {
  const { container, runDir, act, command, deliver, workbook, baseline } = await fixture(t);
  await baseline();
  const candidate = (await act({ action: 'begin' })).candidate;
  await deliver('/extras/NewFolder/Nested/New.txt', 'Candidate schedule\n', 'complete', candidate);
  await deliver('/submission/Book.xlsx', workbook(24), 'complete', candidate);
  await deliver('/submission/Memo.txt', 'Depth: 24 mm\n', 'complete', candidate);
  const compiled = process.env.ENGINEER_TEST_COMPILED === '1';
  const source = "import fs from 'node:fs';"
    + "import { openEngineer } from '" + (compiled ? './dist/core/engineer/index.js' : './src/core/engineer/index.ts') + "';"
    + "const [run, root, candidate] = process.argv.slice(1);"
    + "const rename = fs.renameSync;"
    + "fs.renameSync = (from, to) => { if (to.endsWith('New.txt') && to.startsWith(root)) process.exit(83); return rename(from, to); };"
    + "await openEngineer(run).draftAction(root, { action: 'finish', candidate });";
  const stopped = spawnSync(process.execPath, [...(compiled ? [] : ['--import', 'tsx']), '--input-type=module', '-e',
    source, runDir, container, candidate], { encoding: 'utf8' });
  assert.equal(stopped.status, 83, stopped.stderr);
  assert.equal(command('recover').status, 'recovered');
  assert.equal(command('status').certification, 'current');
  assert.deepEqual(fs.readdirSync(path.join(container, 'extras')), ['Readme.txt']);
  assert.equal(JSON.parse(cli('guard', runDir, container)).status, 'passed');
});

test('verified draft includes a live workbook formula and independent cached-value check', { skip: !process.env.ENGINEER_REAL_CALC && 'set ENGINEER_REAL_CALC' }, async t => {
  const { container, index, rule, command, baseline } = await fixture(t);
  await index.saveRule({ ...rule, id: 'formula', checkMethod: 'formula', requirement: 'Depth must retain its live formula and current cache.' });
  const check = { id: 'live-formula', ruleId: 'formula', kind: 'formula' as const, path: 'submission/Book.xlsx', sheet: 'Results', cell: 'A1', tolerance: 0 };
  assert.equal((await index.check(container, check)).status, 'unresolved');
  const baselineResult = await baseline();
  assert.equal(baselineResult.status, 'verified');
  const current = command('status');
  const formula = current.active.checks.find((item: any) => item.id === 'live-formula');
  assert.equal(formula.status, 'passed');
  assert.match(formula.evidence.formula.text, /Inputs.*A1.*\*.*2/);
  assert.equal(formula.evidence.stored.text, '20');
  assert.equal(formula.evidence.recalculated.text, '20');
  assert.equal(formula.evidence.sha256, digest(fs.readFileSync(path.join(container, 'submission/Book.xlsx'))));
});

test('a failed complete candidate write cannot certify the skeleton that was already staged', async t => {
  const { index, container, act, baseline, deliver, workbook } = await fixture(t);
  await baseline();
  const candidate = (await act({ action: 'begin' })).candidate;
  await deliver('/extras/Readme.txt', 'Schedule pending\n', 'skeleton', candidate);
  await deliver('/submission/Book.xlsx', workbook(24), 'complete', candidate);
  await deliver('/submission/Memo.txt', 'Depth: 24 mm\n', 'complete', candidate);
  const originalRename = fs.renameSync;
  const rename = t.mock.method(fs, 'renameSync', (from: fs.PathLike, to: fs.PathLike) => {
    if (String(to).endsWith('Readme.txt')) throw new Error('Write interrupted before rename');
    originalRename(from, to);
  });
  await assert.rejects(index.draftAction(container, { action: 'write', candidate, path: '/extras/Readme.txt',
    data: Buffer.from('Completed schedule\n').toString('base64'), completion: 'complete' }), /Write interrupted/);
  rename.mock.restore();
  assert.equal((await act({ action: 'finish', candidate })).status, 'rejected');
  assert.equal(fs.readFileSync(path.join(container, 'extras/Readme.txt'), 'utf8'), 'Schedule reference\n');
});

test('engineer_draft accepts UTF-8 text deliverables and rejects missing or ambiguous payloads', async t => {
  const directory = workspace(t);
  const input = path.join(directory, 'input');
  const container = path.join(directory, 'container');
  const runDir = path.join(directory, 'run');
  write(input, 'requirements.txt', 'Output a Python script.\n');
  fs.mkdirSync(container);
  const index = await setupEngineer({ root: input, runDir, task: 'Required output: /output/solution.py' });
  const tool = createEngineerTools(index).find(item => item.name === 'engineer_draft')!;
  const py = 'import sys\nprint("hello", sys.argv[1:] or ["default"])\n';
  const written = await tool.execute({
    root: container, action: 'write', path: '/output/solution.py', text: py, completion: 'complete',
  }, {} as ToolExecutionContext);
  assert.equal(written.isError, undefined, written.output);
  assert.equal(JSON.parse(written.output).sha256, digest(py));
  assert.equal(fs.readFileSync(path.join(container, 'output/solution.py'), 'utf8'), py);

  const both = await tool.execute({
    root: container, action: 'write', path: '/output/solution.py', text: py,
    data: Buffer.from(py).toString('base64'), completion: 'complete',
  }, {} as ToolExecutionContext);
  assert.equal(both.isError, true);
  assert.match(both.output, /either text or base64 data/i);

  const neither = await tool.execute({
    root: container, action: 'write', path: '/output/solution.py', completion: 'complete',
  }, {} as ToolExecutionContext);
  assert.equal(neither.isError, true);
  assert.match(neither.output, /text or base64/i);
});
