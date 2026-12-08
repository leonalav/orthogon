import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { get_encoding } from 'tiktoken';
import { openEngineer, setupEngineer, type EngineerIndex } from '../src/core/engineer/index.js';
import { createEngineerTools } from '../src/core/engineer/tools.js';
import type { ToolExecutionContext } from '../src/core/tools/types.js';

interface CellItem {
  fileId: string;
  record: number;
  field: string;
  state?: string;
  valueType?: string;
  locator: { sheet: string; address: string; row: number; column: number; visibility: string; rowHidden?: boolean };
  offset: number;
  text: string;
}

interface ReadPage {
  items: CellItem[];
  continuation?: string;
}

type RangeRead = Parameters<EngineerIndex['read']>[0] & { range: string };

const generator = fileURLToPath(new URL('./fixtures/engineer-workbooks.py', import.meta.url));
const longText = '界🧰é '.repeat(1000);
const context = {} as ToolExecutionContext;

function python(action: string, file: string) {
  return execFileSync(process.env.ENGINEER_FIXTURE_PYTHON ?? (process.platform === 'win32' ? 'python' : 'python3'),
    [generator, action, file], { encoding: 'utf8' });
}

function cli(args: string[], env = process.env) {
  return JSON.parse(execFileSync(process.execPath, ['--import', 'tsx', 'src/index.tsx', '/engineer', ...args],
    { encoding: 'utf8', env }));
}

function read(index: EngineerIndex, request: RangeRead): ReadPage {
  return JSON.parse(index.read(request));
}

function cells(items: CellItem[]) {
  return items.map(item => [item.locator.address, item.field, item.text]);
}

function hash(file: string) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

async function collect(t: TestContext, index: EngineerIndex, request: RangeRead) {
  const tool = createEngineerTools(index).find(entry => entry.name === 'engineer_read')!;
  const encoding = get_encoding('cl100k_base');
  t.after(() => encoding.free());
  const continuations = new Set<string>();
  const items: CellItem[] = [];
  let continuation: string | undefined;
  do {
    const result = await tool.execute({ ...request, continuation }, context);
    assert.equal(result.isError, undefined, result.output);
    assert.ok(encoding.encode_ordinary(result.output).length <= (request.budget ?? 3000));
    const page: ReadPage = JSON.parse(result.output);
    assert.ok(page.items.length, result.output);
    for (const item of page.items) {
      const previous = items.at(-1);
      if (previous?.record === item.record) {
        assert.equal(item.offset, previous.text.length);
        assert.deepEqual(item.locator, previous.locator);
        assert.equal(item.field, previous.field);
        assert.equal(item.state, previous.state);
        assert.equal(item.valueType, previous.valueType);
        previous.text += item.text;
      } else {
        assert.equal(item.offset, 0);
        items.push(item);
      }
    }
    continuation = page.continuation;
    if (continuation) {
      assert.ok(!continuations.has(continuation), 'read cursor must advance');
      continuations.add(continuation);
    }
  } while (continuation);
  assert.ok(continuations.size > 0, 'fixture must require continuation');
  return { items, pointer: [...continuations][0], tool };
}

function fixture(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'engineer-spreadsheets-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'input');
  fs.mkdirSync(root);
  return { directory, root, runDir: path.join(directory, 'run'), task: '' };
}

test('CSV range reads preserve quoted source fields at logical cell addresses', async t => {
  const options = fixture(t);
  fs.writeFileSync(path.join(options.root, 'measurements.csv'),
    '\ufeffid;description;tail\r\n一;"橋;""北""\r\n南";\r\n二;x\r\n');
  const index = await setupEngineer(options);
  const [file] = index.fileMap.files;
  assert.equal(file.status, 'extracted', JSON.stringify(file.diagnostics));
  const spreadsheet = JSON.parse(index.promptPrefix).files[0].spreadsheet;
  assert.equal(spreadsheet?.format, 'csv');
  assert.equal(spreadsheet.encoding, 'utf-8-bom');
  assert.equal(spreadsheet.delimiter, ';');
  assert.deepEqual(spreadsheet.sheets.map((sheet: { rows: number; columns: number }) => [sheet.rows, sheet.columns]), [[3, 3]]);
  const { items } = read(index, { fileId: file.id, range: 'B2' });
  assert.deepEqual(items.map(item => [item.locator.address, item.locator.row, item.locator.column, item.field, item.text]), [
    ['B2', 2, 2, 'value', '橋;"北"\r\n南'],
    ['B2', 2, 2, 'source', '"橋;""北""\r\n南"'],
  ]);
  const blank = read(index, { fileId: file.id, range: 'C2:C3' }).items;
  assert.deepEqual(blank.map(item => [item.locator.address, item.field, item.state, item.valueType, item.text]), [
    ['C2', 'value', 'literal', 'string', ''],
    ['C2', 'source', undefined, undefined, ''],
    ['C3', 'value', 'blank', 'blank', ''],
  ]);
  const { items: hits }: ReadPage = JSON.parse(index.search({ query: '橋;' }));
  assert.deepEqual(hits.map(item => [item.locator, item.text]), [[items[0].locator, '橋;']]);
});

