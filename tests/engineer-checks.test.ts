import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import test from 'node:test';
import { createEngineerTools } from '../src/core/engineer/tools.js';
import { openEngineer, setupEngineer } from '../src/core/engineer/index.js';
import type { ToolExecutionContext } from '../src/core/tools/types.js';
import { cli, digest, python, write, workspace } from './fixtures/engineer-reader.js';
import { getEncoding } from 'js-tiktoken';
import { engineerPdf } from './fixtures/engineer-pdf.js';

async function fixture(t: Parameters<typeof workspace>[0], task: string) {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  const text = 'Minimum 20 mm.\n';
  write(root, 'requirements.txt', text);
  const container = path.join(directory, 'container');
  fs.mkdirSync(container);
  const runDir = path.join(directory, 'run');
  const index = await setupEngineer({ root, runDir, task });
  const fileId = index.fileMap.files[0].id;
  index.governing(fileId, 'Minimum requirement');
  index.read({ fileId });
  const fact = await index.saveFact({ fileId, sha256: digest(text), record: 0, offset: 0,
    locator: { line: 1, startColumn: 1, endColumn: 15 }, quote: 'Minimum 20 mm.', quantity: { value: '20', unit: 'mm' } });
  assert.equal(fact.status, 'verified');
  return { directory, container, runDir, index, fact };
}

test('dimension-checked calculation and guard preserve rule revision, quantities and current output digest', async t => {
  const { directory, container, runDir, index, fact } = await fixture(t, 'Output path: /submission/result.txt\nFormat: TXT\nFinal message: required');
  await index.saveRule({ id: 'depth', requirement: 'Minimum depth 20 mm', classification: 'must-pass', checkMethod: 'recalculate', factIds: [fact.id], reason: 'Initial' });
  const deliverable = 'Depth: 2 cm\n';
  write(container, 'submission/result.txt', deliverable);
  const check = { id: 'depth-check', ruleId: 'depth', kind: 'calculation', operation: 'identity', relation: 'at-least',
    operands: [{ kind: 'file', path: '/submission/result.txt', locator: { line: 1 }, unit: 'cm' }], target: { kind: 'fact', factId: fact.id }, tolerance: { value: '0', unit: 'mm' } };
  const tool = createEngineerTools(index).find(tool => tool.name === 'engineer_check');
  assert.ok(tool);
  const result = await tool.execute({ root: container, check }, {} as ToolExecutionContext);
  assert.equal(result.isError, undefined, result.output);
  assert.equal(JSON.parse(result.output).status, 'passed');
  const guard = () => JSON.parse(cli('guard', runDir, container));
  assert.equal(guard().status, 'failed'); // Required final message is absent.
  write(container, 'final_message.md', 'Completed.');
  const passed = guard();
  assert.equal(passed.status, 'passed');
  assert.equal(passed.outputs.find((item: any) => item.path === '/submission/result.txt').sha256, digest(deliverable));
  assert.equal(passed.rules[0].status, 'passed');
  write(container, 'submission/result.txt', 'Depth: 1.99 cm\n');
  assert.equal(guard().rules[0].status, 'failed');
  write(container, 'submission/result.txt', 'Depth: 3 cm\n');
  assert.equal(guard().status, 'passed');
  write(container, 'submission/result.txt', 'Depth: 2 kg\n');
  assert.equal(guard().rules[0].status, 'unresolved');
  for (const invalid of ['Depth: 20', 'Depth: NaN cm', 'Depth: 1e999 cm']) {
    write(container, 'submission/result.txt', invalid);
    assert.equal((await index.check(container, check as any)).status, 'unresolved');
  }
  write(container, 'submission/result.txt', deliverable);
  const reopened = openEngineer(runDir);
  await reopened.saveRule({ id: 'depth', requirement: 'Revised depth rule', classification: 'must-pass', checkMethod: 'recalculate', factIds: [fact.id], reason: 'Amendment' });
  assert.equal(guard().rules[0].status, 'unchecked');
  assert.ok(fs.existsSync(path.join(runDir, 'hand-in-manifest.json')));
  assert.equal(JSON.parse(fs.readFileSync(path.join(runDir, 'hand-in-manifest.json'), 'utf8')).status, 'failed');
});

