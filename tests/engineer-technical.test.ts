import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { openEngineer, setupEngineer } from '../src/core/engineer/index.js';
import { cli, digest, reader, workspace, write } from './fixtures/engineer-reader.js';

test('nested source tree publishes exact, distinct syntax outlines and keeps malformed input readable', async t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  const source = [
    'import "./module-that-must-not-be-loaded.js";\r\n',
    'const decoy = "function phantom() {}";\n',
    '// class Noise {} \r',
    'export function read(\n',
    '  input: string,\r\n',
    ') {\n',
    '  return input;\n',
    '}\n',
    'class Meter {\n',
    '  read(\r\n',
    '    label: string,\n',
    '  ) {\n',
    '    return label;\n',
    '  }\n',
    '}',
  ];
  const js = ['export class Vehicle {\r\n', '  run() { return 1; }\r\n', '}'];
  const py = ['@register\r\n', 'def measure(\n', '    label: str,\r', '):\n', '    return label\n', 'class Meter:\n',
    '    def measure(self):\n', '        return 2'];
  const files = [
    ['entry/nested/measure.ts', source.join('')], ['src/branch.py', py.join('')], ['src/vehicle.js', js.join('')],
    ['broken.ts', 'function malformed( {\n'], ['broken.py', 'def broken(:\n'], ['other.rs', 'fn data_only() {}\n'],
  ] as const;
  for (const [name, contents] of files) write(root, name, contents);
  const run = path.join(directory, 'run');
  cli('setup', root, run, write(directory, 'task.txt', 'Output path: result.txt'));
  const index = openEngineer(run);
  const api = reader(t, index);
  const expectations = [
    ['entry/nested/measure.ts', source, [
      ['read', 'function', [], [4, 8], 1, 2],
      ['Meter', 'class', [], [9, 15], 1, 2],
      ['read', 'method', ['Meter'], [10, 14], 3, 4],
    ]],
    ['src/branch.py', py, [
      ['measure', 'function', [], [1, 5], 1, 17],
      ['Meter', 'class', [], [6, 8], 1, 17],
      ['measure', 'method', ['Meter'], [7, 8], 5, 17],
    ]],
    ['src/vehicle.js', js, [
      ['Vehicle', 'class', [], [1, 3], 1, 2],
      ['run', 'method', ['Vehicle'], [2, 2], 3, 22],
    ]],
  ] as const;
  for (const [name, original, expected] of expectations) {
    const file = index.fileMap.files.find(file => file.relativePath === name)!;
    assert.equal(file.status, 'extracted');
    assert.equal(file.sha256, digest(original.join('')));
    const outline = file.symbols!;
    assert.ok(outline, 'source is missing its syntax outline');
    assert.equal(new Set(outline.map(symbol => symbol.id)).size, expected.length);
    assert.deepEqual(outline.map(({ name, kind, scope, lines, startColumn, endColumn }) => [name, kind, scope, lines, startColumn, endColumn]), expected);
    for (const symbol of outline) {
      assert.equal(symbol.fileId, file.id);
      const [first, last] = symbol.lines;
      const input = { fileId: file.id, lines: symbol.lines };
      const page = await api.call('read', input);
      assert.equal(cli('read', run, file.id, '--lines', first + ':' + last), page.raw);
      assert.equal(page.items.map((item: { text: string }) => item.text).join(''), original.slice(first - 1, last).join(''));
    }
  }
  for (const [name, phrase] of [['broken.ts', /syntax/i], ['broken.py', /syntax/i], ['other.rs', /unsupported/i]] as const) {
    const file = index.fileMap.files.find(file => file.relativePath === name)!;
    assert.equal(file.status, 'partial');
    assert.match(file.diagnostics[0].message, phrase);
    assert.equal((await api.all('read', { fileId: file.id, lines: [1, 1] }))[0].text, files.find(x => x[0] === name)![1]);
  }
  const [decoy] = await api.all('search', { query: 'phantom' });
  assert.equal(decoy.locator.line, 2);
  const secondRoot = path.join(directory, 'other-input');
  for (const [name, bytes] of [...files].reverse()) fs.utimesSync(write(secondRoot, name, bytes), 121, 413);
  const second = await setupEngineer({ root: secondRoot, runDir: path.join(directory, 'second-run'), task: '' });
  assert.equal(second.promptPrefix, index.promptPrefix);
  assert.equal(cli('map', run), index.promptPrefix);
});

