import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { openEngineer, setupEngineer } from '../src/core/engineer/index.js';
import { solidIfc } from './fixtures/engineer-ifc.js';
import { cli, digest, reader, workspace, write } from './fixtures/engineer-reader.js';

function close(actual: number[], expected: number[], tolerance = 1e-8) {
  assert.equal(actual.length, expected.length);
  for (const [i, value] of actual.entries()) assert.ok(Math.abs(value - expected[i]) <= tolerance, `${value} != ${expected[i]}`);
}

function input(t: TestContext, files: Record<string, string | Buffer>) {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  for (const [name, bytes] of Object.entries(files)) write(root, name, bytes);
  return { directory, root, run: path.join(directory, 'run'), task: write(directory, 'task.txt', '') };
}

test('IFC local chain, stable identity, properties and declared quantities survive CLI and tool reads', async t => {
  const { root, run, task } = input(t, { 'example.ifc': solidIfc() });
  assert.equal(JSON.parse(cli('setup', root, run, task)).files, 1);
  const index = openEngineer(run);
  const prefix = cli('map', run);
  const [file] = index.fileMap.files;
  assert.equal(file.status, 'partial');
  assert.equal(file.sha256, digest(solidIfc()));
  const { call, all } = reader(t, index);
  const hits = await all('search', { query: 'Repeat beam' });
  assert.deepEqual(hits.map(hit => hit.locator.selector), ['ifc:30', 'ifc:34']);
  assert.equal(hits[0].locator.type, 'IfcBeam');
  assert.equal(hits[0].locator.globalId, '0000000000000000000030');
  const first = await call('read', { fileId: file.id, entity: hits[0].locator.selector });
  const other = await call('read', { fileId: file.id, entity: hits[1].locator.selector });
  assert.equal(cli('read', run, file.id, '--entity', 'ifc:30'), first.raw);
  assert.equal(cli('search', run, 'Repeat beam'), (await call('search', { query: 'Repeat beam' })).raw);
  assert.deepEqual(first.items[0].locator, hits[0].locator);
  assert.throws(() => assert.deepEqual(other.items[0].locator, hits[0].locator), /Expected values/);
  const summary = JSON.parse(first.items.find((r: { kind: string }) => r.kind === 'anchor').text);
  assert.deepEqual(summary.spatialPath.map((node: { name: string }) => node.name), ['Project', 'Site', 'Building', 'Level 2']);
  assert.deepEqual(summary.placementStepIds, [25, 18, 16, 12]);
  close(summary.worldPlacement.flat(), [-1, 0, 0, 5, 0, -1, 0, 25, 0, 0, 1, 38, 0, 0, 0, 1]);
  assert.equal(file.bim?.spatial.find(node => node.stepId === 19)?.parent, 17);
  for (const [term, source, relation, kind] of [['S355', 36, 38, 'property'], ['25.0', 39, 41, 'quantity'], ['Steel S355', 42, 43, 'material']]) {
    const field = first.items.find((item: { locator: { sourceStepId?: number } }) => item.locator.sourceStepId === source);
    assert.equal(field.text, term);
    assert.equal(field.locator.relationshipStepId, relation);
    assert.equal(field.locator.field, kind);
    if (kind === 'quantity') assert.equal(field.locator.unitStepId, 7);
  }
  assert.equal((await call('map', {})).raw, cli('map', run, '--budget', '3000'));
  assert.equal(openEngineer(run).promptPrefix, prefix);
});

