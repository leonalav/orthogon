import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { openEngineer, setupEngineer } from '../src/core/engineer/index.js';
import { cli, digest, python, reader, workspace, write } from './fixtures/engineer-reader.js';

const doc = 'word/document.xml';
const sourceName = 'criteria.docx';

test('Word structure and exact citations survive search, targeted read and reopening', async t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  const source = write(root, sourceName, '');
  execFileSync(python, ['-B', 'tests/fixtures/engineer-docx.py', source]);
  const run = path.join(directory, 'run');
  cli('setup', root, run, write(directory, 'task.txt', 'Output path: result.txt'));
  const index = openEngineer(run);
  const [file] = index.fileMap.files;
  assert.equal(file.status, 'extracted');
  assert.deepEqual(file.outline, [{ title: 'Limits', level: 2, locator: { part: doc, paragraph: 1 } }]);
  assert.equal(cli('map', run), index.promptPrefix);
  const api = reader(t, index);
  const citations = [
    ['Body requires bronze.', { part: doc, paragraph: 2 }],
    ['Fit twin seals.', { part: doc, paragraph: 3, table: 1, row: 1, cell: 1 }],
    ['Box requires a drain.', { part: doc, paragraph: 6, textBox: 1 }],
    ['Header requires identification.', { part: 'word/header1.xml', paragraph: 1 }],
    ['Footer requires sign-off.', { part: 'word/footer1.xml', paragraph: 1 }],
  ] as const;
  for (const [quote, locator] of citations) {
    const search = await api.call('search', { query: quote });
    assert.equal(cli('search', run, quote), search.raw);
    const hit = search.items[0];
    assert.equal(hit.fileId, file.id);
    assert.equal(hit.text, quote);
    assert.deepEqual(hit.locator, locator);
    const targeted = await reader(t, openEngineer(run)).call('read', { fileId: file.id, record: hit.record });
    assert.equal(cli('read', run, file.id, '--record', String(hit.record)), targeted.raw);
    assert.deepEqual(targeted.items, [hit]);
    if (search.items.length > 1) {
      assert.equal(quote, 'Fit twin seals.');
      assert.deepEqual(search.items[1].locator, { part: doc, paragraph: 4, table: 1, row: 1, cell: 2 });
      assert.throws(() => assert.deepEqual(search.items[1].locator, locator));
    }
  }
  assert.equal(openEngineer(run).promptPrefix, index.promptPrefix);
});

test('Word historical text, edit metadata and comment anchors survive a broken optional part', async t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  const source = write(root, sourceName, '');
  execFileSync(python, ['-B', 'tests/fixtures/engineer-docx.py', source, 'broken']);
  write(root, 'bad.docx', 'corrupt ZIP');
  const index = await setupEngineer({ root, runDir: path.join(directory, 'run'), task: '' });
  const [corrupt, file] = index.fileMap.files;
  assert.equal(corrupt.status, 'failed');
  assert.match(corrupt.diagnostics[0].message, /Word package/);
  assert.equal(file.status, 'partial');
  assert.deepEqual(file.diagnostics[0].locator, { part: 'word/header2.xml' });
  const api = reader(t, index);
  const revisions = [
    ['Pressure 80 kPa', { id: '9', state: 'deleted', author: 'A. Reviewer', date: '2025-02-03T04:05:06Z', start: 9, end: 15 }],
    ['Pressure 95 kPa', { id: '10', state: 'inserted', author: 'B. Reviewer', date: '2025-02-04T04:05:06Z', start: 9, end: 15 }],
  ] as const;
  for (const [query, edit] of revisions) {
    const [hit] = await api.all('search', { query });
    assert.equal(hit.text, query);
    assert.deepEqual(hit.locator, { part: doc, paragraph: 7 });
    assert.deepEqual(hit.word.edits, [edit]);
    assert.equal(hit.word.version, edit.state === 'deleted' ? 'original' : 'revised');
  }
  const [comment] = await api.all('search', { query: 'Confirm with survey.' });
  assert.deepEqual(comment.locator, { part: 'word/comments.xml', paragraph: 1, comment: '7' });
  assert.deepEqual(comment.word.comment, {
    author: 'C. Reviewer', date: '2025-02-05T04:05:06Z',
    anchors: [{ part: doc, paragraph: 7, startColumn: 10, endColumn: 16 }],
  });
  const [anchor] = await api.all('search', { query: 'Pressure 95 kPa' });
  assert.equal(anchor.text.slice(9, 15), '95 kPa');
  const diagnostic = (await api.all('read', { fileId: file.id })).find(item => item.kind === 'diagnostic');
  assert.equal(diagnostic.kind, 'diagnostic');
  assert.deepEqual(diagnostic.locator, { part: 'word/header2.xml' });
  assert.equal((await api.all('search', { query: 'Header requires identification.' })).length, 1);
});

