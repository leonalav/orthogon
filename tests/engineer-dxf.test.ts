import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { openEngineer, setupEngineer } from '../src/core/engineer/index.js';
import { cli, digest, python, reader, workspace, write } from './fixtures/engineer-reader.js';

function fixture(t: TestContext) {
  const directory = workspace(t);
  const generated = path.join(directory, 'generated');
  const handles = JSON.parse(execFileSync(python, ['-B', 'tests/fixtures/engineer-dxf.py', generated], { encoding: 'utf8' }));
  return { directory, generated, handles };
}

function entity(handles: Record<string, string>, leaf: string, instance?: string) {
  return 'dxf:' + (instance ? [handles[instance], handles.nested, handles[leaf]].join('/') : handles[leaf]);
}

function close(actual: number[], expected: number[], tolerance = 1e-9) {
  assert.equal(actual.length, expected.length);
  for (const [i, value] of actual.entries()) assert.ok(Math.abs(value - expected[i]) <= tolerance, `${value} != ${expected[i]}`);
}

test('DXF production map, search and targeted reads distinguish insert instances and title attributes', async t => {
  const { directory, generated, handles: { inch } } = fixture(t);
  const root = path.join(directory, 'input');
  const bytes = fs.readFileSync(path.join(generated, 'inch.dxf'));
  write(root, 'electrical.dxf', bytes);
  write(root, 'corrupt.dxf', 'junk');
  write(root, 'drawing.dwg', 'unsupported fixture');
  const run = path.join(directory, 'run');
  const task = write(directory, 'task.txt', 'Output path: result.txt\n');
  assert.equal(JSON.parse(cli('setup', root, run, task)).files, 3);
  const index = openEngineer(run);
  const map = JSON.parse(cli('map', run));
  const drawing = map.files.find((f: { relativePath: string }) => f.relativePath === 'electrical.dxf');
  assert.equal(drawing.sha256, digest(bytes));
  assert.equal(drawing.status, 'partial');
  assert.deepEqual(drawing.cad.blocks.map((block: { name: string }) => block.name), ['ASSEMBLY', 'DETAIL', 'TITLE_BLOCK']);
  assert.equal(drawing.cad.layers.find((layer: { name: string }) => layer.name === 'WIRING').count, 6);
  assert.deepEqual(drawing.titleBlock, { SHEET: 'E-999', REVISION: 'D' });
  assert.equal(drawing.revision, 'D');
  assert.equal(map.files.find((f: { relativePath: string }) => f.relativePath === 'corrupt.dxf').status, 'failed');
  assert.equal(map.files.find((f: { relativePath: string }) => f.relativePath === 'drawing.dwg').status, 'unsupported');
  assert.equal(drawing.diagnostics[0].locator.entity, inch.broken);
  const { call, all } = reader(t, index);
  const hits = await all('search', { query: 'Circuit reference' });
  assert.deepEqual(hits.map(hit => hit.locator.selector), [entity(inch, 'note', 'first'), entity(inch, 'note', 'second')]);
  const intended = hits[0];
  assert.equal(intended.fileId, drawing.id);
  assert.equal(intended.locator.entity, inch.note);
  assert.deepEqual(intended.locator.insertPath, [inch.first, inch.nested]);
  const first = await call('read', { fileId: drawing.id, entity: intended.locator.selector });
  const neighbor = await call('read', { fileId: drawing.id, entity: hits[1].locator.selector });
  assert.equal(first.items[0].text, 'Circuit reference');
  assert.deepEqual(first.items[0].locator, intended.locator);
  assert.throws(() => assert.deepEqual(neighbor.items[0].locator, intended.locator), /Expected values/);
  assert.equal(cli('read', run, drawing.id, '--entity', intended.locator.selector), first.raw);
  assert.equal(cli('search', run, 'Circuit reference'), (await call('search', { query: 'Circuit reference' })).raw);
  const sheet = (await all('search', { query: 'E-999' }))[0];
  assert.deepEqual(sheet.locator.insertPath, [inch.title]);
  assert.equal(sheet.locator.entity, inch.sheet);
  assert.equal(sheet.locator.attribute, 'SHEET');
  assert.equal((await call('read', { fileId: drawing.id, entity: entity(inch, 'paragraph') })).items[0].text, 'Note\nsecond line');
  assert.equal((await call('read', { fileId: drawing.id, entity: 'dxf:BAD' })).error, 'UNKNOWN_ENTITY');
  assert.equal((await call('read', { fileId: drawing.id, entity: entity(inch, 'broken') })).items.at(-1).kind, 'diagnostic');
  const unresolved = await call('geometry', { fileId: drawing.id, entity: entity(inch, 'broken'), query: 'bounds' });
  assert.match(JSON.parse(unresolved.items[0].text).diagnostic, /Undefined block reference/);
  assert.equal(JSON.parse(unresolved.items[0].text).status, 'unresolved');
});