test('BIM and mesh pagination survives reopening and independent byte-identical snapshots', async t => {
  const note = Array.from({ length: 1700 }, (_, i) => `weld-${String(i).padStart(4, '0')}`).join(' ');
  const modelText = solidIfc().replace("IFCLABEL('S355')", `IFCTEXT('${note}')`);
  const meshText = mesh(true);
  const { directory, root, run, task } = input(t, { 'example.ifc': modelText, 'cloud.ply': meshText });
  const model = new Proxy({}, { get() { throw Error('Setup invoked a model'); } });
  const index = await setupEngineer({ root, runDir: run, task: '', model } as Parameters<typeof setupEngineer>[0]);
  const prefix = index.promptPrefix;
  const [cloud, file] = index.fileMap.files;
  assert.equal(file.sha256, digest(modelText));
  assert.equal(cloud.sha256, digest(meshText));
  const secondRoot = path.join(directory, 'second');
  write(secondRoot, 'cloud.ply', meshText);
  write(secondRoot, 'example.ifc', modelText);
  fs.utimesSync(path.join(secondRoot, 'example.ifc'), new Date(0), new Date(0));
  const secondRun = path.join(directory, 'second-run');
  cli('setup', secondRoot, secondRun, task);
  assert.equal(cli('map', secondRun), prefix);
  const { call, all } = reader(t, openEngineer(run));
  const selection = { fileId: file.id, entity: 'ifc:30' };
  const first = await call('read', selection);
  assert.ok(first.continuation);
  const items = await all('read', selection);
  const pieces = items.filter(item => item.locator.sourceStepId === 36);
  let offset = 0;
  for (const piece of pieces) {
    assert.equal(piece.offset, offset);
    offset += piece.text.length;
  }
  assert.equal(pieces.map(item => item.text).join(''), note);
  assert.deepEqual(items, await reader(t, openEngineer(secondRun)).all('read', selection));
  assert.equal((await call('read', { ...selection, continuation: 'invalid' })).error, 'INVALID_POINTER');
  assert.equal((await call('read', { ...selection, entity: 'ifc:34', continuation: first.continuation })).error, 'STALE_POINTER');
  const search = { query: 'weld-' };
  const hits = await all('search', search);
  const firstSearch = await call('search', search);
  assert.ok(firstSearch.continuation);
  assert.equal(hits.length, 1700);
  assert.ok(hits.every((item, i) => item.text === 'weld-' && item.offset === i * 10));
  assert.equal((await call('search', { query: 'Repeat beam', continuation: firstSearch.continuation })).error, 'STALE_POINTER');
  const changedRoot = path.join(directory, 'changed');
  write(changedRoot, 'example.ifc', modelText.replace(",'Repeat beam'", ",'Updated beam'"));
  write(changedRoot, 'cloud.ply', meshText);
  const changed = await setupEngineer({ root: changedRoot, runDir: path.join(directory, 'changed-run'), task: '' });
  assert.equal((await reader(t, changed).call('read', { ...selection, continuation: first.continuation })).error, 'STALE_POINTER');
  const query = { fileId: cloud.id, entity: 'ply:mesh', query: 'bounds' };
  assert.equal((await call('geometry', query)).raw, cli('geometry', run, cloud.id, 'bounds', 'ply:mesh'));
  assert.equal(openEngineer(run).promptPrefix, prefix);
});

test('IFC world bounds and computed solid volume use the full placement chain and project units', async t => {
  const { root, run } = input(t, {
    'm.ifc': solidIfc(), 'mm.ifc': solidIfc(1000), 'missing.ifc': solidIfc(1, '$', false), 'corrupt.ifc': 'corrupt IFC',
    'skew.ifc': solidIfc().replace('IFCDIRECTION((0.,1.,0.))', 'IFCDIRECTION((0.,1.,1.))'),
  });
  const index = await setupEngineer({ root, runDir: run, task: '' });
  const { call } = reader(t, index);
  assert.equal(index.fileMap.files.find(file => file.relativePath === 'corrupt.ifc')?.status, 'failed');
  for (const [name, scale] of [['m.ifc', 1], ['mm.ifc', 1000]] as const) {
    const { id: fileId } = index.fileMap.files.find(file => file.relativePath === name)!;
    async function query(entity: string, operation: string) {
      const page = await call('geometry', { fileId, entity, query: operation });
      assert.equal(cli('geometry', run, fileId, operation, entity), page.raw);
      assert.equal(page.items[0].locator.selector, entity);
      return JSON.parse(page.items[0].text);
    }
    const first = await query('ifc:30', 'bounds');
    assert.equal(first.status, 'resolved');
    close([...first.normalized.min, ...first.normalized.max], [4, 23, 38, 6, 27, 41]);
    close([...first.raw.min, ...first.raw.max], [4, 23, 38, 6, 27, 41].map(n => n * scale));
    const second = await query('ifc:34', 'bounds');
    close([...second.normalized.min, ...second.normalized.max], [4, 27, 38, 6, 31, 41]);
    const volume = await query('ifc:30', 'volume');
    assert.equal(volume.normalizedUnit, 'm³');
    close([volume.normalized], [24]);
    close([volume.raw / scale ** 3], [24]);
    for (const step of [45, 48, 51]) {
      const invalid = await query('ifc:' + step, 'bounds');
      assert.equal(invalid.status, 'unresolved');
      assert.ok(invalid.diagnostic);
    }
    assert.equal((await call('geometry', { fileId, entity: 'ifc:48', query: 'length' })).error, 'UNSUPPORTED_QUERY');
    assert.equal((await call('geometry', { fileId, entity: 'ifc:30', query: 'clash' })).error, 'UNSUPPORTED_QUERY');
  }
  const missing = index.fileMap.files.find(file => file.relativePath === 'missing.ifc')!;
  const measurement = JSON.parse((await call('geometry', { fileId: missing.id, entity: 'ifc:30', query: 'bounds' })).items[0].text);
  assert.equal(measurement.units.status, 'missing');
  assert.equal(measurement.status, 'unresolved');
  assert.equal(measurement.normalized, undefined);
  const skew = index.fileMap.files.find(file => file.relativePath === 'skew.ifc')!;
  const skewBounds = JSON.parse((await call('geometry', { fileId: skew.id, entity: 'ifc:30', query: 'bounds' })).items[0].text);
  assert.equal(skewBounds.status, 'resolved');
  close([...skewBounds.normalized.min, ...skewBounds.normalized.max], [4, 23, 38, 6, 27, 41]);
});