test('dense Word edits and a long comment anchor remain individually addressable under the default budget', async t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  const source = write(root, sourceName, '');
  execFileSync(python, ['-B', 'tests/fixtures/engineer-docx.py', source, 'broken', 'long']);
  const index = await setupEngineer({ root, runDir: path.join(directory, 'run'), task: '' });
  const [file] = index.fileMap.files;
  const api = reader(t, index);
  const hits = await api.all('search', { query: '🧰' });
  assert.equal(hits.length, 500);
  const items = await api.all('read', { fileId: file.id, record: hits[0].record });
  assert.equal(items.map(item => item.text).join(''), '🧰'.repeat(500));
  assert.deepEqual(items.flatMap(item => item.word.edits.map((edit: { start: number }) => edit.start)),
    Array.from({ length: 500 }, (_, index) => index * 2));
  const [comment] = await api.all('search', { query: 'Confirm with survey.' });
  const [first, last] = comment.word.comment.anchorRecords;
  assert.equal(last - first + 1, 182);
  const firstPage = await api.call('read', { fileId: file.id, records: [first, last] });
  assert.equal(cli('read', path.join(directory, 'run'), file.id, '--records', first + ':' + last), firstPage.raw);
  const anchors = await api.all('read', { fileId: file.id, records: [first, last] });
  assert.equal(anchors.length, 182);
  assert.deepEqual(anchors[0].locator, { part: doc, paragraph: 7, startColumn: 10, endColumn: 16 });
  assert.deepEqual(anchors.at(-1).locator, { part: 'word/header3.xml', paragraph: 182, startColumn: 1, endColumn: 1 });
});

test('an invalid compressed Word part reports its location and leaves the body available', async t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  const file = write(root, sourceName, '');
  execFileSync(python, ['-B', 'tests/fixtures/engineer-docx.py', file, 'deflate']);
  const index = await setupEngineer({ root, runDir: path.join(directory, 'run'), task: '' });
  assert.equal(index.fileMap.files[0].status, 'partial');
  assert.deepEqual(index.fileMap.files[0].diagnostics[0].locator, { part: 'word/header2.xml' });
  assert.equal((await reader(t, index).all('search', { query: 'Body requires bronze.' })).length, 1);
});

const original = 'Set the nominal level to 18 m.\r\nKeep the inspection interval at 30 days.';
const override = 'Set the nominal level to 20 m.';
const body = override + '\r\n\r\n> Set the nominal level to 18 m.\r\n> Keep the inspection interval at 30 days.';
const csv1 = 'id,setting\r\n1,first';
const csv2 = 'id,setting\r\n2,second';

function mail(id: string, date: string, headers: string, contents: string) {
  return ['From: =?UTF-8?Q?Ren=C3=A9?= <review@example.test>', 'Subject: =?UTF-8?Q?R=C3=A9vision?=',
    'Message-ID: <' + id + '@example.test>', 'Date: ' + date, 'MIME-Version: 1.0', headers, '', contents].join('\r\n');
}