test('DXF world bounds and length account for nested base points, scale, rotation and source units', async t => {
  const { directory, generated, handles } = fixture(t);
  const run = path.join(directory, 'run');
  const index = await setupEngineer({ root: generated, runDir: run, task: '' });
  const { call } = reader(t, index);
  const inchDrawing = index.fileMap.files.find(file => file.relativePath === 'inch.dxf')!;
  const paper = await call('geometry', { fileId: inchDrawing.id, entity: entity(handles.inch, 'paperLine'), query: 'length' });
  close([JSON.parse(paper.items[0].text).normalized], [0.0254]);
  for (const [name, sourceScale] of [['inch', 1], ['mm', 25.4]] as const) {
    const file = index.fileMap.files.find(f => f.relativePath === name + '.dxf')!;
    const select = (leaf: string, instance: string) => ({ fileId: file.id, entity: entity(handles[name], leaf, instance) });
    const measure = async (leaf: string, instance: string, query: string) => {
      const page = await call('geometry', { ...select(leaf, instance), query });
      assert.equal(cli('geometry', run, file.id, query, select(leaf, instance).entity), page.raw);
      return JSON.parse(page.items[0].text);
    };
    const first = await measure('line', 'first', 'bounds');
    close([...first.raw.min, ...first.raw.max], [-20, 20, 0, 10, 20, 0].map(n => n * sourceScale));
    close([...first.normalized.min, ...first.normalized.max], [-0.508, 0.508, 0, 0.254, 0.508, 0]);
    const second = await measure('line', 'second', 'bounds');
    close([...second.raw.min, ...second.raw.max], [50, 60, 0, 50, 66, 0].map(n => n * sourceScale));
    const length = await measure('line', 'first', 'length');
    close([length.normalized], [0.762]);
    const ellipse = await measure('circle', 'first', 'bounds');
    close([...ellipse.raw.min, ...ellipse.raw.max], [0, 8, 0, 20, 32, 0].map(n => n * sourceScale));
    const note = await measure('note', 'first', 'position');
    close(note.raw, [0, 8, 0].map(n => n * sourceScale));
    assert.equal((await call('geometry', { ...select('line', 'first'), query: 'area' })).error, 'UNSUPPORTED_QUERY');
    assert.equal((await call('geometry', { ...select('circle', 'first'), query: 'length' })).error, 'UNSUPPORTED_QUERY');
  }
  for (const [name, reason] of [['unitless', 'unitless'], ['missing', 'missing'], ['conflict', 'conflicting']]) {
    const file = index.fileMap.files.find(f => f.relativePath === name + '.dxf')!;
    const result = await call('geometry', { fileId: file.id, entity: entity(handles[name], 'line', 'first'), query: 'length' });
    const value = JSON.parse(result.items[0].text);
    assert.equal(value.status, 'unresolved');
    assert.equal(value.units.status, reason);
    assert.equal(value.normalized, undefined);
    close([value.raw], [30]);
  }
});

test('pinned development DXF retains the independently inspected first text handle', {
  skip: process.env.ENGINEER_PLE_ROOT ? false : 'Set ENGINEER_PLE_ROOT for the pinned development regression.',
}, async t => {
  const { dxf } = JSON.parse(fs.readFileSync('refs/comp/phase1/fixtures.json', 'utf8'));
  const { development } = JSON.parse(fs.readFileSync('refs/comp/phase1/split.json', 'utf8'));
  assert.ok(development.includes(dxf.path.split('/')[1]));
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  const bytes = fs.readFileSync(path.join(process.env.ENGINEER_PLE_ROOT!, dxf.path));
  const expectedHash = 'c49eb8b4957824af153a60d6ae0a3be14194d3fdd26f361d0b62f4832323d0e5';
  assert.equal(digest(bytes), expectedHash);
  write(root, path.basename(dxf.path), bytes);
  const run = path.join(directory, 'run');
  cli('setup', root, run, write(directory, 'task.txt', ''));
  const index = openEngineer(run);
  const [file] = index.fileMap.files;
  assert.equal(file.sha256, expectedHash);
  const { call } = reader(t, index);
  const result = await call('read', { fileId: file.id, entity: 'dxf:35' });
  assert.equal(result.items[0].locator.type, 'TEXT');
  assert.equal(result.items[0].locator.layer, 'LABELS');
  assert.equal(result.items[0].text.length, 30);
  const position = await call('geometry', { fileId: file.id, entity: 'dxf:35', query: 'position' });
  const data = JSON.parse(position.items[0].text);
  close(data.raw, [1122, 730, 0]);
  assert.equal(data.units.evidence[0].code, 2);
});

