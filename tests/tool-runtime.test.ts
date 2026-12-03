import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileStateCache } from '../src/core/tools/fileState.js';
import { repairAndValidateToolCall } from '../src/core/tools/inputRepair.js';
import { finalizeToolOutput } from '../src/core/tools/output.js';
import {
  isGitInternalPath,
  isPathInsideWorkspace,
  isSensitivePath,
  resolveToolPath,
} from '../src/core/tools/paths.js';
import { ToolRegistry } from '../src/core/tools/registry.js';
import type { ToolDefinition } from '../src/core/tools/types.js';

test('path helpers check workspace containment, .git internals, and sensitive files', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-paths-'));
  try {
    const inside = resolveToolPath('src/index.ts', tmp);
    const outside = resolveToolPath('../outside.txt', tmp);
    const gitCfg = resolveToolPath('.git/config', tmp);
    const envFile = resolveToolPath('.env.local', tmp);
    const envExample = resolveToolPath('.env.example', tmp);
    const keyFile = resolveToolPath('certs/server.pem', tmp);

    assert.equal(isPathInsideWorkspace(inside, tmp), true);
    assert.equal(isPathInsideWorkspace(outside, tmp), false);
    assert.equal(isGitInternalPath(gitCfg, tmp), true);
    assert.equal(isGitInternalPath(inside, tmp), false);
    assert.equal(isSensitivePath(envFile, tmp), true);
    assert.equal(isSensitivePath(envExample, tmp), false);
    assert.equal(isSensitivePath(keyFile, tmp), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('FileStateCache enforces read-before-edit, tolerates mtime drift with identical content, and deduplicates reads', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-fstate-'));
  const file = path.join(tmp, 'sample.txt');
  fs.writeFileSync(file, 'hello world', 'utf8');
  try {
    const cache = new FileStateCache(10);
    assert.equal(cache.checkEditable(file).ok, false);

    const stat1 = fs.statSync(file);
    cache.recordRead(file, {
      mtimeMs: stat1.mtimeMs,
      size: stat1.size,
      content: 'hello world',
      isPartial: false,
    });
    assert.equal(cache.isUnchangedRead(file, stat1.mtimeMs, undefined, undefined), true);
    assert.equal(cache.checkEditable(file).ok, true);

    // Touch mtime without changing content
    const future = new Date(Date.now() + 5000);
    fs.utimesSync(file, future, future);
    assert.equal(cache.checkEditable(file).ok, true);

    // Modify content externally
    fs.writeFileSync(file, 'changed externally', 'utf8');
    const future2 = new Date(Date.now() + 10000);
    fs.utimesSync(file, future2, future2);
    const stale = cache.checkEditable(file);
    assert.equal(stale.ok, false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('finalizeToolOutput handles empty output and head-tail truncation with disk spill', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-out-'));
  try {
    const emptyRes = finalizeToolOutput({
      toolName: 'shell',
      callId: 'c1',
      sessionId: 's1',
      output: '   \n ',
      spillRootDir: tmp,
    });
    assert.equal(emptyRes.content, '(shell completed with no output)');
    assert.equal(emptyRes.truncated, false);

    const big = `HEAD_START\n${'x'.repeat(2500)}\nTAIL_ERROR_SUMMARY`;
    const trunc = finalizeToolOutput({
      toolName: 'shell',
      callId: 'c2',
      sessionId: 's1',
      output: big,
      maxChars: 1200,
      maxLines: 500,
      mode: 'head-tail',
      spillRootDir: tmp,
    });
    assert.equal(trunc.truncated, true);
    assert.ok(trunc.content.includes('HEAD_START'));
    assert.ok(trunc.content.includes('TAIL_ERROR_SUMMARY'));
    assert.ok(trunc.spillPath && fs.existsSync(trunc.spillPath));
    assert.equal(fs.readFileSync(trunc.spillPath!, 'utf8'), big);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('ToolRegistry sorts alphabetically, filters PLAN/ASK modes, and repairAndValidateToolCall coerces/aliases', () => {
  const reg = new ToolRegistry();
  const dummy = (name: string, ro: boolean): ToolDefinition => ({
    name,
    description: name,
    activityKind: ro ? 'read' : 'run',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['command'],
      properties: {
        command: { type: 'string' },
        timeout_ms: { type: 'integer', minimum: 100 },
      },
    },
    isReadOnly: () => ro,
    execute: async () => ({ output: 'ok', activityTitle: name }),
  });

  reg.register(dummy('write', false));
  reg.register(dummy('shell', true)); // even if shell had isReadOnly:true on empty input, PLAN excludes 'shell'
  reg.register(dummy('read', true));

  assert.deepEqual(
    reg.listAll().map((t) => t.name),
    ['read', 'shell', 'write'],
  );
  assert.deepEqual(
    reg.listForMode('PLAN').map((t) => t.name),
    ['read'],
  );

  const repaired = repairAndValidateToolCall(
    {
      id: '1',
      name: 'bash',
      arguments: {},
      rawArguments: '```json\n{"command":"echo hi","timeout_ms":"500","extra":true}\n```',
    },
    reg,
  );
  assert.equal(repaired.ok, true);
  if (repaired.ok) {
    assert.equal(repaired.repairedName, 'shell');
    assert.deepEqual(repaired.input, { command: 'echo hi', timeout_ms: 500 });
  }

  const missingReq = repairAndValidateToolCall(
    { id: '2', name: 'shell', arguments: {}, rawArguments: '{}' },
    reg,
  );
  assert.equal(missingReq.ok, false);
});