test('MIME mixed text parts and an encoded attached email retain source boundaries and hashes', async t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  const date = 'Mon, 03 Feb 2025 10:25:00 -0500';
  const text = 'Content-Type: text/plain; charset=utf-8';
  const nested = mail('nested', date, text, 'Attached email clause.');
  const outer = mail('outer', date, 'Content-Type: multipart/mixed; boundary="mix"', [
    'Content-Type: multipart/alternative; boundary="alts"\r\n\r\n' +
      '--alts\r\nContent-Type: text/html\r\n\r\n<p>Alternative copy.</p>\r\n' +
      '--alts\r\n' + text + '\r\n\r\nFirst MIME clause.\r\n--alts--',
    text + '\r\n\r\nSecond MIME clause.',
    'Content-Type: message/rfc822\r\nContent-Disposition: attachment; filename="forward.eml"\r\n' +
      'Content-Transfer-Encoding: base64\r\n\r\n' + Buffer.from(nested).toString('base64'),
  ].map(part => '--mix\r\n' + part + '\r\n').join('') + '--mix--\r\n');
  write(root, 'outer.eml', outer);
  const index = await setupEngineer({ root, runDir: path.join(directory, 'run'), task: '' });
  const [outerFile, child] = index.fileMap.files;
  assert.equal(outerFile.status, 'extracted');
  assert.equal(child.sha256, digest(nested));
  assert.equal(child.attachment?.parentFileId, outerFile.id);
  const api = reader(t, index);
  assert.deepEqual((await api.all('read', { fileId: outerFile.id, lines: [1, 2] }))
    .map(item => [item.text, item.locator.line, item.locator.mimePart, item.locator.partLine]),
  [['First MIME clause.', 1, '1.1.2', undefined], ['Second MIME clause.', 2, '1.2', 1]]);
  assert.equal((await api.all('read', { fileId: child.id, lines: [1, 1] }))[0].text, 'Attached email clause.');
});

