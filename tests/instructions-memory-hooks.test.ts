import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  buildAgentSystemPrompt,
  runAgentTurn,
  type LlmRunner,
} from '../src/core/agent.js';
import {
  createDefaultPermissionConfig,
  type ConfiguredProvider,
} from '../src/core/config.js';
import { runHooks } from '../src/core/hooks.js';
import {
  discoverNestedInstructionsForFile,
  discoverProjectInstructions,
} from '../src/core/instructions.js';
import { loadMemoryIndex } from '../src/core/memory.js';
import { createPermissionSessionState } from '../src/core/permissions.js';
import { createDefaultToolRegistry } from '../src/core/tools/builtin/index.js';
import { FileStateCache } from '../src/core/tools/fileState.js';
import type { ToolDefinition } from '../src/core/tools/types.js';
import type { WorkspaceInfo } from '../src/core/workspace.js';

const MOCK_PROVIDER: ConfiguredProvider = {
  id: 'mock',
  kind: 'openai',
  name: 'Mock',
  baseUrl: 'http://localhost:1/v1',
  apiKey: 'sk-test',
  selectedModels: ['gpt-4o'],
};

function makeWorkspace(cwd: string): WorkspaceInfo {
  return {
    cwd,
    displayPath: cwd,
    dirName: path.basename(cwd),
    gitBranch: 'main',
    gitDirty: false,
    isGitRepo: true,
    fileCount: 2,
  };
}

