import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PNG } from 'pngjs';
import {
  createEmptyFileHistoryState,
  fileHistoryMakeTurnSnapshot,
  fileHistoryRewind,
} from '../src/core/fileHistory.js';
import {
  serializeAnthropicMessages,
  serializeGeminiContents,
  serializeOpenAIMessages,
} from '../src/core/llm.js';
import { createDefaultToolRegistry } from '../src/core/tools/builtin/index.js';
import { FileStateCache } from '../src/core/tools/fileState.js';

function makePngBuffer(): Buffer {
  const png = new PNG({ width: 2, height: 2 });
  png.data[0] = 255;
  png.data[3] = 255;
  return PNG.sync.write(png);
}

test('readTool returns multimodal attachment for PNG and serializes across Anthropic, OpenAI, and Gemini', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-mmread-'));
  try {
    const imgPath = path.join(tmp, 'sample.png');
    fs.writeFileSync(imgPath, makePngBuffer());

    const reg = createDefaultToolRegistry();
    const res = await reg.get('read')!.execute(
      { path: 'sample.png' },
      {
        workspaceCwd: tmp,
        isSshWorkspace: false,
        sessionId: 's-mm',
        mode: 'CODE',
        signal: new AbortController().signal,
        fileState: new FileStateCache(10),
      },
    );

    assert.equal(res.isError, undefined);
    assert.equal(res.attachments?.length, 1);
    assert.equal(res.attachments![0].kind, 'image');
    assert.equal(res.attachments![0].mediaType, 'image/png');

    const msgs = [
      { role: 'user' as const, content: 'check image' },
      {
        role: 'assistant' as const,
        content: '',
        toolCalls: [{ id: 'c1', name: 'read', arguments: { path: 'sample.png' }, rawArguments: '{}' }],
      },
      {
        role: 'tool' as const,
        toolCallId: 'c1',
        toolName: 'read',
        content: res.output,
        attachments: res.attachments,
      },
    ];

    const ant = serializeAnthropicMessages(msgs);
    const antToolBlocks = (ant[2].content as Array<Record<string, unknown>>)[0].content as Array<Record<string, unknown>>;
    assert.equal(antToolBlocks[1].type, 'image');

    const oai = serializeOpenAIMessages(msgs);
    assert.equal(oai[3].role, 'user');
    assert.ok(Array.isArray(oai[3].content));

    const gem = serializeGeminiContents(msgs);
    const gemParts = gem[2].parts as Array<Record<string, unknown>>;
    assert.ok(gemParts.some((p) => 'inlineData' in p));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('patchTool applies multi-file updates atomically and rolls back dry-run failures cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-patch-'));
  try {
    const fileA = path.join(tmp, 'a.txt');
    fs.writeFileSync(fileA, 'alpha\nbeta\ngamma\n', 'utf8');

    const fileState = new FileStateCache(10);
    const st = fs.statSync(fileA);
    fileState.recordRead(fileA, {
      mtimeMs: st.mtimeMs,
      size: st.size,
      content: 'alpha\nbeta\ngamma\n',
      isPartial: false,
    });

    const reg = createDefaultToolRegistry();
    const patchTool = reg.get('patch')!;
    const ctx = {
      workspaceCwd: tmp,
      isSshWorkspace: false,
      sessionId: 's-patch',
      mode: 'CODE' as const,
      signal: new AbortController().signal,
      fileState,
    };

    // Dry-run failure on second file must leave a.txt and b.txt untouched
    const badPatch = [
      '*** Begin Patch',
      '*** Update File: a.txt',
      '@@',
      ' alpha',
      '-beta',
      '+BETA',
      ' gamma',
      '*** Update File: missing.txt',
      '@@',
      '-nope',
      '+yes',
      '*** End Patch',
    ].join('\n');

    const badRes = await patchTool.execute({ patch: badPatch }, ctx);
    assert.equal(badRes.isError, true);
    assert.equal(fs.readFileSync(fileA, 'utf8'), 'alpha\nbeta\ngamma\n');

    // Valid unified diff updates a.txt and adds b.txt
    const goodUnified = [
      '--- a/a.txt',
      '+++ b/a.txt',
      '@@ -1,3 +1,3 @@',
      ' alpha',
      '-beta',
      '+BETA_2',
      ' gamma',
      '--- /dev/null',
      '+++ b/sub/b.txt',
      '@@ -0,0 +1,2 @@',
      '+hello',
      '+world',
    ].join('\n');

    const goodRes = await patchTool.execute({ patch: goodUnified }, ctx);
    assert.equal(goodRes.isError, undefined);
    assert.equal(fs.readFileSync(fileA, 'utf8'), 'alpha\nBETA_2\ngamma\n');
    assert.equal(fs.readFileSync(path.join(tmp, 'sub', 'b.txt'), 'utf8'), 'hello\nworld');

    // Delete sub/b.txt via *** Delete File
    const delPatch = [
      '*** Begin Patch',
      '*** Delete File: sub/b.txt',
      '*** End Patch',
    ].join('\n');
    const stB = fs.statSync(path.join(tmp, 'sub', 'b.txt'));
    fileState.recordRead(path.join(tmp, 'sub', 'b.txt'), {
      mtimeMs: stB.mtimeMs,
      size: stB.size,
      content: 'hello\nworld',
      isPartial: false,
    });
    const delRes = await patchTool.execute({ patch: delPatch }, ctx);
    assert.equal(delRes.isError, undefined);
    assert.equal(fs.existsSync(path.join(tmp, 'sub', 'b.txt')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('notebookEditTool replaces, inserts, and deletes cells in .ipynb', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-nb-'));
  try {
    const nbPath = path.join(tmp, 'demo.ipynb');
    const initial = {
      cells: [{ id: 'c1', cell_type: 'code', metadata: {}, source: ['x = 1\n'], outputs: [], execution_count: null }],
      metadata: {},
      nbformat: 4,
      nbformat_minor: 5,
    };
    const raw = JSON.stringify(initial, null, 2);
    fs.writeFileSync(nbPath, raw, 'utf8');

    const fileState = new FileStateCache(10);
    const st = fs.statSync(nbPath);
    fileState.recordRead(nbPath, { mtimeMs: st.mtimeMs, size: st.size, content: raw, isPartial: false });

    const nbTool = createDefaultToolRegistry().get('notebook_edit')!;
    const ctx = {
      workspaceCwd: tmp,
      isSshWorkspace: false,
      sessionId: 's-nb',
      mode: 'CODE' as const,
      signal: new AbortController().signal,
      fileState,
    };

    const rep = await nbTool.execute({ path: 'demo.ipynb', action: 'replace', cell_id: 'c1', source: 'x = 42' }, ctx);
    assert.equal(rep.isError, undefined);

    const ins = await nbTool.execute({ path: 'demo.ipynb', action: 'insert', cell_index: 1, cell_type: 'markdown', source: '# Notes' }, ctx);
    assert.equal(ins.isError, undefined);

    const parsed1 = JSON.parse(fs.readFileSync(nbPath, 'utf8')) as { cells: Array<{ cell_type: string; source: string[] }> };
    assert.equal(parsed1.cells.length, 2);
    assert.deepEqual(parsed1.cells[0].source, ['x = 42']);
    assert.equal(parsed1.cells[1].cell_type, 'markdown');

    const del = await nbTool.execute({ path: 'demo.ipynb', action: 'delete', cell_index: 1 }, ctx);
    assert.equal(del.isError, undefined);
    const parsed2 = JSON.parse(fs.readFileSync(nbPath, 'utf8')) as { cells: unknown[] };
    assert.equal(parsed2.cells.length, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('fileHistory with captureWorkspaceTree tracks and restores shell-created/deleted files via sidecar store', async () => {
  const prevHome = process.env.ORTHOGON_HOME;
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-snap-'));
  const fakeHome = path.join(root, 'home');
  const ws = path.join(root, 'ws');
  process.env.ORTHOGON_HOME = fakeHome;
  fs.mkdirSync(ws, { recursive: true });

  try {
    const keepFile = path.join(ws, 'keep.txt');
    const shellDeleted = path.join(ws, 'gone.txt');
    fs.writeFileSync(keepFile, 'original\n', 'utf8');
    fs.writeFileSync(shellDeleted, 'must survive rewind\n', 'utf8');

    let state = createEmptyFileHistoryState();
    state = await fileHistoryMakeTurnSnapshot({
      sessionId: 'sess-snap',
      state,
      userEntryId: 'u1',
      workspaceCwd: ws,
      captureWorkspaceTree: true,
    });

    assert.ok(state.snapshots[0].gitTreeHash, 'Expected gitTreeHash in snapshot');

    // Simulate untracked shell mutations
    fs.writeFileSync(keepFile, 'mutated by shell\n', 'utf8');
    fs.unlinkSync(shellDeleted);
    const shellCreated = path.join(ws, 'generated.txt');
    fs.writeFileSync(shellCreated, 'temp artifact\n', 'utf8');

    const res = await fileHistoryRewind({
      sessionId: 'sess-snap',
      state,
      userEntryId: 'u1',
      workspaceCwd: ws,
      isSshWorkspace: false,
    });

    assert.equal(fs.readFileSync(keepFile, 'utf8'), 'original\n');
    assert.equal(fs.readFileSync(shellDeleted, 'utf8'), 'must survive rewind\n');
    assert.equal(fs.existsSync(shellCreated), false);
    assert.ok(res.filesChanged.length >= 3);
    assert.equal(fs.existsSync(path.join(ws, '.git')), false);
  } finally {
    if (prevHome === undefined) delete process.env.ORTHOGON_HOME;
    else process.env.ORTHOGON_HOME = prevHome;
    fs.rmSync(root, { recursive: true, force: true });
  }
});