test('MIME threads, quoted evidence and same-named attachments resolve by parent and part', async t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  const baseDate = 'Mon, 03 Feb 2025 10:25:00 -0500';
  const nextDate = 'Tue, 04 Feb 2025 15:30:00 +0530';
  const text = 'Content-Type: text/plain; charset=utf-8';
  const attachment = (name: string, payload: string) => [
    'Content-Type: text/csv', 'Content-Disposition: attachment; ' + name,
    'Content-Transfer-Encoding: base64', '', payload,
  ].join('\r\n');
  const files = [
    ['base.eml', mail('base', baseDate, text, original)],
    ['later.eml', mail('later', nextDate, [
      'In-Reply-To: <base@example.test>', 'References: <base@example.test>',
      'Content-Type: multipart/mixed; boundary="mixed"',
    ].join('\r\n'), [
      text + '\r\n\r\n' + body,
      attachment("filename*=utf-8''r%C3%A9glage.csv", Buffer.from(csv1).toString('base64')),
      attachment("filename*=utf-8''r%C3%A9glage.csv", Buffer.from(csv2).toString('base64')),
      attachment('filename="../../escape.csv"', Buffer.from('x,y').toString('base64')),
      attachment('filename="broken.csv"', '!not-base64!'),
    ].map(part => '--mixed\r\n' + part + '\r\n').join('') + '--mixed--\r\n')],
    ['unrelated.eml', mail('unrelated', nextDate, text, 'Same subject only.')],
  ] as const;
  for (const [name, bytes] of files) write(root, name, bytes);
  const run = path.join(directory, 'run');
  const index = await setupEngineer({ root, runDir: run, task: '' });
  const [base, later, unrelated] = files.map(([name]) => index.fileMap.files.find(file => file.relativePath === name)!);
  assert.equal(later.status, 'partial');
  assert.deepEqual(later.diagnostics[0].locator, { mimePart: '1.5' });
  assert.equal(later.email!.subject, 'Révision');
  assert.equal(later.email!.from, 'René <review@example.test>');
  assert.equal(later.email!.sent.raw, nextDate);
  assert.equal(later.email!.sent.iso, '2025-02-04T15:30:00+05:30');
  assert.deepEqual(later.email!.sent.locator, { mimePart: '1', header: 'Date' });
  assert.equal(later.email!.parentFileId, base.id);
  assert.equal(later.email!.threadId, base.email!.threadId);
  assert.notEqual(unrelated.email!.threadId, base.email!.threadId);
  const hint = index.fileMap.revisions.find(hint => hint.newerFileId === later.id);
  assert.equal(hint?.olderFileId, base.id);
  assert.ok(hint.evidence.some(evidence => evidence.source === 'email-date' && evidence.value === later.email!.sent.iso));
  assert.ok(hint.evidence.some(evidence => evidence.source === 'email-reply' && evidence.value === '<base@example.test>'));

  const attachments = index.fileMap.files.filter(file => file.attachment?.parentFileId === later.id);
  assert.deepEqual(attachments.map(file => file.attachment?.name), ['réglage.csv', 'réglage.csv', '../../escape.csv']);
  assert.deepEqual(attachments.map(file => file.sha256), [digest(csv1), digest(csv2), digest('x,y')]);
  assert.equal(new Set(attachments.map(file => file.id)).size, 3);
  assert.ok(!fs.existsSync(path.join(directory, 'escape.csv')));
  assert.ok(!fs.existsSync(path.join(root, 'escape.csv')));
  for (const file of attachments) {
    assert.equal(digest(fs.readFileSync(path.join(run, file.id + '.source'))), file.sha256);
  }
  const api = reader(t, openEngineer(run));
  assert.equal((await api.all('read', { fileId: base.id })).map(item => item.text).join(''), original);
  const [cell] = await api.all('read', { fileId: attachments[1].id, range: 'B2' });
  assert.equal(cell.text, 'second');
  assert.equal(cell.locator.address, 'B2');
  assert.equal(cli('read', run, attachments[1].id, '--range', 'B2'),
    (await api.call('read', { fileId: attachments[1].id, range: 'B2' })).raw);
  const [newHit] = await api.all('search', { query: override });
  assert.deepEqual(newHit.locator, { line: 1, mimePart: '1.1', region: 'body', startColumn: 1, endColumn: override.length + 1 });
  const hits = await api.all('search', { query: 'Keep the inspection interval at 30 days.' });
  assert.deepEqual(hits.map(hit => [hit.fileId, hit.locator.mimePart, hit.locator.line, hit.locator.region, hit.locator.startColumn]),
    [[base.id, '1', 2, 'body', 1], [later.id, '1.1', 4, 'quote', 3]]);
  assert.equal((await api.all('read', { fileId: later.id, record: hits[1].record }))[0].text, '> Keep the inspection interval at 30 days.');
  assert.equal((await api.all('search', { query: 'Set the nominal level to 18 m.' })).length, 2);
  const secondRoot = path.join(directory, 'second-input');
  for (const [name, bytes] of [...files].reverse()) fs.utimesSync(write(secondRoot, name, bytes), 123, 456);
  const second = await setupEngineer({ root: secondRoot, runDir: path.join(directory, 'second-run'), task: '' });
  assert.equal(second.promptPrefix, index.promptPrefix);
  assert.equal(cli('map', run), second.promptPrefix);
});