test('guard validates required multiple paths and rejects case mismatch, empty and malformed deliverables', async t => {
  const { container, runDir } = await fixture(t, 'Required output: /submission/Design.pdf\nRequired output: /submission/notes.txt');
  write(container, 'submission/design.pdf', 'Wrong name');
  write(container, 'submission/notes.txt', '');
  const guard = () => JSON.parse(cli('guard', runDir, container));
  const partial = guard();
  assert.equal(partial.status, 'failed');
  assert.equal(partial.outputs.find((item: any) => item.path === '/submission/Design.pdf').status, 'failed');
  assert.equal(partial.outputs.find((item: any) => item.path === '/submission/notes.txt').status, 'failed');
  fs.renameSync(path.join(container, 'submission/design.pdf'), path.join(container, 'submission/Design.pdf'));
  assert.match(guard().outputs.find((item: any) => item.path === '/submission/Design.pdf').diagnostic, /PDF|format|parse/i);
  write(container, 'submission/Design.pdf', engineerPdf());
  write(container, 'submission/notes.txt', 'Valid notes');
  assert.equal(guard().status, 'passed');
});

test('clock schedule check independently derives timing from output and verified source facts', async t => {
  const { directory, container } = await fixture(t, 'Required output: /unused.txt');
  const source = path.join(directory, 'schedule-input');
  fs.mkdirSync(source);
  const text = 'Two jobs\nEach job lasts 45 minutes.\nStart at or after 09:00.\nFinish by 11:00.\nUse one crew per job. Staffing is unspecified.\n';
  write(source, 'schedule.txt', text);
  const index = await setupEngineer({ root: source, runDir: path.join(directory, 'schedule-run'), task: 'Required output: /plan.txt' });
  const fileId = index.fileMap.files[0].id;
  index.governing(fileId, 'Schedule requirements');
  const read = JSON.parse(index.read({ fileId }));
  const facts = [];
  for (const item of read.items) {
    const fact = await index.saveFact({ fileId, sha256: digest(text), quote: item.text, record: item.record,
      offset: item.offset, locator: item.locator });
    assert.equal(fact.status, 'verified');
    facts.push(fact.id);
  }
  await index.saveRule({ id: 'schedule', requirement: 'Meet documented schedule constraints', classification: 'must-pass',
    factIds: facts, checkMethod: 'schedule', reason: 'Source' });
  const check = { id: 'slots', ruleId: 'schedule', kind: 'schedule', path: '/plan.txt',
    countFact: facts[0], durationFact: facts[1], earliestFact: facts[2], latestFact: facts[3], staffingFact: facts[4] } as const;
  assert.equal((await index.evidenceRecords('rules'))[0].status, 'unchecked');
  write(container, 'plan.txt', 'A | C1 | 09:00 | 09:45\nB | C1 | 09:45 | 10:30\nStaffing assumption: 1 crew\n');
  assert.equal((await index.check(container, check)).status, 'passed');
  write(container, 'plan.txt', 'A | C1 | 09:00 | 09:45\nB | C1 | 09:15 | 10:00\nStaffing assumption: 1 crew\n');
  assert.equal((await index.guard(container)).rules[0].status, 'failed');
  write(container, 'plan.txt', 'A | C1 | 09:00 | 09:45\nB | C2 | 09:00 | 09:45\nStaffing assumption: 2 crews\n');
  assert.equal((await index.guard(container)).rules[0].status, 'passed');
});