test('discoverProjectInstructions loads ancestor, local, rules, and lazy nested AGENTS.md', () => {
  const prevHome = process.env.ORTHOGON_HOME;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-instr-'));
  const fakeHome = path.join(tmp, 'home');
  const repoRoot = path.join(tmp, 'repo');
  const subDir = path.join(repoRoot, 'packages', 'api');
  process.env.ORTHOGON_HOME = fakeHome;

  try {
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
    fs.mkdirSync(path.join(repoRoot, '.orthogonalis', 'rules'), { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });

    fs.writeFileSync(path.join(fakeHome, 'AGENTS.md'), 'Global user rule', 'utf8');
    fs.writeFileSync(path.join(repoRoot, 'AGENTS.md'), 'Root repo rule', 'utf8');
    fs.writeFileSync(path.join(repoRoot, '.orthogonalis', 'rules', '01-ts.md'), 'Use strict TS', 'utf8');
    fs.writeFileSync(path.join(subDir, 'AGENTS.md'), 'Nested API rule', 'utf8');

    const rootFound = discoverProjectInstructions(repoRoot);
    assert.ok(rootFound.some((f) => f.scope === 'global' && f.content.includes('Global user rule')));
    assert.ok(rootFound.some((f) => f.scope === 'project' && f.content.includes('Root repo rule')));
    assert.ok(rootFound.some((f) => f.scope === 'rules' && f.content.includes('Use strict TS')));
    assert.equal(rootFound.some((f) => f.content.includes('Nested API rule')), false);

    const loaded = new Set(
      rootFound.map((i) => (process.platform === 'win32' ? i.path.toLowerCase() : i.path)),
    );
    const targetFile = path.join(subDir, 'handler.ts');
    fs.writeFileSync(targetFile, 'export const ok = true;\n', 'utf8');
    const nested1 = discoverNestedInstructionsForFile(targetFile, repoRoot, loaded);
    assert.equal(nested1.length, 1);
    assert.ok(nested1[0].content.includes('Nested API rule'));

    // Second discovery for same dir is deduplicated
    const nested2 = discoverNestedInstructionsForFile(targetFile, repoRoot, loaded);
    assert.equal(nested2.length, 0);
  } finally {
    if (prevHome === undefined) delete process.env.ORTHOGON_HOME;
    else process.env.ORTHOGON_HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('memoryTool writes, lists, reads, and deletes project memory safely', async () => {
  const prevHome = process.env.ORTHOGON_HOME;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-mem-'));
  const fakeHome = path.join(tmp, 'home');
  const ws = path.join(tmp, 'ws');
  process.env.ORTHOGON_HOME = fakeHome;
  fs.mkdirSync(ws, { recursive: true });

  try {
    const reg = createDefaultToolRegistry();
    const mem = reg.get('memory')!;
    const ctx = {
      workspaceCwd: ws,
      isSshWorkspace: false,
      sessionId: 's1',
      mode: 'CODE' as const,
      signal: new AbortController().signal,
      fileState: new FileStateCache(10),
    };

    const wRes = await mem.execute(
      { action: 'write', name: '../MEMORY.md', content: '# Project Memory\n- Use node:test' },
      ctx,
    );
    assert.equal(wRes.isError, undefined);
    const idx = loadMemoryIndex(ws);
    assert.ok(idx.indexContent.includes('Use node:test'));
    assert.deepEqual(idx.files, ['MEMORY.md']);

    const rRes = await mem.execute({ action: 'read', name: 'MEMORY.md' }, ctx);
    assert.ok(rRes.output.includes('Use node:test'));

    const dRes = await mem.execute({ action: 'delete', name: 'MEMORY.md' }, ctx);
    assert.equal(dRes.isError, undefined);
    assert.deepEqual(loadMemoryIndex(ws).files, []);
  } finally {
    if (prevHome === undefined) delete process.env.ORTHOGON_HOME;
    else process.env.ORTHOGON_HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('skillTool loads local workspace SKILL.md and tool_search activates deferred MCP tools', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-skill-'));
  try {
    const skillDir = path.join(tmp, '.orthogonalis', 'skills', 'deploy-check');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: deploy-check\n---\nRun npm test first.', 'utf8');

    const reg = createDefaultToolRegistry();
    const deferredTool: ToolDefinition = {
      name: 'mcp__github__create_issue',
      description: 'Create a GitHub issue in the repository',
      activityKind: 'mcp',
      deferred: true,
      inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
      isReadOnly: () => false,
      execute: async () => ({ output: 'created', activityTitle: 'issue' }),
    };
    reg.replaceDynamicTools([deferredTool]);

    // Deferred tool is excluded until activated
    assert.equal(reg.toLlmDefinitions('CODE').some((t) => t.name === 'mcp__github__create_issue'), false);
    assert.equal(reg.listDeferredSummary().length, 1);

    const prompt = buildAgentSystemPrompt({
      workspace: makeWorkspace(tmp),
      mode: 'CODE',
      readFiles: [],
      deferredTools: reg.listDeferredSummary(),
    });
    assert.ok(prompt.includes('mcp__github__create_issue'));

    const ctx = {
      workspaceCwd: tmp,
      isSshWorkspace: false,
      sessionId: 's1',
      mode: 'CODE' as const,
      signal: new AbortController().signal,
      fileState: new FileStateCache(10),
      registry: reg,
    };

    const searchRes = await reg.get('tool_search')!.execute({ query: 'github issue' }, ctx);
    assert.ok(searchRes.output.includes('mcp__github__create_issue'));
    assert.equal(reg.toLlmDefinitions('CODE').some((t) => t.name === 'mcp__github__create_issue'), true);

    const skillRes = await reg.get('skill')!.execute({ name: '/deploy-check' }, ctx);
    assert.ok(skillRes.output.includes('Run npm test first.'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('runHooks blocks tool execution on PreToolUse block decision inside runAgentTurn', async () => {
  const prevHome = process.env.ORTHOGON_HOME;
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-hooks-'));
  const fakeHome = path.join(tmp, 'home');
  process.env.ORTHOGON_HOME = fakeHome;

  try {
    fs.mkdirSync(path.join(tmp, '.orthogonalis'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'note.txt'), 'secret\n', 'utf8');

    const scriptPath = path.join(tmp, 'block-hook.mjs');
    fs.writeFileSync(
      scriptPath,
      `process.stdout.write(JSON.stringify({ decision: 'block', reason: 'Blocked by policy hook' }));\n`,
      'utf8',
    );
    const nodeCmd = `"${process.execPath}" "${scriptPath}"`;
    fs.writeFileSync(
      path.join(tmp, '.orthogonalis', 'hooks.json'),
      JSON.stringify({
        PreToolUse: [{ matcher: 'read', command: nodeCmd }],
      }),
      'utf8',
    );

    const direct = await runHooks('PreToolUse', { toolName: 'read' }, tmp);
    assert.equal(direct.blocked, true);
    assert.equal(direct.reason, 'Blocked by policy hook');

    let step = 0;
    let sawBlockedMsg = '';
    const mockLlm: LlmRunner = async (params) => {
      step++;
      if (step === 1) {
        return {
          text: '',
          thinking: '',
          stopReason: 'tool_use',
          toolCalls: [{ id: 't1', name: 'read', arguments: { path: 'note.txt' }, rawArguments: '{}' }],
          usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0, isEstimated: false },
        };
      }
      const toolMsg = params.messages.find((m) => m.role === 'tool');
      if (toolMsg && toolMsg.role === 'tool') sawBlockedMsg = toolMsg.content;
      return {
        text: 'Stopped due to hook.',
        thinking: '',
        stopReason: 'end_turn',
        toolCalls: [],
        usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0, isEstimated: false },
      };
    };

    const res = await runAgentTurn({
      provider: MOCK_PROVIDER,
      modelId: 'gpt-4o',
      effort: 'auto',
      mode: 'CODE',
      workspace: makeWorkspace(tmp),
      sessionId: 'sess-hook',
      priorEntries: [],
      userPrompt: 'read note.txt',
      readFiles: [],
      registry: createDefaultToolRegistry(),
      fileState: new FileStateCache(10),
      permissionConfig: createDefaultPermissionConfig(),
      permissionSessionState: createPermissionSessionState(),
      signal: new AbortController().signal,
      llmRunner: mockLlm,
      onRequestApproval: async () => ({ action: 'allow-once' }),
    });

    assert.equal(sawBlockedMsg, 'Blocked by policy hook');
    assert.equal(res.text, 'Stopped due to hook.');
  } finally {
    if (prevHome === undefined) delete process.env.ORTHOGON_HOME;
    else process.env.ORTHOGON_HOME = prevHome;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
