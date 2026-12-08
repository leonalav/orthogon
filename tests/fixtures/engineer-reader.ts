import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { getEncoding } from 'js-tiktoken';
import { createEngineerTools } from '../../src/core/engineer/tools.js';
import type { EngineerIndex } from '../../src/core/engineer/index.js';
import type { ToolExecutionContext } from '../../src/core/tools/types.js';

export const python = process.env.ENGINEER_PDF_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
export const digest = (bytes: string | Buffer) => createHash('sha256').update(bytes).digest('hex');

export function workspace(t: TestContext) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'engineer-reader-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}

export function write(root: string, name: string, data: Buffer | string) {
  const file = path.join(root, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, data);
  return file;
}

export function cli(...args: string[]) {
  const entry = process.env.ENGINEER_TEST_COMPILED === '1' ? ['dist/index.js'] : ['--import', 'tsx', 'src/index.tsx'];
  return execFileSync(process.execPath, [...entry, '/engineer', ...args], { encoding: 'utf8' }).trimEnd();
}

export function reader(t: TestContext, index: EngineerIndex) {
  const tools = createEngineerTools(index);
  const encoding = getEncoding('cl100k_base');
  async function call(action: 'read' | 'search' | 'map' | 'geometry', input: Record<string, unknown>) {
    const tool = tools.find(tool => tool.name === 'engineer_' + action)!;
    const result = await tool.execute(input, {} as ToolExecutionContext);
    assert.equal(result.skipOutputTruncation, true);
    assert.ok(encoding.encode(result.output, [], []).length <= Number(input.budget ?? 3000));
    const page = JSON.parse(result.output);
    assert.equal(Boolean(result.isError), Boolean(page.error));
    return { ...page, raw: result.output };
  }
  async function all(action: 'read' | 'search' | 'map' | 'geometry', input: Record<string, unknown>) {
    const items = [];
    const pointers = new Set<string>();
    let continuation: string | undefined;
    do {
      const page = await call(action, { ...input, continuation });
      assert.equal(page.error, undefined, JSON.stringify(page.error));
      items.push(...page.items);
      continuation = page.continuation;
      if (continuation) {
        assert.ok(page.items.length > 0 && !pointers.has(continuation), 'every page advances');
        pointers.add(continuation);
      }
    } while (continuation);
    return items;
  }
  return { call, all };
}