test('memo, workbook and schedule agree in SI, with exact two-sided evidence and failure attribution', async t => {
  const { container, runDir, index, fact } = await fixture(t, 'Output directory: /submission/');
  await index.saveRule({ id: 'agreement', requirement: 'Consistent depth', classification: 'must-pass', checkMethod: 'cross-file', factIds: [fact.id], reason: 'Initial' });
  write(container, 'submission/memo.md', 'Depth: 2 cm\nDecoy: 2 cm\n');
  const workbook = path.join(container, 'submission', 'book.xlsx');
  execFileSync(python, ['-B', 'tests/fixtures/engineer-checks.py', 'workbook', workbook, '10', '20', 'fresh']);
  write(container, 'submission/schedule.csv', 'Depth,Unit\n0.02,m\n0.02,m\n');
  const check = { id: 'agreement', ruleId: 'agreement', kind: 'agreement', tolerance: { value: '0.1', unit: 'mm' }, operands: [
    { kind: 'file', path: '/submission/memo.md', locator: { line: 1 }, unit: 'cm' },
    { kind: 'file', path: '/submission/book.xlsx', locator: { sheet: 'Results', address: 'A1' }, unit: 'mm', unitLocator: { sheet: 'Results', address: 'B1' } },
    { kind: 'file', path: '/submission/schedule.csv', locator: { sheet: 'CSV', address: 'A2' }, unit: 'm', unitLocator: { sheet: 'CSV', address: 'B2' } },
  ] } as const;
  assert.equal((await index.check(container, check as any)).status, 'passed');
  const reopen = openEngineer(runDir);
  const evidence = (await reopen.evidenceRecords('checks'))[0].result.evidence as any;
  assert.deepEqual(evidence.operands.map((item: any) => item.normalized.value), [0.02, 0.02, 0.02]);
  assert.deepEqual(evidence.operands.map((item: any) => item.evidence.locator.line ?? item.evidence.locator.address), [1, 'A1', 'A2']);
  write(container, 'submission/schedule.csv', 'Depth,Unit\n0.0201,m\n0.02,m\n');
  assert.equal((await reopen.guard(container)).rules[0].status, 'passed');
  write(container, 'submission/schedule.csv', 'Depth,Unit\n0.020101,m\n0.02,m\n');
  const failed = await reopen.guard(container);
  assert.equal(failed.rules[0].status, 'failed');
  write(container, 'submission/memo.md', 'Depth: 2 cm or 3 cm\nDecoy: 2 cm\n');
  assert.equal((await reopen.guard(container)).rules[0].status, 'unresolved');
  write(container, 'submission/memo.md', 'Depth: 2 cm\nDecoy: 2 cm\n');
  write(container, 'submission/schedule.csv', 'Depth,Unit\n0.02,m\n');
  assert.equal((await reopen.guard(container)).status, 'passed');
});

test('archive members are opened using their exact path and parser', async t => {
  const { container, runDir } = await fixture(t, 'Output path: /submission.zip\nFormat: ZIP\nRequired archive member: docs/memo.txt\nRequired archive member: docs/data.json');
  const output = path.join(container, 'submission.zip');
  const guard = () => JSON.parse(cli('guard', runDir, container));
  for (const [mode, expectedPath] of [['corrupt', 'docs/data.json'], ['crc', 'docs/memo.txt'], ['missing', 'docs/data.json'], ['escaping', '../escape.txt'], ['ambiguous', 'docs/MEMO.txt'], ['valid', '']]) {
    execFileSync(python, ['-B', 'tests/fixtures/engineer-checks.py', 'archive', output, mode]);
    const result = guard();
    assert.equal(result.status, expectedPath ? 'failed' : 'passed');
    if (expectedPath) assert.equal(result.outputs[0].members.find((member: any) => member.path === expectedPath).status, 'failed');
  }
});

test('formula guard requires a live expression and stored result which agrees with independent Calc', { skip: !process.env.ENGINEER_REAL_CALC && 'set ENGINEER_REAL_CALC for real Calc regression' }, async t => {
  const { container, runDir, index, fact } = await fixture(t, 'Output path: /book.xlsx\nFormat: XLSX');
  await index.saveRule({ id: 'formula', requirement: 'Depth must be calculated', classification: 'must-pass', checkMethod: 'formula', factIds: [fact.id], reason: 'Initial' });
  const output = path.join(container, 'book.xlsx');
  const config = { id: 'formula', ruleId: 'formula', kind: 'formula' as const, path: '/book.xlsx', sheet: 'Results', cell: 'A1', tolerance: 0 };
  for (const [input, stored, mode, expected] of [['10', '20', 'fresh', 'passed'], ['11', '20', 'fresh', 'failed'], ['10', '20', 'literal', 'failed'],
    ['10', '20', 'missing', 'failed'], ['10', '#DIV/0!', 'error', 'failed']]) {
    execFileSync(python, ['-B', 'tests/fixtures/engineer-checks.py', 'workbook', output, input, stored, mode]);
    const before = digest(fs.readFileSync(output));
    const result = await openEngineer(runDir).check(container, config);
    assert.equal(result.status, expected, JSON.stringify(result));
    assert.equal(digest(fs.readFileSync(output)), before);
    if (input === '11') assert.equal((result.evidence as any).recalculated.text, '22');
  }
  execFileSync(python, ['-B', 'tests/fixtures/engineer-checks.py', 'workbook', output, '10', '20', 'fresh']);
  const previous = process.env.ENGINEER_SOFFICE;
  try {
    process.env.ENGINEER_SOFFICE = path.join(runDir, 'unavailable-calc');
    assert.equal((await openEngineer(runDir).check(container, config)).status, 'unresolved');
  } finally {
    if (previous === undefined) delete process.env.ENGINEER_SOFFICE;
    else process.env.ENGINEER_SOFFICE = previous;
  }
});

