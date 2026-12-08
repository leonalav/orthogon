import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { setupEngineer, type EngineerIndex } from '../src/core/engineer/index.js';
import { countEngineerTokens } from '../src/core/engineer/pagination.js';
import { createPdfAdapter } from '../src/core/engineer/pdf.js';
import { createEngineerTools } from '../src/core/engineer/tools.js';
import type { Box, ReadRequest } from '../src/core/engineer/types.js';
import type { ToolExecutionContext } from '../src/core/tools/types.js';
import { engineerPdf } from './fixtures/engineer-pdf.js';

function temp(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'engineer-pdf-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function fixture(t: TestContext) {
  const directory = temp(t);
  const root = path.join(directory, 'input');
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, 'Synthetic.pdf'), engineerPdf());
  return { root, task: '', runDir: path.join(directory, 'run') };
}

function assertBox(actual: Box, expected: Box, tolerance: number) {
  assert.equal(actual?.length, 4);
  actual.forEach((value, i) => assert.ok(Math.abs(value - expected[i]) <= tolerance,
    'Box ' + actual + ' differs from visual region ' + expected + ' by more than ' + tolerance + ' pt'));
}

async function allItems(index: EngineerIndex, request: ReadRequest): Promise<any[]> {
  const read = createEngineerTools(index).find(tool => tool.name === 'engineer_read')!;
  const seen = new Set<string>();
  const items: any[] = [];
  let continuation: string | undefined;
  do {
    const result = await read.execute({ ...request, continuation }, {} as ToolExecutionContext);
    assert.equal(result.isError, undefined, result.output);
    assert.ok(countEngineerTokens(result.output) <= (request.budget ?? 3000));
    const response = JSON.parse(result.output);
    assert.ok(response.items.length);
    items.push(...response.items);
    continuation = response.continuation;
    if (continuation) { assert.ok(!seen.has(continuation)); seen.add(continuation); }
  } while (continuation);
  if (request.budget === 180) assert.ok(seen.size >= 3);
  return items;
}

test('synthetic PDF exposes mixed, image-only, empty, labeled, and rotated pages', async t => {
  const index = await setupEngineer(fixture(t));
  const [file] = index.fileMap.files;
  assert.equal(file.status, 'extracted', JSON.stringify(file.diagnostics));
  assert.equal(file.pageCount, 5);
  assert.deepEqual(file.outline, [{ title: 'Requirements', page: 2, level: 0 }]);
  assert.equal(file.metadata?.Title, 'Synthetic review');
  assert.equal(file.dates?.created, 'D:20261206000000Z');
  assert.deepEqual(file.pages?.map(p => [p.label, p.status, p.content, p.needsVisualInspection]), [
    ['ix', 'extracted', ['text'], false],
    ['A-20', 'extracted', ['text', 'table', 'graphic'], true],
    ['A-21', 'extracted', ['image'], true],
    ['A-22', 'extracted', ['text'], false],
    ['A-23', 'empty', [], false],
  ]);
  const hits = JSON.parse(index.search({ query: 'Shared citation' })).items;
  assert.deepEqual(hits.map((h: any) => [h.fileId, h.locator.page, h.locator.label]), [[file.id, 1, 'ix'], [file.id, 2, 'A-20']]);
  assertBox(hits[0].locator.box, [40, 43, 122, 53], 3);
  assertBox(hits[1].locator.box, [50, 76, 132, 86], 3);
  const requirement = JSON.parse(index.search({ query: 'Keep clearance at 2 m.' })).items[0];
  const stored = (await allItems(index, { fileId: file.id, pages: [2, 2] })).find(item => item.record === requirement.record);
  assert.deepEqual(stored.locator, requirement.locator);
  assert.equal(stored.text.slice(requirement.offset - stored.offset, requirement.offset - stored.offset + requirement.text.length), 'Keep clearance at 2 m.');
  const cell = JSON.parse(index.search({ query: '2 m' })).items.find((item: any) => item.kind === 'cell');
  assert.deepEqual(cell.locator, { page: 2, label: 'A-20', table: 1, row: 2, column: 2, box: [130, 155, 210, 180] });
  assert.equal(cell.text, '2 m');
  const rotated = JSON.parse(index.search({ query: 'Turned label' })).items[0];
  assert.equal(rotated.locator.label, 'A-22');
  assert.equal(file.pages?.[3].width, 240);
  assert.equal(file.pages?.[3].height, 280);
  assertBox(rotated.locator.box, [69, 25, 79, 93], 3);
  assert.deepEqual(JSON.parse(index.search({ query: 'Outside the crop' })).items, []);
  const image = await allItems(index, { fileId: file.id, pages: [3, 3] });
  assert.deepEqual(image.map(item => [item.kind, item.locator]), [['page', { page: 3, label: 'A-21' }]]);
  const full = await allItems(index, { fileId: file.id, pages: [1, 5] });
  const bounded = await allItems(index, { fileId: file.id, pages: [1, 5], budget: 180 });
  assert.deepEqual(bounded, full);
  assert.deepEqual([...new Set(bounded.map(item => item.locator.page))], [1, 2, 3, 4, 5]);
  for (const pages of [[0, 1], [3, 2], [2, 6]] as const) {
    assert.equal(JSON.parse(index.read({ fileId: file.id, pages: [...pages] })).error, 'INVALID_RANGE');
  }
});

