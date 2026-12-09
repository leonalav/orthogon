import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { openEngineer, setupEngineer } from '../src/core/engineer/index.js';
import { createEngineerTools } from '../src/core/engineer/tools.js';
import type { ToolExecutionContext } from '../src/core/tools/types.js';
import { cli, digest, write, workspace } from './fixtures/engineer-reader.js';
import { engineerPdf } from './fixtures/engineer-pdf.js';
import { createPdfAdapter } from '../src/core/engineer/pdf.js';

function decidingPdf(): Buffer {
  const pages = ['Requirement: cover all surfaces.', ...Array.from({ length: 32 }, (_, i) => `Specification page ${i + 2}.`), 'Exception: leave access openings clear.'];
  const objects = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Count ${pages.length} /Kids [${pages.map((_, i) => `${4 + i * 2} 0 R`).join(' ')}] /MediaBox [0 0 300 300] >>`, '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'];
  for (const [i, wording] of pages.entries()) {
    const content = `BT /F1 12 Tf 20 250 Td (${wording}) Tj ET`;
    objects.push(`<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 3 0 R >> >> /Contents ${5 + i * 2} 0 R >>`, `<< /Length ${content.length} >>\nstream\n${content}\nendstream`);
  }
  let contents = '%PDF-1.7\n';
  const offsets = ['0000000000 65535 f \n'];
  for (const [index, object] of objects.entries()) {
    offsets.push(`${String(contents.length).padStart(10, '0')} 00000 n \n`);
    contents += `${index + 1} 0 obj\n${object}\nendobj\n`;
  }
  return Buffer.from(contents + `xref\n0 ${offsets.length}\n${offsets.join('')}trailer\n<< /Root 1 0 R /Size ${offsets.length} >>\nstartxref\n${contents.length}\n%%EOF\n`);
}
import { getEncoding } from 'js-tiktoken';

test('governing read coverage persists each returned character range through continuation and reopening', async t => {
  const root = workspace(t);
  const input = path.join(root, 'input');
  const text = 'Requirement: cover all surfaces.\n' + 'Long specification sentence. '.repeat(1800) + '\nException: leave access openings clear.';
  write(input, 'spec.txt', text);
  const runDir = path.join(root, 'run');
  let index = await setupEngineer({ root: input, runDir, task: 'Read requirements.' });
  const fileId = index.fileMap.files[0].id;
  const prefix = index.promptPrefix;
  const call = async (name: string, input: Record<string, unknown>) => {
    const tool = createEngineerTools(index).find(tool => tool.name === 'engineer_' + name);
    assert.ok(tool, 'missing model tool: ' + name);
    const result = await tool.execute(input, {} as ToolExecutionContext);
    assert.equal(result.isError, undefined, result.output);
    assert.ok(getEncoding('cl100k_base').encode(result.output, [], []).length <= 3000);
    return JSON.parse(result.output);
  };
  await call('governing', { fileId, reason: 'Contains requirements and exceptions.' });
  let response = await call('read', { fileId });
  assert.ok(response.continuation);
  index = openEngineer(runDir);
  const initial = await index.evidenceRecords('coverage');
  assert.equal(initial[0].status, 'incomplete');
  assert.ok(initial[0].unread.some((record: any) => record.record === 2));
  while (response.continuation) response = await call('read', { fileId, continuation: response.continuation });
  const final = await openEngineer(runDir).evidenceRecords('coverage');
  assert.equal(final[0].status, 'complete');
  assert.deepEqual(final[0].unread, []);
  assert.equal(openEngineer(runDir).promptPrefix, prefix);
});

test('facts resolve the precise record, locator, quote, source hash and original units', async t => {
  const root = workspace(t);
  const bytes = 'Use 20 mm.\nUse 20 mm.\nUse 30.';
  write(path.join(root, 'input'), 'spec.txt', bytes);
  const runDir = path.join(root, 'run');
  const index = await setupEngineer({ root: path.join(root, 'input'), runDir, task: '' });
  const fileId = index.fileMap.files[0].id;
  const citation = { fileId, sha256: digest(bytes), record: 0, offset: 0,
    locator: { line: 1, startColumn: 1, endColumn: 11 }, quote: 'Use 20 mm.', quantity: { value: '20', unit: 'mm' } };
  const fact = await index.saveFact(citation);
  assert.equal(fact.status, 'verified');
  assert.deepEqual(fact.normalized, { value: 0.02, unit: 'm', dimension: 'length' });
  assert.equal((await index.saveFact(citation)).id, fact.id);
  for (const wrong of [
    { ...citation, record: 1 }, { ...citation, offset: 1 }, { ...citation, quote: 'Use 21 mm.' },
    { ...citation, sha256: digest('stale') }, { ...citation, quantity: { value: '20', unit: '' } },
  ]) assert.equal((await index.saveFact(wrong)).status, 'unresolved');
  const facts = await openEngineer(runDir).evidenceRecords('facts');
  assert.equal(facts.find(item => item.id === fact.id)?.status, 'verified');
  assert.equal(facts.length, 6);
  assert.ok(fs.existsSync(path.join(runDir, 'evidence')));
});

test('an independent omissions pass amends only the affected rule and retains provenance', async t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  write(root, 'Spec Rev A.txt', 'A: depth 20 mm.\nB: leave access clear.');
  write(root, 'Spec Rev B.txt', 'Replace only clause A: depth 30 mm.\nException: omit the cover at access openings.');
  const runDir = path.join(directory, 'run');
  const index = await setupEngineer({ root, runDir, task: 'Prepare a cover.' });
  const [original, addendum] = index.fileMap.files;
  const factAt = async (fileId: string, query: string) => {
    const found = JSON.parse(index.search({ query })).items.find((hit: any) => hit.fileId === fileId);
    return index.saveFact({ fileId, sha256: index.fileMap.files.find(file => file.id === fileId)!.sha256!,
      record: found.record, offset: found.offset, locator: found.locator, quote: found.text });
  };
  const invocations: string[] = [];
  await index.readAndReview(async ({ stage, prompt, effort, prefix }) => {
    invocations.push(stage);
    assert.equal(prefix, index.promptPrefix);
    if (stage === 'read') {
      assert.equal(effort, 'deep');
      assert.match(prompt, /Read the files.*exception/is);
      for (const fileId of [original.id, addendum.id]) { index.governing(fileId, 'Relevant clauses'); index.read({ fileId }); }
      const a = await factAt(original.id, 'A: depth 20 mm.');
      const replacement = await factAt(addendum.id, 'Replace only clause A: depth 30 mm.');
      const b = await factAt(original.id, 'B: leave access clear.');
      await index.saveRule({ id: 'A', requirement: 'Depth 30 mm', factIds: [replacement.id], classification: 'must-pass',
        checkMethod: 'recalculate', reason: 'Initial', precedence: { status: 'resolved', rationale: 'Clause A only is replaced', factIds: [a.id, replacement.id] } });
      await index.saveRule({ id: 'B', requirement: 'Leave access clear', factIds: [b.id], classification: 'must-pass',
        checkMethod: 'read-through', reason: 'Initial', precedence: { status: 'resolved', rationale: 'The replacement is explicitly limited to clause A, leaving B active', factIds: [b.id, replacement.id] } });
      await index.saveRule({ id: 'optional-review', requirement: 'Review access documentation for clarity', factIds: [b.id], classification: 'nice-to-have',
        checkMethod: 'read-through', reason: 'Documentation preference' });
    } else {
      assert.match(prompt, /missing|omission/i);
      const exception = await factAt(addendum.id, 'Exception: omit the cover at access openings.');
      const before = (await index.evidenceRecords('rules')).find(rule => rule.id === 'B')!;
      await index.saveRule({ id: 'B', requirement: 'Leave access clear and omit cover at openings',
        factIds: [before.evidence[0], exception.id], classification: 'must-pass', checkMethod: 'read-through', reason: 'Omissions pass found exception' });
      await index.saveRule({ id: 'C', requirement: 'Unknown conflict', factIds: ['missing'], classification: 'must-pass', checkMethod: '', reason: 'Unclear',
        precedence: { status: 'unresolved', rationale: 'No clear winner', factIds: [] } });
    }
  });
  assert.deepEqual(invocations, ['read', 'omissions']);
  const rules = await openEngineer(runDir).evidenceRecords('rules');
  assert.equal(rules.find(rule => rule.id === 'A')?.status, 'unchecked');
  assert.equal(rules.find(rule => rule.id === 'B')?.history.length, 2);
  assert.equal(rules.find(rule => rule.id === 'optional-review')?.classification, 'nice-to-have');
  assert.equal(rules.find(rule => rule.id === 'A')?.classification, 'must-pass');
  assert.equal(rules.find(rule => rule.id === 'C')?.status, 'unresolved');
  const response = JSON.parse(cli('evidence', runDir, 'rules'));
  assert.equal(response.items.length, 4);
});

test('visual citations remain unresolved until the same crop independently agrees, and conflict reopens a rule', async t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  write(root, 'Drawing.pdf', engineerPdf());
  const runDir = path.join(directory, 'run');
  const index = await setupEngineer({ root, runDir, task: '' });
  const file = index.fileMap.files[0];
  const crop = await index.render({ fileId: file.id, page: 2, box: [40, 40, 100, 100] });
  const another = await index.render({ fileId: file.id, page: 2, box: [100, 40, 160, 100] });
  const reply = (value: string) => ({ model: 'stub', request: async () => ({ text: JSON.stringify({ observations: [{ text: `${value} mm`, value, units: 'mm', box: [1, 1, 10, 10] }] }) }) });
  const question = 'Dimension?';
  const initial = await index.inspect(crop.cropId, question, reply('20'));
  const fact = await index.saveFact({ fileId: file.id, sha256: file.sha256!, visualId: initial.id, cropId: crop.cropId,
    locator: initial.observations[0].locator, quote: '20 mm', quantity: { value: '20', unit: 'mm' } });
  assert.equal(fact.status, 'unresolved');
  await index.saveRule({ id: 'drawing', requirement: '20 mm', factIds: [fact.id], classification: 'must-pass', checkMethod: 'recalculate', reason: 'Initial' });
  await assert.rejects(index.inspect(another.cropId, question, reply('20'), initial.id), /original crop/);
  await index.inspect(crop.cropId, question, undefined, initial.id);
  assert.equal((await index.evidenceRecords('rules'))[0].status, 'unresolved');
  await index.inspect(crop.cropId, question, reply('20'), initial.id);
  assert.equal((await openEngineer(runDir).evidenceRecords('rules'))[0].status, 'unchecked');
  await index.inspect(crop.cropId, question, reply('21'), initial.id);
  assert.equal((await openEngineer(runDir).evidenceRecords('rules'))[0].status, 'unresolved');
});

test('a failed PDF page and unread visual regions remain separate from text coverage', async t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  write(root, 'Drawing.pdf', engineerPdf());
  const runDir = path.join(directory, 'run');
  const index = await setupEngineer({ root, runDir, task: '', adapters: { '.pdf': createPdfAdapter({ faultPage: 2 }) } });
  const file = index.fileMap.files[0];
  index.governing(file.id, 'Governing drawing');
  const first = JSON.parse(index.read({ fileId: file.id, pages: [1, 5], budget: 180 }));
  assert.ok(first.continuation);
  const reopened = openEngineer(runDir);
  const initial = (await reopened.evidenceRecords('coverage'))[0];
  assert.ok(initial.unread.length);
  assert.ok(initial.failed.some((item: any) => item.locator.page === 2));
  assert.ok(initial.visual.some((item: any) => item.locator.page === 3 && item.status === 'unresolved'));
  let continuation = first.continuation;
  while (continuation) continuation = JSON.parse(reopened.read({ fileId: file.id, pages: [1, 5], budget: 180, continuation })).continuation;
  const final = (await reopened.evidenceRecords('coverage'))[0];
  assert.equal(final.status, 'incomplete');
  assert.deepEqual(final.unread, []);
});

test('a multi-page deciding specification records the first and final requirements only as pages are actually read', async t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  write(root, 'Deciding.pdf', decidingPdf());
  const runDir = path.join(directory, 'run');
  const index = await setupEngineer({ root, runDir, task: '' });
  const file = index.fileMap.files[0];
  assert.equal(file.pageCount, 34);
  index.governing(file.id, 'Spec governs all surfaces');
  const first = JSON.parse(index.read({ fileId: file.id, pages: [1, 34], budget: 400 }));
  assert.ok(first.items.some((item: any) => item.locator.page === 1 && item.text.includes('Requirement: cover all surfaces.')));
  assert.ok(first.continuation);
  const reopened = openEngineer(runDir);
  assert.ok((await reopened.evidenceRecords('coverage'))[0].unread.some((item: any) => item.locator.page === 34));
  let continuation = first.continuation;
  const all = [...first.items];
  while (continuation) {
    const next = JSON.parse(reopened.read({ fileId: file.id, pages: [1, 34], budget: 400, continuation }));
    all.push(...next.items);
    continuation = next.continuation;
  }
  assert.ok(all.some(item => item.locator.page === 34 && item.text.includes('Exception: leave access openings clear.')));
  const coverage = (await reopened.evidenceRecords('coverage'))[0];
  assert.equal(coverage.status, 'complete');
  assert.deepEqual(coverage.unread, []);
  assert.deepEqual([...new Set(coverage.covered.map((item: any) => item.locator.page))].sort((a: any, b: any) => a - b), Array.from({ length: 34 }, (_, i) => i + 1));
});

test('evidence tool paginates oversized records without changing the cached file map', async t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  const source = 'Exact requirement.\n' + 'Different requirement. '.repeat(2500);
  write(root, 'spec.txt', source);
  const runDir = path.join(directory, 'run');
  let index = await setupEngineer({ root, runDir, task: '' });
  const [file] = index.fileMap.files;
  const prefix = index.promptPrefix;
  index.governing(file.id, 'Specification');
  const quote = source.split('\n')[1];
  const oversized = await index.saveFact({ fileId: file.id, sha256: digest(source), quote, locator: { line: 2, startColumn: 1, endColumn: quote.length + 1 }, offset: 0, record: 1 });
  await index.saveFact({ fileId: file.id, sha256: digest(source), quote: 'Exact requirement.', locator: { line: 1, startColumn: 1, endColumn: 19 }, offset: 0, record: 0 });
  assert.equal(oversized.status, 'verified');
  await index.saveRule({ id: 'A', requirement: quote, factIds: [oversized.id], classification: 'must-pass', checkMethod: 'read-through', reason: 'Initial' });
  const encoder = getEncoding('cl100k_base');
  for (const kind of ['facts', 'rules', 'coverage'] as const) {
    const expected = await index.evidenceRecords(kind);
    const chunks: string[] = [];
    const pointers = new Set<string>();
    const tool = () => createEngineerTools(index).find(tool => tool.name === 'engineer_evidence')!;
    let continuation: string | undefined;
    do {
      const result = await tool().execute({ kind, continuation }, {} as ToolExecutionContext);
      assert.ok(encoder.encode(result.output, [], []).length <= 3000);
      const page = JSON.parse(result.output);
      assert.equal(page.error, undefined);
      for (const item of page.items) { assert.equal(chunks[item.record]?.length ?? 0, item.offset); chunks[item.record] = (chunks[item.record] ?? '') + item.text; }
      continuation = page.continuation;
      if (continuation) { assert.ok(!pointers.has(continuation)); pointers.add(continuation); index = openEngineer(runDir); }
    } while (continuation);
    assert.deepEqual(chunks, expected.map(value => JSON.stringify(value)));
    assert.equal(JSON.parse((await tool().execute({ kind, continuation: 'bad' }, {} as ToolExecutionContext)).output).error, 'INVALID_POINTER');
    if (kind === 'rules') {
      const pointer = pointers.values().next().value;
      assert.ok(pointer);
      await index.saveRule({ id: 'A', requirement: 'Revised', factIds: [oversized.id], classification: 'must-pass', checkMethod: 'read-through', reason: 'Amendment' });
      assert.equal(JSON.parse((await tool().execute({ kind, continuation: pointer }, {} as ToolExecutionContext)).output).error, 'STALE_POINTER');
    }
    assert.equal(index.promptPrefix, prefix);
  }
});

const ple = process.env.ENGINEER_PLE_ROOT;
test('pinned development PDF exact page citation verifies via compiled CLI', { skip: !ple && 'set ENGINEER_PLE_ROOT' }, t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  const runDir = path.join(directory, 'run');
  const source = fs.readFileSync(path.join(ple!, 'tasks/backfeed-energization-reply/environment/files/Equipment/Norstead_NPC-38_DNP3_Device_Profile.pdf'));
  const hash = '14d8463bc8191ca756de1bfb04b6522b5c83f588a3984c969b01248aadbe6109';
  assert.equal(digest(source), hash);
  write(root, 'Source.pdf', source);
  cli('setup', root, runDir, write(directory, 'task.txt', 'Read source.'));
  const [file] = JSON.parse(cli('map', runDir)).files;
  const hits = JSON.parse(cli('search', runDir, 'metering direction')).items;
  assert.equal(hits.length, 1);
  const hit = hits[0];
  assert.equal(hit.locator.page, 1);
  const input = { fileId: file.id, sha256: hash, locator: hit.locator, record: hit.record, offset: hit.offset, quote: hit.text };
  const saved = JSON.parse(cli('fact', runDir, write(directory, 'fact.json', JSON.stringify(input))));
  assert.equal(saved.status, 'verified');
  const persisted = JSON.parse(JSON.parse(cli('evidence', runDir, 'facts')).items[0].text);
  assert.equal(persisted.id, saved.id);
  assert.equal(persisted.sha256, hash);
  assert.equal(persisted.locator.page, 1);
  assert.equal(JSON.parse(cli('fact', runDir, write(directory, 'wrong.json', JSON.stringify({ ...input, locator: { ...hit.locator, page: 2 } })))).status, 'unresolved');
});

test('standalone image with missing Tesseract binary reaches complete coverage once swept and corroborated visually', async t => {
  const { PNG } = await import('pngjs');
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  const runDir = path.join(directory, 'run');
  fs.mkdirSync(root);
  const raster = new PNG({ width: 64, height: 64 });
  fs.writeFileSync(path.join(root, 'Drawing.png'), PNG.sync.write(raster));
  const index = await setupEngineer({
    root, runDir, task: 'Read drawing.',
    adapters: {
      '.png': async () => ({
        status: 'partial',
        image: { format: 'PNG', width: 64, height: 64 },
        diagnostics: [{ locator: { box: [0, 0, 64, 64] }, message: 'Install Tesseract with English data or set ENGINEER_TESSERACT.' }],
        records: [],
      }),
    },
  });
  const file = index.fileMap.files[0];
  index.governing(file.id, 'Governing PNG sheet');
  assert.equal((await index.evidenceRecords('coverage'))[0].status, 'incomplete');
  const vision = {
    model: 'z-ai/glm-5.3-flash',
    request: async () => ({
      text: JSON.stringify({ observations: [{ text: '460 mm', value: '460', units: 'mm', box: [2, 2, 20, 20] }] }),
    }),
  };
  await index.sweep(file.id, vision);
  // First sweep pass produces unresolved regions (needs corroboration)
  assert.equal((await index.evidenceRecords('coverage'))[0].status, 'incomplete');
  // Re-inspect the region to corroborate
  const evidenceId = ((await index.evidenceRecords('coverage'))[0].visual[0] as { evidenceId: string }).evidenceId;
  const ev = await index.visualEvidence(evidenceId);
  await index.inspect(ev.cropId, ev.question, vision, ev.id);
  const after = (await openEngineer(runDir).evidenceRecords('coverage'))[0];
  assert.equal(after.status, 'complete');
});