test('workbook map and search identify exact hidden source cells, comments, and ranges', async t => {
  const options = fixture(t);
  const filename = 'structure.xlsx';
  python('fidelity', path.join(options.root, filename));
  let modelCalls = 0;
  const setupOptions = { ...options, model: () => { modelCalls++; throw new Error('setup invoked a model'); } };
  const index = await setupEngineer(setupOptions);
  const [file] = index.fileMap.files;
  assert.equal(modelCalls, 0);
  assert.equal(file.status, 'extracted', JSON.stringify(file.diagnostics));
  assert.equal(file.sheetCount, 3);
  const spreadsheet = JSON.parse(index.promptPrefix).files[0].spreadsheet;
  assert.equal(spreadsheet.format, 'xlsx');
  assert.deepEqual(spreadsheet.sheets.map((sheet: { name: string; visibility: string }) => [sheet.name, sheet.visibility]), [
    ['Visible', 'visible'], ['Hidden Ω', 'hidden'], ['Vault', 'veryHidden'],
  ]);
  const hidden = spreadsheet.sheets[1];
  assert.deepEqual(hidden.hiddenRows, [1]);
  assert.deepEqual(hidden.mergedRanges, ['A2:B2']);
  assert.deepEqual(hidden.comments, ['A1']);
  assert.deepEqual(spreadsheet.names, [
    { name: 'Clearance_Ω', expression: "'Hidden Ω'!$A$1" },
    { name: 'Local_橋', expression: "'Hidden Ω'!$A$2:$B$2", sheet: 'Hidden Ω' },
  ]);
  const search = createEngineerTools(index).find(entry => entry.name === 'engineer_search')!;
  const result = await search.execute({ query: 'Maintain exactly 17 m of clearance.' }, context);
  assert.equal(result.isError, undefined, result.output);
  const { items: [hit] }: ReadPage = JSON.parse(result.output);
  assert.equal(hit.fileId, file.id);
  assert.equal(hit.text, 'Maintain exactly 17 m of clearance.');
  assert.equal(hit.field, 'comment');
  assert.deepEqual(hit.locator, { sheet: 'Hidden Ω', address: 'A1', row: 1, column: 1, visibility: 'hidden', rowHidden: true });
  const target = read(index, { fileId: file.id, range: "'Hidden Ω'!A1" }).items;
  assert.deepEqual(cells(target), [['A1', 'value', '17'], ['A1', 'comment', hit.text]]);
  assert.deepEqual(target[1].locator, hit.locator);
  const repeats: ReadPage = JSON.parse(index.search({ query: '17' }));
  assert.deepEqual(repeats.items.filter(item => item.field === 'value').map(item => [
    item.locator.sheet, item.locator.address, item.locator.visibility, item.text,
  ]), [
    ['Visible', 'A1', 'visible', '17'], ['Hidden Ω', 'A1', 'hidden', '17'], ['Hidden Ω', 'B1', 'hidden', '17'],
  ]);
  const vault = JSON.parse(index.search({ query: 'Exception only here.' })).items[0];
  assert.deepEqual([vault.locator.sheet, vault.locator.address, vault.locator.visibility], ['Vault', 'A1', 'veryHidden']);
  const merged = read(index, { fileId: file.id, range: "'Hidden Ω'!A2:B2" }).items;
  assert.deepEqual(cells(merged), [['A2', 'value', 'Hidden span'], ['B2', 'value', '']]);
  assert.equal(merged[1].state, 'blank');
  assert.deepEqual(cli(['read', options.runDir, file.id, '--range', "'Hidden Ω'!A1"]).items, target);

  const copied = path.join(options.directory, 'equivalent');
  fs.mkdirSync(copied);
  fs.copyFileSync(path.join(options.root, filename), path.join(copied, filename));
  fs.utimesSync(path.join(copied, filename), 1000, 1000);
  const other = await setupEngineer({ root: copied, task: '', runDir: path.join(options.directory, 'other-run') });
  assert.equal(other.promptPrefix, index.promptPrefix);
  assert.equal(fs.readFileSync(path.join(options.runDir, 'file-map.json'), 'utf8'), index.promptPrefix);
});