test('guard leaves previously committed manifest readable if interrupted during publication and retries cleanly', async t => {
  const { container, runDir, index } = await fixture(t, 'Output path: /result.txt\nFormat: TXT');
  const initial = await index.guard(container);
  assert.equal(initial.status, 'failed');
  const file = path.join(runDir, 'hand-in-manifest.json');
  const previous = fs.readFileSync(file, 'utf8');
  write(container, 'result.txt', 'Complete.');
  const rename = fs.renameSync;
  try {
    fs.renameSync = ((from, to) => { if (to === file) throw new Error('Controlled interrupted manifest publication'); return rename(from, to); }) as typeof fs.renameSync;
    await assert.rejects(openEngineer(runDir).guard(container), /Controlled interrupted/);
    assert.equal(fs.readFileSync(file, 'utf8'), previous);
  } finally { fs.renameSync = rename; }
  const reopened = openEngineer(runDir);
  const complete = await reopened.guard(container);
  assert.equal(complete.status, 'passed');
  assert.deepEqual(await reopened.guard(container), complete);
  assert.equal(fs.readdirSync(runDir).filter(name => name.includes('hand-in-manifest.json')).length, 1);
  let calls = 0;
  const guardTool = createEngineerTools(reopened, { vision: { model: 'throwing', request: async () => { calls++; throw new Error('Model unavailable'); } } }).find(tool => tool.name === 'engineer_guard')!;
  const response = await guardTool.execute({ root: container }, {} as ToolExecutionContext);
  assert.equal(JSON.parse(response.output).status, 'passed');
  assert.equal(calls, 0);
});

test('geometry operands keep the production measurement method and cannot resolve missing units', async t => {
  const directory = workspace(t);
  const generated = path.join(directory, 'generated');
  const handles = JSON.parse(execFileSync(python, ['-B', 'tests/fixtures/engineer-dxf.py', generated], { encoding: 'utf8' }));
  const root = path.join(directory, 'input');
  const spec = 'Minimum 700 mm.';
  write(root, 'spec.txt', spec);
  for (const name of ['inch', 'unitless']) write(root, name + '.dxf', fs.readFileSync(path.join(generated, name + '.dxf')));
  const index = await setupEngineer({ root, runDir: path.join(directory, 'run'), task: '' });
  const fileId = index.fileMap.files.find(file => file.relativePath === 'spec.txt')!.id;
  const fact = await index.saveFact({ fileId, sha256: digest(spec), record: 0, offset: 0, locator: { line: 1, startColumn: 1, endColumn: 16 }, quote: spec,
    quantity: { value: '700', unit: 'mm' } });
  await index.saveRule({ id: 'geometry', requirement: 'Minimum 700 mm', classification: 'must-pass', checkMethod: 'geometry', factIds: [fact.id], reason: 'Initial' });
  for (const name of ['inch', 'unitless']) {
    const file = index.fileMap.files.find(file => file.relativePath === name + '.dxf')!;
    const { first, nested, line } = handles[name];
    const result = await index.check(directory, { id: 'geometry', ruleId: 'geometry', kind: 'calculation', operation: 'identity', relation: 'at-least',
      operands: [{ kind: 'geometry', fileId: file.id, entity: `dxf:${first}/${nested}/${line}`, query: 'length' }],
      target: { kind: 'fact', factId: fact.id }, tolerance: { value: '0', unit: 'mm' } });
    assert.equal(result.status, name === 'inch' ? 'passed' : 'unresolved');
    if (name === 'inch') assert.ok(Math.abs((result.evidence as any).operands[0].normalized.value - 0.762) < 1e-9);
    else assert.ok((result.evidence as any).measurement.units.status !== 'resolved');
  }
});