function mesh(ascii: boolean) {
  const header = Buffer.from(`ply\nformat ${ascii ? 'ascii' : 'binary_little_endian'} 1.0\nelement vertex 3\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n`);
  const points = [-1, 2, 3, 4, 2, 3, -1, 8, 5];
  if (ascii) return Buffer.concat([header, Buffer.from('-1 2 3\n4 2 3\n-1 8 5\n3 0 1 2\n')]);
  const data = Buffer.alloc(49);
  points.forEach((value, index) => data.writeFloatLE(value, index * 4));
  data[36] = 3;
  [0, 1, 2].forEach((value, index) => data.writeInt32LE(value, 37 + index * 4));
  return Buffer.concat([header, data]);
}

test('PLY vertices, face indices and raw extents agree for supported encodings, and truncated bodies fail', async t => {
  const { root, run, task } = input(t, {
    'mesh-ascii.ply': mesh(true), 'mesh-binary.ply': mesh(false), 'truncated.ply': mesh(false).subarray(0, -1),
    'missing-face.ply': mesh(false).subarray(0, -13),
    'fractional-index.ply': mesh(true).toString().replace('3 0 1 2', '3 0 1.4 2'),
    'invalid-face-count.ply': mesh(true).toString().replace('3 0 1 2', '4 0 1 2'),
    'model.FCStd': 'unsupported', 'model.step': 'unsupported',
  });
  cli('setup', root, run, task);
  const index = openEngineer(run);
  const { call } = reader(t, index);
  for (const file of index.fileMap.files) {
    if (['truncated.ply', 'missing-face.ply', 'fractional-index.ply', 'invalid-face-count.ply'].includes(file.relativePath)) {
      assert.equal(file.status, 'failed');
      assert.ok(file.diagnostics[0].locator);
      continue;
    }
    if (!file.relativePath.endsWith('.ply')) {
      assert.equal(file.status, 'unsupported');
      assert.match(file.diagnostics[0].message, /export/i);
      continue;
    }
    assert.equal(file.status, 'extracted');
    assert.equal(file.mesh?.vertexCount, 3);
    assert.equal(file.mesh?.faceCount, 1);
    assert.equal(file.mesh.units.status, 'missing');
    for (const [entity, expected] of [['ply:vertex:0', [[-1, 2, 3], [4, 2, 3], [-1, 8, 5]]], ['ply:face:0', [[0, 1, 2]]]]) {
      const record = await call('read', { fileId: file.id, entity });
      assert.deepEqual(JSON.parse(record.items[0].text), expected);
      assert.equal(cli('read', run, file.id, '--entity', entity as string), record.raw);
    }
    const result = await call('geometry', { fileId: file.id, entity: 'ply:mesh', query: 'bounds' });
    const data = JSON.parse(result.items[0].text);
    assert.deepEqual(data.raw, { min: [-1, 2, 3], max: [4, 8, 5] });
    assert.equal(data.status, 'unresolved');
    assert.equal(data.normalized, undefined);
  }
});

for (const kind of ['ifc', 'ply'] as const) {
  test(`pinned development ${kind.toUpperCase()} through the shipped reader`, {
    skip: process.env.ENGINEER_PLE_ROOT ? false : 'Set ENGINEER_PLE_ROOT for the pinned development regression.',
  }, async t => {
    const candidate = JSON.parse(fs.readFileSync('refs/comp/phase1/fixtures.json', 'utf8'))[kind];
    const { development } = JSON.parse(fs.readFileSync('refs/comp/phase1/split.json', 'utf8'));
    assert.ok(development.includes(candidate.path.split('/')[1]));
    const bytes = fs.readFileSync(path.join(process.env.ENGINEER_PLE_ROOT!, candidate.path));
    const expected = kind === 'ifc' ? '73f50c8fac0a8fb38a7aceb87fd6046bb0856313c16c37f3cd365c7eccf678cd'
      : 'bc7ff72593e61aa246301bc91eecce7990dfdd2c1fe2298dac92d022badf123b';
    assert.equal(digest(bytes), expected);
    const { root, run, task } = input(t, { [path.basename(candidate.path)]: bytes });
    cli('setup', root, run, task);
    const index = openEngineer(run);
    const [file] = index.fileMap.files;
    assert.equal(file.sha256, expected);
    const { all, call } = reader(t, index);
    if (kind === 'ifc') {
      const element = (await call('read', { fileId: file.id, entity: 'ifc:111' })).items[0];
      assert.equal(element.locator.type, 'IfcSlab');
      assert.equal(digest(element.locator.globalId), 'd083d54b91dc9baed10202f73bc9ef895a4a50d7c9cb4c71b828faa4afe06906');
      const bounds = JSON.parse((await call('geometry', { fileId: file.id, entity: 'ifc:111', query: 'bounds' })).items[0].text);
      assert.equal(bounds.status, 'resolved');
    } else {
      assert.equal(file.mesh?.vertexCount, 313102);
      assert.equal(file.mesh?.faceCount, 0);
      const result = await all('read', { fileId: file.id, entity: 'ply:vertex:0' });
      assert.equal(digest(JSON.stringify(JSON.parse(result.map(chunk => chunk.text).join(''))[0])),
        'f6b247aed4a977b1eec3f54245596b72325057addcaddc622b08f9e590a5eba8');
    }
  });
}