test('DXF responses reconstruct oversized and multi-record selections without changing the run snapshot', async t => {
  const { directory, generated, handles: { inch } } = fixture(t);
  const bytes = fs.readFileSync(path.join(generated, 'inch.dxf'));
  const roots = ['first', 'second'].map(name => path.join(directory, name));
  const model = new Proxy({}, { get() { throw Error('Setup invoked a model'); } });
  const names = Array.from({ length: 60 }, (_, i) => `drawing-${i}.txt`);
  for (const name of names) write(roots[0], name, 'same text');
  write(roots[0], 'drawing.dxf', bytes);
  const index = await setupEngineer({ root: roots[0], runDir: path.join(directory, 'run'), task: '', model } as Parameters<typeof setupEngineer>[0]);
  const prefix = index.promptPrefix;
  write(roots[1], 'drawing.dxf', bytes);
  for (const name of names.toReversed()) write(roots[1], name, 'same text');
  fs.utimesSync(path.join(roots[1], 'drawing.dxf'), new Date(0), new Date(0));
  const equivalent = await setupEngineer({ root: roots[1], runDir: path.join(directory, 'equivalent'), task: '' });
  assert.equal(equivalent.promptPrefix, prefix);
  const file = index.fileMap.files.find(f => f.relativePath === 'drawing.dxf')!;
  assert.equal(file.sha256, digest(bytes));
  const { call, all } = reader(t, index);
  const read = { fileId: file.id, entity: entity(inch, 'long') };
  const oversized = await call('read', read);
  assert.ok(oversized.continuation);
  const pieces = await all('read', read);
  let position = 0;
  for (const piece of pieces) {
    assert.equal(piece.offset, position);
    assert.equal(piece.locator.selector, read.entity);
    position += piece.text.length;
  }
  assert.equal(pieces.map(piece => piece.text).join(''), Array.from({ length: 2500 }, (_, i) => `segment-${String(i).padStart(4, '0')}`).join(' '));
  const search = { query: 'Repeated record' };
  const first = await call('search', search);
  const hits = await all('search', search);
  assert.ok(first.continuation);
  assert.equal(hits.length, 160);
  assert.ok(hits.every((hit, i) => i === 0 || hit.record > hits[i - 1].record));
  const map = await all('map', {});
  assert.ok((await call('map', {})).continuation);
  assert.equal(map.map(item => item.text).join(''), prefix);
  const run = path.join(directory, 'run');
  assert.equal(cli('map', run, '--budget', '3000'), (await call('map', {})).raw);
  assert.equal(cli('read', run, file.id, '--entity', read.entity, '--continue', oversized.continuation),
    (await call('read', { ...read, continuation: oversized.continuation })).raw);
  assert.equal((await call('read', { ...read, continuation: 'invalid' })).error, 'INVALID_POINTER');
  assert.equal((await call('read', { ...read, entity: entity(inch, 'paragraph'), continuation: oversized.continuation })).error, 'STALE_POINTER');
  assert.equal((await call('search', { query: 'Circuit reference', continuation: first.continuation })).error, 'STALE_POINTER');
  const geometry = { fileId: file.id, entity: entity(inch, 'line', 'first'), query: 'bounds', budget: 128 };
  const geometryPage = await call('geometry', geometry);
  assert.ok(geometryPage.continuation);
  assert.equal((await call('geometry', { ...geometry, query: 'length', continuation: geometryPage.continuation })).error, 'STALE_POINTER');
  assert.equal((await all('geometry', geometry)).map(piece => piece.text).join(''),
    (await call('geometry', { ...geometry, budget: 3000 })).items[0].text);
  assert.equal((await reader(t, equivalent).call('read', { ...read, continuation: oversized.continuation })).raw,
    (await call('read', { ...read, continuation: oversized.continuation })).raw);
  write(roots[1], names[0], 'changed');
  const changed = await setupEngineer({ root: roots[1], runDir: path.join(directory, 'changed'), task: '' });
  assert.equal((await reader(t, changed).call('read', { ...read, continuation: oversized.continuation })).error, 'STALE_POINTER');
  assert.equal(openEngineer(run).promptPrefix, prefix);
});
