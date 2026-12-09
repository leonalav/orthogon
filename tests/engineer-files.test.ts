import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { get_encoding } from 'tiktoken';
import { captureHandIn } from '../src/core/engineer/handIn.js';
import { openEngineer, setupEngineer } from '../src/core/engineer/index.js';
import { countEngineerTokens, DEFAULT_READ_TOKENS } from '../src/core/engineer/pagination.js';
import { createEngineerTools } from '../src/core/engineer/tools.js';
import type { ToolExecutionContext } from '../src/core/tools/types.js';

function temp(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'engineer-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

function write(root: string, name: string, bytes: string | Buffer) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, bytes);
  return file;
}

function cli(...args: string[]) {
  return execFileSync(process.execPath, ['--import', 'tsx', 'src/index.tsx', '/engineer', ...args], { encoding: 'utf8' }).trimEnd();
}

test('fresh CLI scans serialize identically across roots, mtimes, and file creation order', (t) => {
  const directory = temp(t);
  const entries = [['A/spec.txt', 'One\nTwo\n'], ['b/spec.txt', 'Three'], ['b/橋.md', '# Heading\r\n']];
  const roots = ['input-a', 'input-b'].map(name => path.join(directory, name));
  const runs = ['run-a', 'run-b', 'run-c'].map(name => path.join(directory, name));
  for (const [i, root] of roots.entries()) {
    for (const [name, bytes] of i === 0 ? entries : [...entries].reverse()) {
      const file = write(root, name, bytes);
      fs.utimesSync(file, 1000 + i, 1000 + i);
    }
  }
  const task = write(directory, 'task.txt', 'Output path: .\\Hand In\\Design.PDF\nFormat: PDF');
  const setup = roots.map((root, i) => JSON.parse(cli('setup', root, runs[i], task)));
  const maps = runs.slice(0, 2).map(run => fs.readFileSync(path.join(run, 'file-map.json')));
  assert.deepEqual(maps[0], maps[1]);
  assert.deepEqual(setup[0].handIn, setup[1].handIn);
  const files = JSON.parse(maps[0].toString()).files;
  const indexes = runs.slice(0, 2).map(openEngineer);
  assert.equal(files.length, 3);
  assert.equal(new Set(files.map((file: any) => file.id)).size, 3);
  for (const file of files) {
    const bytes = entries.find(([name]) => name === file.relativePath)![1];
    assert.equal(file.sha256, createHash('sha256').update(bytes).digest('hex'));
    assert.equal(indexes[0].read({ fileId: file.id }), indexes[1].read({ fileId: file.id }));
  }
  assert.equal(cli('read', runs[0], files[0].id), indexes[0].read({ fileId: files[0].id }));
  write(roots[1], 'A/spec.txt', 'Changed\n');
  cli('setup', roots[1], runs[2], task);
  const changed = JSON.parse(fs.readFileSync(path.join(runs[2], 'file-map.json'), 'utf8')).files;
  for (const [i, file] of files.entries()) {
    assert.equal(file.id, changed[i].id);
    if (file.relativePath === 'A/spec.txt') assert.notEqual(file.sha256, changed[i].sha256);
    else {
      assert.deepEqual(file, changed[i]);
      assert.equal(indexes[0].read({ fileId: file.id }), openEngineer(runs[2]).read({ fileId: file.id }));
    }
  }
});

test('setup is model-free and keeps exact task evidence for explicit, missing, and conflicting hand-ins', async (t) => {
  const directory = temp(t);
  const root = path.join(directory, 'input');
  write(root, 'instruction.md', 'Output path: /wrong.txt\nFormat: TXT');
  let calls = 0;
  const model = () => { calls++; throw new Error('model invoked during setup'); };
  const task = 'Output path: `.\\Hand In\\Design.PDF`\nFormat: PDF';
  const index = await setupEngineer({ root, runDir: path.join(directory, 'run'), task, model } as Parameters<typeof setupEngineer>[0] & { model: typeof model });
  assert.equal(calls, 0);
  assert.equal(index.handIn.path.value, '.\\Hand In\\Design.PDF');
  assert.equal(index.handIn.format.value, 'PDF');
  const missing = captureHandIn('Format: SVG\nPrepare a layout.');
  assert.equal(missing.path.status, 'missing');
  assert.equal(missing.task, 'Format: SVG\nPrepare a layout.');
  assert.deepEqual(missing.format.evidence, [{ value: 'SVG', quote: 'Format: SVG', line: 1 }]);
  const conflict = captureHandIn('Save to `One/PDF.pdf` as PDF.\nOutput path: Other.pdf\nOutput format: ZIP');
  assert.equal(conflict.path.status, 'conflicting');
  assert.equal(conflict.format.status, 'conflicting');
  assert.deepEqual(conflict.path.evidence.map(e => e.value), ['One/PDF.pdf', 'Other.pdf']);
  assert.deepEqual(conflict.format.evidence.map(e => e.value), ['PDF', 'ZIP']);
});

