import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { editTool } from '../src/core/tools/builtin/edit.js';
import { globTool, pureNodeGlob } from '../src/core/tools/builtin/glob.js';
import { grepTool, pureNodeGrep } from '../src/core/tools/builtin/grep.js';
import { readTool } from '../src/core/tools/builtin/read.js';
import { writeTool } from '../src/core/tools/builtin/write.js';
import { FileStateCache } from '../src/core/tools/fileState.js';
import type { ToolExecutionContext } from '../src/core/tools/types.js';

function makeCtx(cwd: string): ToolExecutionContext {
  return {
    workspaceCwd: cwd,
    isSshWorkspace: false,
    sessionId: 'test-sess',
    mode: 'CODE',
    signal: new AbortController().signal,
    fileState: new FileStateCache(20),
  };
}

test('readTool reads numbered lines, lists dirs, rejects binary, and deduplicates unchanged reads', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-read-'));
  try {
    fs.writeFileSync(path.join(tmp, 'hello.ts'), 'line1\nline2\nline3\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'bin.dat'), Buffer.from([0x41, 0x00, 0x42]));

    const ctx = makeCtx(tmp);
    const dirRes = await readTool.execute({ path: '.' }, ctx);
    assert.equal(dirRes.isError, undefined);
    assert.ok(dirRes.output.includes('[file] hello.ts'));

    const fileRes = await readTool.execute({ path: 'hello.ts', offset: 2, limit: 2 }, ctx);
    assert.ok(fileRes.output.includes('2: line2'));
    assert.ok(fileRes.output.includes('3: line3'));

    const dedupRes = await readTool.execute({ path: 'hello.ts', offset: 2, limit: 2 }, ctx);
    assert.ok(dedupRes.output.includes('File unchanged since last read'));

    const binRes = await readTool.execute({ path: 'bin.dat' }, ctx);
    assert.equal(binRes.isError, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('editTool enforces read-before-edit, preserves CRLF, handles Tier 2/3, duplicate lines, and miss hints', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-edit-'));
  const target = path.join(tmp, 'win.ts');
  fs.writeFileSync(
    target,
    "const a = \u201Chello\u201D;\r\nconst dup = 1;\r\nconst dup = 1;\r\nconst tail = 2;   \r\n",
    'utf8',
  );
  try {
    const ctx = makeCtx(tmp);
    const errNoRead = editTool.validateInput?.(
      { path: 'win.ts', old_string: 'const dup = 1;', new_string: 'const dup = 2;' },
      ctx,
    );
    assert.ok(errNoRead && errNoRead.includes('not been read'));

    await readTool.execute({ path: 'win.ts' }, ctx);

    // Duplicate match without replace_all reports exact line numbers
    const dupRes = await editTool.execute(
      { path: 'win.ts', old_string: 'const dup = 1;', new_string: 'const dup = 2;' },
      ctx,
    );
    assert.equal(dupRes.isError, true);
    assert.ok(dupRes.output.includes('2, 3'));

    // Tier 2 curly-quote normalized match
    const tier2Res = await editTool.execute(
      { path: 'win.ts', old_string: 'const a = "hello";', new_string: 'const a = "world";' },
      ctx,
    );
    assert.equal(tier2Res.isError, undefined);

    // Tier 3 trailing-whitespace normalized match
    const tier3Res = await editTool.execute(
      { path: 'win.ts', old_string: 'const tail = 2;', new_string: 'const tail = 3;' },
      ctx,
    );
    assert.equal(tier3Res.isError, undefined);

    // Verify CRLF preserved
    const finalBytes = fs.readFileSync(target, 'utf8');
    assert.ok(finalBytes.includes('\r\n'));
    assert.ok(!finalBytes.replace(/\r\n/g, '').includes('\n'));
    assert.ok(finalBytes.includes('const a = "world";'));
    assert.ok(finalBytes.includes('const tail = 3;'));

    // Already applied check
    const alreadyRes = await editTool.execute(
      { path: 'win.ts', old_string: 'const tail = 999;', new_string: 'const tail = 3;' },
      ctx,
    );
    assert.equal(alreadyRes.isError, true);
    assert.ok(alreadyRes.output.includes('already appears'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('writeTool creates nested new files and requires read before overwriting existing files', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-write-'));
  try {
    const ctx = makeCtx(tmp);
    const createRes = await writeTool.execute(
      { path: 'nested/dir/new.ts', content: 'export const x = 1;\n' },
      ctx,
    );
    assert.equal(createRes.isError, undefined);
    assert.deepEqual(createRes.diffStats, { added: 2, removed: 0 });

    // External modification invalidates edit/overwrite until re-read
    const full = path.join(tmp, 'nested/dir/new.ts');
    fs.writeFileSync(full, 'export const x = 99;\n', 'utf8');
    const future = new Date(Date.now() + 4000);
    fs.utimesSync(full, future, future);

    const errStale = writeTool.validateInput?.(
      { path: 'nested/dir/new.ts', content: 'export const x = 2;\n' },
      ctx,
    );
    assert.ok(errStale && errStale.includes('modified externally'));

    await readTool.execute({ path: 'nested/dir/new.ts' }, ctx);
    const overwriteRes = await writeTool.execute(
      { path: 'nested/dir/new.ts', content: 'export const x = 2;\n' },
      ctx,
    );
    assert.equal(overwriteRes.isError, undefined);
    assert.deepEqual(overwriteRes.diffStats, { added: 1, removed: 1 });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('globTool and grepTool find files and lines via both runtime and pure-Node fallbacks', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-search-'));
  try {
    fs.mkdirSync(path.join(tmp, 'src', 'core'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'src', 'a.ts'), 'export function AlphaBeta() {}\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'src', 'core', 'b.ts'), '// comment\nconst beta = 42;\n', 'utf8');

    const ctx = makeCtx(tmp);
    const globRes = await globTool.execute({ pattern: '**/*.ts' }, ctx);
    assert.equal(globRes.isError, undefined);
    assert.ok(globRes.output.includes('src/a.ts'));
    assert.ok(globRes.output.includes('src/core/b.ts'));

    const pureGlob = pureNodeGlob(tmp, '**/*.ts');
    assert.deepEqual(pureGlob.files, ['src/a.ts', 'src/core/b.ts']);

    const grepRes = await grepTool.execute(
      { pattern: 'beta', case_insensitive: true, glob: '*.ts' },
      ctx,
    );
    assert.equal(grepRes.isError, undefined);
    assert.ok(grepRes.output.includes('AlphaBeta'));
    assert.ok(grepRes.output.includes('const beta = 42'));

    const pureGrep = pureNodeGrep(tmp, {
      pattern: 'beta',
      caseInsensitive: true,
      contextLines: 1,
    });
    assert.equal(pureGrep.matchCount, 2);
    assert.ok(pureGrep.lines.some((l) => l.includes('src/core/b.ts-1-// comment')));

    const zeroRes = await grepTool.execute({ pattern: 'NON_EXISTENT_SYMBOL_123' }, ctx);
    assert.equal(zeroRes.isError, undefined);
    assert.ok(zeroRes.output.includes('No matches'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