test('XLSX and XLSM preserve formulas and cache states at one address', async t => {
  const options = fixture(t);
  python('fidelity', path.join(options.root, 'states.xlsx'));
  python('macro', path.join(options.root, 'states.xlsm'));
  const index = await setupEngineer(options);
  for (const file of index.fileMap.files) {
    assert.equal(file.status, 'extracted', JSON.stringify(file.diagnostics));
    const mapped = JSON.parse(index.promptPrefix).files.find((entry: { id: string }) => entry.id === file.id);
    assert.equal(mapped.spreadsheet.format, path.extname(file.relativePath).slice(1));
    const { items } = read(index, { fileId: file.id, range: "'Hidden Ω'!C1:J1" });
    assert.deepEqual(cells(items), [
      ['C1', 'formula', '=42-42'], ['C1', 'value', '0'],
      ['D1', 'formula', '=1=2'], ['D1', 'value', '0'],
      ['E1', 'formula', '=""'], ['E1', 'value', ''],
      ['F1', 'formula', '=1/0'], ['F1', 'value', '#DIV/0!'],
      ['G1', 'formula', '=2+2'], ['G1', 'value', ''],
      ['H1', 'formula', '=Visible!A1*2'], ['H1', 'value', '999'],
      ['I1', 'formula', '="橋"'], ['I1', 'value', '橋'],
      ['J1', 'value', ''],
    ]);
    assert.deepEqual(items.filter(item => item.field === 'value').map(item => [item.state, item.valueType]), [
      ['cached', 'number'], ['cached', 'boolean'], ['cached', 'string'], ['cached-error', 'error'],
      ['missing-cache', undefined], ['cached', 'number'], ['cached', 'string'], ['blank', 'blank'],
    ]);
    for (let i = 0; i < items.length - 1; i += 2) {
      assert.deepEqual(items[i].locator, items[i + 1].locator);
    }
    const literal = read(index, { fileId: file.id, range: "'Hidden Ω'!A3" }).items[0];
    assert.deepEqual([literal.state, literal.valueType, literal.text], ['literal', 'number', '1.2300']);
    assert.deepEqual(cells(read(index, { fileId: file.id, range: "'Hidden Ω'!E3:G3" }).items), [
      ['E3', 'formula', '=A1+1'], ['E3', 'value', '18'],
      ['F3', 'formula', '=B1+1'], ['F3', 'value', '18'],
      ['G3', 'formula', '=SUM(A1:B1)'], ['G3', 'value', '34'],
    ]);
  }
});

test('model range pagination reconstructs ordered CSV and workbook fields within the complete JSON budget', async t => {
  const options = fixture(t);
  const csvPath = path.join(options.root, 'long.csv');
  const row = `header,value\nfirst,"${longText}"\nlast,end\n`;
  fs.writeFileSync(csvPath, row);
  python('fidelity', path.join(options.root, 'long.xlsx'));
  const index = await setupEngineer(options);
  const [csv, workbook] = index.fileMap.files;
  const csvRequest = { fileId: csv.id, range: 'A2:B3' };
  const csvRead = await collect(t, index, csvRequest);
  assert.deepEqual(cells(csvRead.items), [
    ['A2', 'value', 'first'], ['A2', 'source', 'first'],
    ['B2', 'value', longText], ['B2', 'source', '"' + longText + '"'],
    ['A3', 'value', 'last'], ['A3', 'source', 'last'],
    ['B3', 'value', 'end'], ['B3', 'source', 'end'],
  ]);
  const workbookRequest = { fileId: workbook.id, range: "'Hidden Ω'!A3:B4" };
  const workbookRead = await collect(t, index, workbookRequest);
  assert.deepEqual(cells(workbookRead.items), [
    ['A3', 'value', '1.2300'], ['B3', 'value', ''], ['A4', 'value', longText], ['B4', 'value', ''],
  ]);
  const smallerBudget = await collect(t, index, { ...workbookRequest, budget: 512 });
  assert.deepEqual(smallerBudget.items, workbookRead.items);
  for (const [request, error] of [
    [{ ...csvRequest, continuation: 'broken' }, 'INVALID_POINTER'],
    [{ ...csvRequest, range: 'A1:B3', continuation: csvRead.pointer }, 'STALE_POINTER'],
    [{ ...workbookRequest, continuation: csvRead.pointer }, 'STALE_POINTER'],
    [{ ...workbookRequest, range: 'NoSuchSheet!A1' }, 'UNKNOWN_SHEET'],
    [{ ...workbookRequest, range: 'A1' }, 'INVALID_RANGE'],
    [{ ...workbookRequest, range: "'Hidden Ω'!B4:A3" }, 'INVALID_RANGE'],
    [{ ...csvRequest, range: 'A0' }, 'INVALID_RANGE'],
  ] as const) {
    const reply = await csvRead.tool.execute(request, context);
    assert.equal(reply.isError, true, reply.output);
    assert.equal(JSON.parse(reply.output).error, error);
  }
  fs.writeFileSync(csvPath, row.replace('end', 'changed'));
  const changed = await setupEngineer({ ...options, runDir: path.join(options.directory, 'revised') });
  const changedTool = createEngineerTools(changed).find(entry => entry.name === 'engineer_read')!;
  const reply = await changedTool.execute({ ...csvRequest, continuation: csvRead.pointer }, context);
  assert.equal(reply.isError, true, reply.output);
  assert.equal(JSON.parse(reply.output).error, 'STALE_POINTER');
  assert.equal(fs.readFileSync(path.join(options.runDir, 'file-map.json'), 'utf8'), index.promptPrefix);
});