test('setup captures a named deliverable in prose and writes directed into an explicit path', () => {
  const create = 'Create a file named `result.txt` in the current working directory (`/app`).';
  const handIn = captureHandIn(create);
  assert.equal(handIn.path.value, '/app/result.txt');
  assert.deepEqual(handIn.path.evidence, [{ value: '/app/result.txt', quote: create, line: 1 }]);
  assert.equal(captureHandIn('Create a file named `result.txt`.').path.value, 'result.txt');
  assert.equal(captureHandIn('Write a complete design memo into `/app/review.md`.').path.value, '/app/review.md');
  assert.equal(captureHandIn('Open a file named `source.txt` and read it.').path.status, 'missing');
});

test('expected-output prose captures the deliverable rather than the file it generates', () => {
  const line = 'One self-contained Python script at `output/solve.py` that writes a model to `output/model.ifc`.';
  const task = ['# Task', '## Expected output', line, '', '## Diagnostics', 'You may write `output/notes.json`.'].join('\n');
  const parsed = captureHandIn(task);
  assert.equal(parsed.path.value, 'output/solve.py');
  assert.deepEqual(parsed.path.evidence, [{ value: 'output/solve.py', quote: line, line: 3 }]);
  assert.equal(captureHandIn('# Input\n' + line).path.status, 'missing');
});

test('cl100k_base counts the exact serialized response as ordinary text', () => {
  assert.equal(DEFAULT_READ_TOKENS, 3000);
  assert.equal(countEngineerTokens('hello world'), 2);
  assert.equal(countEngineerTokens('こんにちは'), 1);
  const encoding = get_encoding('cl100k_base');
  try {
    const serialized = JSON.stringify({ items: ['界\n"<|endoftext|>'], continuation: 'abc' });
    assert.equal(countEngineerTokens(serialized), encoding.encode_ordinary(serialized).length);
  } finally { encoding.free(); }
});

