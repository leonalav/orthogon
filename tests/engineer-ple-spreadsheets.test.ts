import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setupEngineer } from '../src/core/engineer/index.js';
import { createEngineerTools } from '../src/core/engineer/tools.js';
import type { CellLocator, SourceRecord } from '../src/core/engineer/types.js';
import type { ToolExecutionContext } from '../src/core/tools/types.js';

const pleRoot = process.env.ENGINEER_PLE_ROOT;
const pinnedOnly = { skip: pleRoot === undefined && 'set ENGINEER_PLE_ROOT to the pinned snapshot root' };

type CellItem = SourceRecord & { fileId: string; locator: CellLocator };

function sha256(input: Buffer | string) {
  return createHash('sha256').update(input).digest('hex');
}

// Hashes and locations come from direct inspection of the development sources in the pinned snapshot.
async function setupFixture(t: TestContext, relativePath: string, sourceHash: string) {
  assert.ok(pleRoot, 'ENGINEER_PLE_ROOT must locate the pinned snapshot');
  const bytes = fs.readFileSync(path.join(pleRoot, relativePath));
  assert.equal(sha256(bytes), sourceHash);

  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'engineer-ple-sheet-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const root = path.join(directory, 'input');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, path.basename(relativePath)), bytes);
  const index = await setupEngineer({ root, task: '', runDir: path.join(directory, 'run') });
  assert.equal(index.fileMap.files.length, 1);
  const [file] = index.fileMap.files;
  assert.equal(file.sha256, sourceHash);
  assert.equal(file.status, 'extracted');
  const tools = createEngineerTools(index);

  async function cells(name: 'engineer_read' | 'engineer_search', input: Record<string, unknown>) {
    const tool = tools.find(entry => entry.name === name);
    assert.ok(tool);
    const result = await tool.execute(input, {} as ToolExecutionContext);
    assert.equal(result.isError, undefined, `${name} failed`);
    const page = JSON.parse(result.output) as { items: (SourceRecord & { fileId: string })[]; continuation?: string };
    assert.equal(page.continuation, undefined);
    return page.items.filter(item => item.kind === 'cell') as CellItem[];
  }

  return { file, cells };
}

test('pinned PLE hydrology workbook resolves a cached value and its original formula to one cell', pinnedOnly, async t => {
  const { file, cells } = await setupFixture(t,
    'tasks/emergency-spillway-check/environment/files/Reports-Studies/DSR_Ph3_Hydrology_Worksheet.xlsx',
    '7f8f6fa9a142f3698f43d49d2c1b4ef7a7e187dfcea835c0eac3609c511da169');
  assert.equal(file.sheetCount, 3);
  assert.equal(file.spreadsheet?.format, 'xlsx');
  const sheet = file.spreadsheet?.sheets[1];
  assert.ok(sheet);
  assert.equal(sha256(sheet.name), 'b1c059c3c0d6b3eac402bb93249e71b53d7886588e29e87386869fc3146d5e00');
  const locator = { sheet: sheet.name, visibility: 'visible', address: 'C10', row: 10, column: 3, rowHidden: false };

  const hits = await cells('engineer_search', { query: '42' });
  const hit = hits.find(item => item.field === 'value' && item.locator.sheet === sheet.name && item.locator.address === 'C10');
  assert.ok(hit, 'cached value search must return the original sheet and cell');
  assert.equal(hit.fileId, file.id);
  assert.deepEqual(hit.locator, locator);

  const range = `'${sheet.name.replaceAll("'", "''")}'!C10`;
  const items = await cells('engineer_read', { fileId: file.id, range });
  assert.deepEqual(items.map(item => item.field), ['formula', 'value']);
  for (const item of items) {
    assert.equal(item.fileId, file.id);
    assert.deepEqual(item.locator, locator);
  }
  const [formula, cache] = items;
  assert.equal(sha256(formula.text), '808f4ec40a7cd315875b1bde1881379983e47a40af4718438a6cbbf587c593c4');
  assert.deepEqual([cache.text, cache.state, cache.valueType], ['42', 'cached', 'number']);
});

test('pinned PLE development CSV preserves single-field records and their physical lines', pinnedOnly, async t => {
  const { file, cells } = await setupFixture(t,
    'tasks/frame-extension-method/environment/filesystem/field_eng__constructability_4d__blind/catalogue/shoring_grid_options.csv',
    'b29a47296e52fb82b2b934674167c959bf252be500fded4508574b7845e8e7a9');
  assert.equal(file.lineCount, 6);
  assert.equal(file.spreadsheet?.format, 'csv');
  assert.equal(file.spreadsheet.encoding, 'utf-8');
  assert.deepEqual(file.spreadsheet.sheets.map(sheet => [sheet.rows, sheet.columns]), [[6, 1]]);

  const items = await cells('engineer_read', { fileId: file.id, range: 'A1:A6' });
  assert.equal(items.length, 12);
  const lengths = [10, 3, 3, 3, 3, 3];
  for (const [index, length] of lengths.entries()) {
    const row = index + 1;
    const locator = { sheet: 'CSV', visibility: 'visible', address: `A${row}`, row, column: 1, rowHidden: false,
      sourceLine: row, sourceEndLine: row };
    const [value, source] = items.slice(index * 2, index * 2 + 2);
    assert.deepEqual([value.field, source.field, value.text.length, source.text.length], ['value', 'source', length, length]);
    assert.equal(sha256(value.text), sha256(source.text));
    assert.deepEqual(value.locator, locator);
    assert.deepEqual(source.locator, locator);
  }

  const header = items[0];
  assert.equal(sha256(header.text), '7969c9ab327adb02e975bfb352034639c431e7bb961424bc1f8ed6895254af1c');
  const hits = await cells('engineer_search', { query: header.text });
  assert.deepEqual(hits.map(hit => [hit.fileId, hit.field, hit.locator, sha256(hit.text)]),
    [[file.id, 'value', header.locator, sha256(header.text)]]);
});