const ple = process.env.ENGINEER_PLE_ROOT;
test('pinned original workbook formula and cache provide the exact unit-cited operand for synthetic deliverables', { skip: !ple && 'set ENGINEER_PLE_ROOT' }, async t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  const source = fs.readFileSync(path.join(ple!, 'tasks/emergency-spillway-check/environment/files/Reports-Studies/DSR_Ph3_Hydrology_Worksheet.xlsx'));
  const hash = '7f8f6fa9a142f3698f43d49d2c1b4ef7a7e187dfcea835c0eac3609c511da169';
  assert.equal(digest(source), hash);
  write(root, 'source.xlsx', source);
  const index = await setupEngineer({ root, runDir: path.join(directory, 'run'), task: 'Output path: /memo.txt' });
  const [file] = index.fileMap.files;
  const sheet = file.spreadsheet!.sheets[1].name;
  assert.equal(digest(sheet), 'b1c059c3c0d6b3eac402bb93249e71b53d7886588e29e87386869fc3146d5e00');
  const read = (address: string) => JSON.parse(index.read({ fileId: file.id, range: `'${sheet.replaceAll("'", "''")}'!${address}` })).items;
  const [formula, value] = read('C10');
  assert.equal(digest(formula.text), '808f4ec40a7cd315875b1bde1881379983e47a40af4718438a6cbbf587c593c4');
  assert.equal(value.text, '42');
  const header = read('C5').find((item: any) => item.field === 'value');
  const offset = header.text.indexOf('%');
  assert.ok(offset >= 0);
  const fact = await index.saveFact({ fileId: file.id, sha256: hash, quote: value.text, record: value.record, offset: value.offset, locator: value.locator,
    quantity: { value: '42', unit: '%' }, unitCitation: { record: header.record, offset, locator: header.locator, quote: '%' } });
  assert.equal(fact.status, 'verified');
  assert.equal(fact.normalized?.value, 0.42);
  await index.saveRule({ id: 'agreement', requirement: 'Consistent ratio', classification: 'must-pass', checkMethod: 'cross-file', factIds: [fact.id], reason: 'Initial' });
  write(directory, 'memo.txt', 'Ratio: 42%\n');
  const check = { id: 'ratio', ruleId: 'agreement', kind: 'agreement' as const, tolerance: { value: '0', unit: '%' }, operands: [
    { kind: 'fact' as const, factId: fact.id }, { kind: 'file' as const, path: '/memo.txt', locator: { line: 1 }, unit: '%' }] };
  assert.equal((await index.check(directory, check)).status, 'passed');
  write(directory, 'memo.txt', 'Ratio: 41.9%\n');
  assert.equal((await index.check(directory, check)).status, 'failed');
});

test('bounded check evidence reconstructs oversized records and invalidates stale pointers', async t => {
  const { container, runDir, index, fact } = await fixture(t, 'Output path: /result.txt');
  await index.saveRule({ id: 'depth', requirement: 'Minimum 20 mm', classification: 'must-pass', checkMethod: 'recalculate', factIds: [fact.id], reason: 'Initial' });
  const content = 'Depth: 20 mm ' + 'long independent commentary. '.repeat(2500);
  write(container, 'result.txt', content);
  const definition = { id: 'check', ruleId: 'depth', kind: 'calculation' as const, operation: 'identity' as const, relation: 'at-least' as const,
    operands: [{ kind: 'file' as const, path: '/result.txt', locator: { line: 1 }, unit: 'mm' }], target: { kind: 'fact' as const, factId: fact.id }, tolerance: { value: '0', unit: 'mm' } };
  assert.equal((await index.check(container, definition)).status, 'passed');
  assert.equal((await index.check(container, { ...definition, id: 'second' })).status, 'passed');
  const expected = (await index.evidenceRecords('checks')).map(record => JSON.stringify(record));
  const encoder = getEncoding('cl100k_base');
  const chunks: string[] = [];
  const pointers = new Set<string>();
  let continuation: string | undefined;
  const tool = () => createEngineerTools(openEngineer(runDir)).find(tool => tool.name === 'engineer_evidence')!;
  do {
    const result = await tool().execute({ kind: 'checks', continuation }, {} as ToolExecutionContext);
    assert.ok(encoder.encode(result.output, [], []).length <= 3000);
    const page = JSON.parse(result.output);
    for (const item of page.items) { assert.equal(chunks[item.record]?.length ?? 0, item.offset); chunks[item.record] = (chunks[item.record] ?? '') + item.text; }
    continuation = page.continuation;
    if (continuation) { assert.ok(!pointers.has(continuation)); pointers.add(continuation); }
  } while (continuation);
  assert.deepEqual(chunks, expected);
  write(container, 'result.txt', 'Depth: 19 mm');
  await index.check(container, definition);
  assert.equal(JSON.parse((await tool().execute({ kind: 'checks', continuation: pointers.values().next().value }, {} as ToolExecutionContext)).output).error, 'STALE_POINTER');
  assert.equal(openEngineer(runDir).promptPrefix, index.promptPrefix);
});