test('corrupt PDFs and a page-local parser failure preserve successful pages', async t => {
  const options = fixture(t);
  fs.writeFileSync(path.join(options.root, 'Truncated.pdf'), '%PDF-1.7\n2 0 obj\n');
  const index = await setupEngineer({ ...options, adapters: { '.pdf': createPdfAdapter({ faultPage: 2 }) } });
  const [partial, corrupt] = index.fileMap.files;
  assert.equal(partial.status, 'partial');
  assert.equal(corrupt.status, 'failed');
  assert.match(corrupt.diagnostics[0].message, /PDF.*(open|repair)/i);
  assert.deepEqual(partial.pages?.map(p => p.status), ['extracted', 'failed', 'extracted', 'extracted', 'empty']);
  const failed = await allItems(index, { fileId: partial.id, pages: [2, 2] });
  assert.deepEqual(failed.find(item => item.kind === 'diagnostic').locator, { page: 2, label: 'A-20' });
  assert.match(failed.find(item => item.kind === 'diagnostic').text, /extract page 2/i);
  assert.deepEqual(JSON.parse(index.search({ query: 'Shared citation' })).items.map((item: any) => item.locator.page), [1]);
  assert.equal((await allItems(index, { fileId: partial.id, pages: [4, 4] })).find(item => item.kind === 'text').text.trim(), 'Turned label');
});

const pleRoot = process.env.ENGINEER_PLE_ROOT;
test('pinned PLE development PDF through the shipped setup, search and page read commands', { skip: !pleRoot && 'set ENGINEER_PLE_ROOT to the pinned snapshot root' }, t => {
  const directory = temp(t);
  const root = path.join(directory, 'input');
  const run = path.join(directory, 'run');
  const task = path.join(directory, 'task.txt');
  const fixture = 'tasks/backfeed-energization-reply/environment/files/Equipment/Norstead_NPC-38_DNP3_Device_Profile.pdf';
  const pdf = fs.readFileSync(path.join(pleRoot!, fixture));
  const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex');
  const expectedDigest = '14d8463bc8191ca756de1bfb04b6522b5c83f588a3984c969b01248aadbe6109';
  assert.equal(digest(pdf), expectedDigest);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, path.basename(fixture)), pdf);
  fs.writeFileSync(task, 'Output path: example.txt\nFormat: TXT');
  const cli = (...args: string[]) => JSON.parse(execFileSync(process.execPath,
    ['--import', 'tsx', 'src/index.tsx', '/engineer', ...args], { encoding: 'utf8' }));
  assert.equal(cli('setup', root, run, task).files, 1);
  const [file] = cli('map', run).files;
  assert.equal(file.sha256, expectedDigest);
  assert.equal(file.status, 'extracted', JSON.stringify(file.diagnostics));
  assert.equal(file.pageCount, 2);
  assert.equal(file.pages[0].label, undefined);
  const quote = cli('search', run, 'metering direction').items[0];
  assert.equal(quote.text, 'metering direction');
  assert.equal(quote.fileId, file.id);
  assert.equal(quote.locator.page, 1);
  assert.equal(quote.locator.label, undefined);
  assertBox(quote.locator.box, [254.8, 722.8, 334.3, 732.1], 2.5);
  const [cell] = cli('search', run, 'Hz').items.filter((item: any) => item.kind === 'cell');
  assert.equal(cell.text, 'Hz');
  assert.equal(cell.fileId, file.id);
  assert.deepEqual([cell.locator.page, cell.locator.label, cell.locator.table, cell.locator.row, cell.locator.column], [1, undefined, 2, 10, 3]);
  const region: Box = [446, 526, 546, 544];
  assertBox(cell.locator.box, region, 1);
  const items: any[] = [];
  let continuation: string | undefined;
  do {
    const response = cli('read', run, file.id, '--pages', '1:2', '--budget', '750', ...(continuation ? ['--continue', continuation] : []));
    items.push(...response.items);
    continuation = response.continuation;
  } while (continuation);
  assert.deepEqual([...new Set(items.map(item => item.locator.page))], [1, 2]);
  const stored = items.find(item => item.record === quote.record);
  assert.equal(stored.text.slice(quote.offset - stored.offset, quote.offset - stored.offset + quote.text.length), quote.text);
  assert.equal(digest(stored.text.trimEnd()), 'fe84971d7b42310746e4264a99b586f793a9eed1fccf775bda2c8b4ddac8988d');
  assertBox(stored.locator.box, [60.5, 722.5, 368.5, 732], 2.5);
  for (const item of items.filter(item => item.kind === 'cell' && item.locator.table === 2 &&
    ((item.locator.row === 11 && item.locator.column === 3) || (item.locator.row === 10 && item.locator.column === 2)))) {
    assert.throws(() => assertBox(item.locator.box, region, 1));
  }
  assert.equal(items.filter(item => item.kind === 'cell' && item.locator.table === 2 &&
    ((item.locator.row === 11 && item.locator.column === 3) || (item.locator.row === 10 && item.locator.column === 2))).length, 2);
});