test('repeat headings and exact mixed text remain bounded across record continuations', async t => {
  const directory = workspace(t);
  const root = path.join(directory, 'input');
  const large = '𐐀é橋 \t'.repeat(1600);
  const selected = '# Limits\r' + large + '\r\nFinal α';
  const short = 'First\r\nSecond\rThird';
  write(root, 'mixed.md', '# Limits\r\nold\n' + selected);
  write(root, 'short.txt', short);
  const run = path.join(directory, 'run');
  const index = await setupEngineer({ root, runDir: run, task: '' });
  const [md, txt] = index.fileMap.files;
  assert.deepEqual(md.sections, [
    { title: 'Limits', level: 1, lines: [1, 2] }, { title: 'Limits', level: 1, lines: [3, 5] },
  ]);
  const api = reader(t, openEngineer(run));
  assert.equal((await api.all('read', { fileId: txt.id })).map(item => item.text).join(''), short);
  const input = { fileId: md.id, section: 3 };
  const page = await api.call('read', input);
  assert.equal(cli('read', run, md.id, '--section', '3'), page.raw);
  assert.ok(page.continuation);
  assert.equal((await api.call('read', { ...input, section: 1, continuation: page.continuation })).error, 'STALE_POINTER');
  const items = await api.all('read', input);
  assert.deepEqual([...new Set(items.map(item => item.locator.line))], [3, 4, 5]);
  assert.equal(items.map(item => item.text).join(''), selected);
  assert.equal((await api.all('read', { fileId: md.id, lines: [4, 5], budget: 400 })).map(item => item.text).join(''), large + '\r\nFinal α');
  assert.equal(openEngineer(run).promptPrefix, index.promptPrefix);
});

const pinnedRoot = process.env.ENGINEER_PLE_ROOT;
const pinned = { skip: pinnedRoot === undefined && 'set ENGINEER_PLE_ROOT to the pinned snapshot' };
const pins = [
  ['word', '927dec04f239e8375a33fd55a02f6c68a2ee0b749d5763461e86105e68e15b35',
    'ab14dcf13d13ad2bb449afc2ec417919d60a98e7955be8cc5441ca4ebaed1ddf'],
  ['eml', '16a9e7295a95111e535ae7f179352b3fffb0709f9a1ff70bf214642acf4351e1',
    '59eda9601019fb76e883c0a8be239b467076b54c5cbe38f8e69c674c2214a081'],
  ['md', 'f6fee9fee382f05e7f09799c81f4dae086cc5a17302f14433485b8673d4a9851',
    'c74881f3a0ecac25fbdf66a6410121aa3a002bd52b8c9a740cc706e85dafd05e'],
] as const;

for (const [kind, sourceHash, quoteHash] of pins) {
  test('pinned development ' + kind + ' source and independently located source excerpt', pinned, async t => {
    const manifest = JSON.parse(fs.readFileSync('refs/comp/phase1/fixtures.json', 'utf8'));
    const directory = workspace(t);
    const root = path.join(directory, 'input');
    const source: string = manifest[kind].path;
    const bytes = fs.readFileSync(path.join(pinnedRoot!, source));
    assert.equal(digest(bytes), sourceHash);
    write(root, path.basename(source), bytes);
    const index = await setupEngineer({ root, runDir: path.join(directory, 'run'), task: '' });
    const [file] = index.fileMap.files;
    assert.equal(file.sha256, sourceHash);
    assert.equal(file.status, 'extracted');
    const api = reader(t, index);
    const items = await api.all('read', kind === 'word' ? { fileId: file.id, record: 0 } : { fileId: file.id, lines: [1, 1] });
    assert.equal(digest(items[0].text), quoteHash, 'source excerpt at independently inspected location');
    if (kind === 'word') assert.deepEqual(items[0].locator, { part: doc, paragraph: 1 });
    if (kind === 'eml') {
      assert.equal(items[0].locator.mimePart, '1');
      assert.equal(digest(file.email!.sent.raw!), 'c5632f4cbb234b90d3813babee8a66e2621e5adfa4c7079caba44e737d03e95a');
    }
    if (kind !== 'word') assert.equal(items[0].locator.line, 1);
    if (kind === 'md') {
      assert.deepEqual(file.sections?.[0].lines, [1, 4]);
      assert.equal(digest(file.sections![0].title), '7f17cf0c751d0f72837e4f12e4484cc8c205a65e199cca9f45810c6722491b88');
      const section = await api.all('read', { fileId: file.id, section: 1 });
      assert.deepEqual(section.map(item => item.locator.line), [1, 2, 3, 4]);
    }
    const hits = await api.all('search', { query: items[0].text });
    assert.ok(hits.some(hit => hit.fileId === file.id && hit.record === items[0].record && hit.text === items[0].text));
  });
}