test('missing recalculator reports the worksheet check as unavailable', async t => {
  const options = fixture(t);
  const source = path.join(options.root, 'stale.xlsx');
  const output = path.join(options.directory, 'checked.xlsx');
  python('stale', source);
  const originalHash = hash(source);
  const index = await setupEngineer(options);
  const env = { ...process.env, ENGINEER_SOFFICE: path.join(options.directory, 'missing-soffice') };
  const result = cli(['recalculate', options.runDir, index.fileMap.files[0].id, output], env);
  assert.equal(result.status, 'unavailable');
  assert.match(result.diagnostic, /LibreOffice|soffice|spreadsheet engine/i);
  assert.equal(fs.existsSync(output), false);
  assert.equal(hash(source), originalHash);
  assert.equal(openEngineer(options.runDir).promptPrefix, index.promptPrefix);
});

const realCalc = process.env.ENGINEER_REAL_CALC === '1';
const realCalcOnly = { skip: !realCalc && 'set ENGINEER_REAL_CALC=1 with offline LibreOffice, xlwt and xlrd' };

test('real recalculation updates cross-sheet caches in a separately reopened copy', realCalcOnly, async t => {
  const options = fixture(t);
  const source = path.join(options.root, 'stale.xlsx');
  const output = path.join(options.directory, 'checked.xlsx');
  python('stale', source);
  assert.deepEqual(JSON.parse(python('inspect', source)), { A1: ['Inputs!A1*6', '999'], B1: ['A1+1', '888'] });
  const originalHash = hash(source);
  const index = await setupEngineer(options);
  const result = cli(['recalculate', options.runDir, index.fileMap.files[0].id, output]);
  assert.equal(result.status, 'recalculated', JSON.stringify(result));
  assert.equal(result.output, output);
  assert.deepEqual(JSON.parse(python('inspect', output)), { A1: ['Inputs!A1*6', '42'], B1: ['A1+1', '43'] });
  assert.equal(hash(source), originalHash);
  assert.equal(openEngineer(options.runDir).promptPrefix, index.promptPrefix);
});

test('original BIFF8 literals and formula are recoverable from the synthetic legacy XLS', realCalcOnly, async t => {
  const options = fixture(t);
  const source = path.join(options.root, 'legacy.xls');
  python('legacy', source);
  assert.deepEqual(JSON.parse(python('inspect-legacy', source)), {
    values: [21, 'Bridge clearance'],
    formula_cell: [1, 3],
    // ptgRefV A1, ptgInt 2, ptgMul.
    formula_bytes: '44000000c01e020005',
  });
  const index = await setupEngineer(options);
  const [file] = index.fileMap.files;
  assert.ok(['extracted', 'partial'].includes(file.status), JSON.stringify(file.diagnostics));
  assert.equal(JSON.parse(index.promptPrefix).files[0].spreadsheet.format, 'xls');
  const { items } = read(index, { fileId: file.id, range: 'Legacy!A1:C1' });
  assert.deepEqual(cells(items.filter(item => item.locator.address !== 'C1' || item.field === 'formula')), [
    ['A1', 'value', '21'], ['B1', 'value', 'Bridge clearance'], ['C1', 'formula', '=A1*2'],
  ]);
  assert.match(file.diagnostics.map(item => item.message).join('\n'), /xls|biff|conver|cach/i);
});