test('unavailable Python parser preserves source line reads', async t => {
  const directory = workspace(t);
  const previous = process.env.ENGINEER_PDF_PYTHON;
  t.after(() => {
    if (previous === undefined) delete process.env.ENGINEER_PDF_PYTHON;
    else process.env.ENGINEER_PDF_PYTHON = previous;
  });
  process.env.ENGINEER_PDF_PYTHON = path.join(directory, 'missing-python');
  const text = 'def fallback():\r\n    return 0';
  const root = path.join(directory, 'input');
  write(root, 'unavailable.py', text);
  const index = await setupEngineer({ root, runDir: path.join(directory, 'run'), task: '' });
  const [file] = index.fileMap.files;
  assert.equal(file.status, 'partial');
  assert.match(file.diagnostics[0].message, /outline.*unavailable/i);
  assert.equal((await reader(t, index).all('read', { fileId: file.id, lines: [1, 2] })).map(item => item.text).join(''), text);
});

test('JavaScript symbols use the physical line convention after a Unicode line separator', async t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  const declaration = 'function measure() {}';
  write(root, 'separator.js', 'const name = "A\u2028B";\r\n' + declaration);
  const index = await setupEngineer({ root, runDir: path.join(directory, 'run'), task: '' });
  const [file] = index.fileMap.files;
  assert.deepEqual(file.symbols?.[0].lines, [2, 2]);
  const [item] = await reader(t, index).all('read', { fileId: file.id, lines: [2, 2] });
  assert.equal(item.text, declaration);
});

test('JSON reads preserve duplicate keys, escapes, Unicode, deep nesting, numeric lexemes and error coordinates', async t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  const json = '{\r\n  "dup": "escaped\\\\path\\t",\n  "dup" : "é🧰",\r  "number": 9007199254740993.00e+000,\r\n' +
    '  "deep": ' + '['.repeat(176) + '0' + ']'.repeat(176) + '\n}';
  const bad = '{\r\n  "é🧰": @\r\n}';
  const truncated = '{\r  "a": [';
  write(root, 'literal.json', json);
  write(root, 'malformed.json', bad);
  write(root, 'truncated.json', truncated);
  write(root, 'constant.json', '{"NaN": NaN}');
  const run = path.join(directory, 'run');
  const index = await setupEngineer({ root, runDir: run, task: '' });
  const api = reader(t, index);
  const file = index.fileMap.files.find(file => file.relativePath === 'literal.json')!;
  assert.equal(file.status, 'extracted');
  const input = { fileId: file.id, lines: [1, 6] };
  const literal = await api.call('read', input);
  assert.equal(literal.raw, cli('read', run, file.id, '--lines', '1:6'));
  assert.deepEqual(literal.items.map((item: { locator: { line: number } }) => item.locator.line), [1, 2, 3, 4, 5, 6]);
  assert.equal(literal.items.map((item: { text: string }) => item.text).join(''), json);
  for (const [name, line, column, excerpt] of [
    ['malformed.json', 2, 10, '  "é🧰": @\r\n'],
    ['truncated.json', 2, 9, '  "a": ['],
    ['constant.json', 1, 9, '{"NaN": NaN}'],
  ] as const) {
    const file = index.fileMap.files.find(file => file.relativePath === name)!;
    assert.equal(file.status, 'partial');
    const locator = { line, startColumn: column };
    assert.deepEqual(file.diagnostics[0].locator, locator);
    const all = await api.all('read', { fileId: file.id });
    assert.deepEqual(all.find(item => item.kind === 'diagnostic').locator, locator);
    const items = await api.all('read', { fileId: file.id, lines: [line, line] });
    assert.equal(items[0].text, excerpt);
  }
  assert.equal(cli('map', run), index.promptPrefix);
});