test('model tool output stays within the budget and resumes large Unicode records exactly', async (t) => {
  const directory = temp(t);
  const root = path.join(directory, 'input');
  const long = 'é🧰 \t界'.repeat(1550);
  const original = `First needle\r\n${long}\nLast NEEDLE`;
  const longHit = 'needle'.repeat(900);
  write(root, 'b.log', original);
  write(root, 'unbroken.txt', 'x'.repeat(96_000));
  write(root, 'a.txt', `needle needle\n${longHit}`);
  const index = await setupEngineer({ root, runDir: path.join(directory, 'run'), task: '' });
  const [a, b] = index.fileMap.files;
  const tools = createEngineerTools(index);
  const read = tools.find(tool => tool.name === 'engineer_read')!;
  const search = tools.find(tool => tool.name === 'engineer_search')!;
  const context = {} as ToolExecutionContext;
  const encoding = get_encoding('cl100k_base');
  t.after(() => encoding.free());
  const small = await read.execute({ fileId: b.id, lines: [1, 1] }, context);
  const exactly = encoding.encode_ordinary(small.output).length;
  assert.equal((await read.execute({ fileId: b.id, lines: [1, 1], budget: exactly }, context)).output, small.output);
  assert.equal((await read.execute({ fileId: b.id, lines: [1, 1], budget: exactly - 1 }, context)).isError, true);
  const pointers = new Set<string>();
  let continuation: string | undefined;
  let recovered = '';
  do {
    const result = await read.execute({ fileId: b.id, continuation }, context);
    assert.equal(result.isError, undefined, result.output);
    assert.ok(encoding.encode_ordinary(result.output).length <= 3000);
    const page = JSON.parse(result.output);
    assert.ok(page.items.length);
    recovered += page.items.map((item: any) => item.text).join('');
    continuation = page.continuation;
    if (continuation) { assert.ok(!pointers.has(continuation)); pointers.add(continuation); }
  } while (continuation);
  assert.ok(pointers.size >= 2);
  assert.equal(recovered, original);
  const pointer = [...pointers][0];
  for (const [input, error] of [
    [{ fileId: b.id, continuation: 'invalid' }, 'INVALID_POINTER'],
    [{ fileId: a.id, continuation: pointer }, 'STALE_POINTER'],
  ] as const) {
    const rejected = await read.execute(input, context);
    assert.equal(rejected.isError, true);
    assert.equal(JSON.parse(rejected.output).error, error);
  }
  write(root, 'b.log', `${original}\nnew revision`);
  const newer = await setupEngineer({ root, runDir: path.join(directory, 'newer'), task: '' });
  assert.equal(JSON.parse(newer.read({ fileId: b.id, continuation: pointer })).error, 'STALE_POINTER');
  const hits: any[] = [];
  continuation = undefined;
  const searchPointers = new Set<string>();
  do {
    const result = await search.execute({ query: 'needle', budget: 200, continuation }, context);
    assert.ok(encoding.encode_ordinary(result.output).length <= 200);
    const page = JSON.parse(result.output);
    assert.ok(page.items.length, result.output);
    hits.push(...page.items);
    continuation = page.continuation;
    if (continuation) { assert.ok(!searchPointers.has(continuation)); searchPointers.add(continuation); }
  } while (continuation);
  assert.ok(searchPointers.size);
  assert.deepEqual([hits[0], hits[1], ...hits.slice(-2)].map(hit => [hit.fileId, hit.locator.line, hit.locator.startColumn, hit.text]), [
    [a.id, 1, 1, 'needle'], [a.id, 1, 8, 'needle'], [b.id, 1, 7, 'needle'], [b.id, 3, 6, 'NEEDLE'],
  ]);
  assert.equal(hits.length, 904);
  const hugeQuery = await search.execute({ query: longHit }, context);
  assert.equal(JSON.parse(hugeQuery.output).items.map((item: any) => item.text).join(''), longHit);
  const unbroken = index.fileMap.files[2];
  const fragment = await read.execute({ fileId: unbroken.id }, context);
  const first = JSON.parse(fragment.output);
  assert.ok(encoding.encode_ordinary(fragment.output).length <= 3000);
  assert.match(first.items[0].text, /^x+$/);
  assert.ok(first.continuation);
});

test('corrupt and unsupported sources stay visible and revision hints preserve base clauses', async (t) => {
  const directory = temp(t);
  const root = path.join(directory, 'input');
  write(root, 'Spec Rev 2.txt', 'Retain a 4 m access aisle.\nUse paint A.');
  write(root, 'Spec Addendum 2.txt', 'Use paint B.');
  write(root, 'broken.txt', Buffer.from([0xc3, 0x28]));
  write(root, 'unknown.zzz', 'opaque');
  const runDir = path.join(directory, 'run');
  const index = await setupEngineer({ root, runDir, task: '' });
  const prefix = fs.readFileSync(path.join(runDir, 'file-map.json'), 'utf8');
  assert.equal(index.promptPrefix, prefix);
  for (const [name, status, diagnostic] of [['broken.txt', 'failed', /UTF-8/], ['unknown.zzz', 'unsupported', /adapter/]] as const) {
    const file = index.fileMap.files.find(entry => entry.relativePath === name)!;
    assert.equal(file.status, status);
    assert.match(file.diagnostics[0].message, diagnostic);
    assert.match(JSON.parse(index.read({ fileId: file.id })).items[0].text, diagnostic);
  }
  const base = index.fileMap.files.find(entry => entry.relativePath === 'Spec Rev 2.txt')!;
  const addendum = index.fileMap.files.find(entry => entry.relativePath === 'Spec Addendum 2.txt')!;
  assert.deepEqual(index.fileMap.revisions, [{ olderFileId: base.id, newerFileId: addendum.id,
    evidence: [{ source: 'filename', fileId: addendum.id, value: 'Addendum 2' },
      { source: 'filename', fileId: base.id, value: 'Rev 2' }] }]);
  assert.equal(JSON.parse(index.search({ query: 'Retain a 4 m access aisle.' })).items[0].fileId, base.id);
  assert.equal(JSON.stringify(index.fileMap), prefix);
  assert.equal(fs.readFileSync(path.join(runDir, 'file-map.json'), 'utf8'), prefix);
});