test('log views keep stable original lines, bounded context and exact resumable records', async t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  const long = 'ERROR unique middle detail ' + '🧰 é \t'.repeat(2900) + '\r\n';
  const log = Array.from({ length: 540 }, (_, i) => 'ordinary row ' + (i + 1) + '\n');
  log[198] = 'WARN warning only\r\n';
  log[199] = long;
  log[200] = '    at Sensor.sample (controller.ts:14:10)\n';
  log[201] = '    at Loop.update (controller.ts:30:4)\r';
  log[202] = 'critical repeated fault\n';
  log[431] = 'critical repeated fault\n';
  log[539] = 'last row';
  const bytes = log.join('');
  write(root, 'logs/huge.log', bytes);
  write(root, 'empty.log', '');
  write(root, 'no-matches.log', 'ordinary errorless line\r\nWARNING only');
  const run = path.join(directory, 'run');
  let setupCalls = 0;
  const model = () => { setupCalls++; throw new Error('setup ran the model'); };
  const index = await setupEngineer({ root, runDir: run, task: '', model } as Parameters<typeof setupEngineer>[0] & { model: typeof model });
  assert.equal(setupCalls, 0);
  const { id: fileId } = index.fileMap.files.find(file => file.relativePath === 'logs/huge.log')!;
  const initial = index.promptPrefix;
  const api = reader(t, openEngineer(run));
  assert.equal(digest(fs.readFileSync(path.join(run, fileId + '.source'))), digest(bytes));
  for (const [view, expected] of [['head', [1, 2]], ['tail', [539, 540]]] as const) {
    const response = await api.call('read', { fileId, view, count: 2 });
    assert.equal(cli('read', run, fileId, '--view', view, '--count', '2'), response.raw);
    assert.deepEqual(response.items.map((item: { locator: { line: number } }) => item.locator.line), expected);
    assert.equal(response.items.map((item: { text: string }) => item.text).join(''), expected.map(line => log[line - 1]).join(''));
  }
  const input = { fileId, view: 'errors', context: 2 };
  const first = await api.call('read', input);
  assert.equal(cli('read', run, fileId, '--view', 'errors', '--context', '2'), first.raw);
  assert.ok(first.continuation);
  const continuation = await api.call('read', { ...input, continuation: first.continuation });
  assert.equal(cli('read', run, fileId, '--view', 'errors', '--context', '2', '--continue', first.continuation), continuation.raw);
  const zeroContext = await api.all('read', { fileId, view: 'errors', context: 0 });
  assert.deepEqual([...new Set(zeroContext.map(item => item.locator.line))], [200, 203, 432]);
  const items = await api.all('read', input);
  const expected = [198, 199, 200, 201, 202, 203, 204, 205, 430, 431, 432, 433, 434];
  assert.deepEqual([...new Set(items.map(item => item.locator.line))], expected);
  assert.equal(items.map(item => item.text).join(''), expected.map(i => log[i - 1]).join(''));
  const chunks = items.filter(item => item.locator.line === 200);
  assert.ok(chunks.length > 1);
  let cursor = 0;
  for (const chunk of chunks) {
    assert.equal(chunk.offset, cursor);
    cursor += chunk.text.length;
  }
  assert.equal(cursor, long.length);
  const omitted = await api.all('read', { fileId, lines: [150, 150] });
  assert.equal(omitted[0].text, log[149]);
  for (const file of index.fileMap.files.filter(file => file.id !== fileId)) {
    assert.deepEqual((await api.all('read', { fileId: file.id, view: 'errors' })), []);
    if (file.relativePath === 'empty.log') {
      assert.deepEqual((await api.all('read', { fileId: file.id, view: 'head' })), []);
      assert.deepEqual((await api.all('read', { fileId: file.id, view: 'tail' })), []);
    }
  }
  for (const options of [{ lines: [0, 10] }, { lines: [20, 10] }, { lines: [1, 541] },
    { view: 'head', count: 0 }, { view: 'head', context: 1 }, { view: 'errors', context: -1 }, { view: 'unknown' }]) {
    assert.equal((await api.call('read', { fileId, ...options })).error, 'INVALID_RANGE');
  }
  assert.equal((await api.call('read', { ...input, continuation: 'not-a-pointer' })).error, 'INVALID_POINTER');
  assert.equal((await api.call('read', { ...input, continuation: null })).error, 'INVALID_POINTER');
  assert.equal((await api.call('read', { ...input, continuation: first.continuation, context: 0 })).error, 'STALE_POINTER');
  assert.equal((await api.call('read', { fileId, view: 'tail', continuation: first.continuation })).error, 'STALE_POINTER');
  const query = 'ordinary';
  const search = await api.call('search', { query, budget: 400 });
  assert.ok(search.continuation);
  assert.equal(cli('search', run, query, '--budget', '400'), search.raw);
  assert.equal((await api.call('search', { query: 'unique', continuation: search.continuation })).error, 'STALE_POINTER');
  write(root, 'logs/huge.log', bytes + '\nchanged');
  const changed = await setupEngineer({ root, runDir: path.join(directory, 'changed'), task: '' });
  assert.equal((await reader(t, changed).call('read', { ...input, continuation: first.continuation })).error, 'STALE_POINTER');
  assert.equal(openEngineer(run).promptPrefix, initial);
  assert.equal(cli('map', run), initial);
});

const pinnedRoot = process.env.ENGINEER_PLE_ROOT;
const pinned = { skip: pinnedRoot === undefined && 'set ENGINEER_PLE_ROOT to the pinned snapshot' };

for (const [kind, sourceHash, quoteHash, lines] of [
  ['py', '77cd9f9f4677c92fe1b76c8231ef558fceb9037afaf2bf7afb38e61c3ad822f3',
    'b76344c0973c345486997d1550e2a7ffba6fad0d5f4691d91fd1818cc8ec0877', [35, 55]],
  ['json', '463ece489029d16cff72ff72aeec7c015df4dc3a463ed3e8780a4ef2ce132b16',
    'fe226f870533019ef42fbbba2fa3cf3ab80894b2d395fb9029462bea6a1c05f8', [2, 2]],
] as const) {
  test('pinned development ' + kind + ' source and independently located numbered read', pinned, async t => {
    const manifest = JSON.parse(fs.readFileSync('refs/comp/phase1/fixtures.json', 'utf8'));
    const directory = workspace(t);
    const root = path.join(directory, 'input');
    const source: string = manifest[kind].path;
    const bytes = fs.readFileSync(path.join(pinnedRoot!, source));
    assert.equal(digest(bytes), sourceHash);
    write(root, path.basename(source), bytes);
    const run = path.join(directory, 'run');
    cli('setup', root, run, write(directory, 'task.txt', ''));
    const index = openEngineer(run);
    const [file] = index.fileMap.files;
    assert.equal(file.sha256, sourceHash);
    assert.equal(file.status, 'extracted');
    const api = reader(t, index);
    const input = { fileId: file.id, lines };
    const page = await api.call('read', input);
    assert.equal(page.raw, cli('read', run, file.id, '--lines', lines.join(':')));
    const items = await api.all('read', input);
    assert.equal(digest(items.map(item => item.text).join('')), quoteHash);
    assert.equal(items[0].locator.line, lines[0]);
    if (kind === 'py') {
      const symbol = file.symbols!.find(symbol => symbol.lines[0] === 35)!;
      assert.equal(digest(symbol.name), '0d6e4079e36703ebd37c00722f5891d28b0e2811dc114b129215123adcce3605');
      assert.equal(symbol.fileId, file.id);
      assert.deepEqual(symbol.lines, [35, 55]);
      assert.equal(symbol.kind, 'function');
    } else {
      assert.equal(file.diagnostics.length, 0);
    }
  });
}
