import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  MAX_AGENT_STEPS,
  reconstructHistoryMessages,
  runAgentTurn,
  type LlmRunner,
} from '../src/core/agent.js';
import {
  createDefaultPermissionConfig,
  type ConfiguredProvider,
} from '../src/core/config.js';
import type { LlmMessage } from '../src/core/llm.js';
import { createPermissionSessionState } from '../src/core/permissions.js';
import type { ChatEntry } from '../src/core/sessions.js';
import { createDefaultToolRegistry } from '../src/core/tools/builtin/index.js';
import { FileStateCache } from '../src/core/tools/fileState.js';
import type { WorkspaceInfo } from '../src/core/workspace.js';

const MOCK_PROVIDER: ConfiguredProvider = {
  id: 'mock',
  kind: 'openai',
  name: 'Mock',
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'sk-test',
  selectedModels: ['mock-model'],
};

function makeWorkspace(cwd: string): WorkspaceInfo {
  return {
    cwd,
    displayPath: cwd,
    dirName: path.basename(cwd),
    gitBranch: 'main',
    gitDirty: false,
    isGitRepo: true,
    fileCount: 1,
  };
}

test('runAgentTurn executes parallel reads then serial approved edit and records toolMessages', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-agent-'));
  try {
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'alpha = 1\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'b.txt'), 'beta = 2\n', 'utf8');

    let step = 0;
    const seenMessagesCount: number[] = [];
    const mockLlm: LlmRunner = async (params) => {
      step++;
      seenMessagesCount.push(params.messages.length);
      if (step === 1) {
        return {
          text: '',
          thinking: 'Reading files',
          stopReason: 'tool_use',
          toolCalls: [
            { id: 'c1', name: 'read', arguments: { path: 'a.txt' }, rawArguments: '{"path":"a.txt"}' },
            { id: 'c2', name: 'read', arguments: { path: 'b.txt' }, rawArguments: '{"path":"b.txt"}' },
          ],
          usage: { inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 5, isEstimated: false },
        };
      }
      if (step === 2) {
        return {
          text: '',
          thinking: '',
          stopReason: 'tool_use',
          toolCalls: [
            {
              id: 'c3',
              name: 'edit',
              arguments: { path: 'a.txt', old_string: 'alpha = 1', new_string: 'alpha = 99' },
              rawArguments: '{"path":"a.txt"}',
            },
          ],
          usage: { inputTokens: 150, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 25, reasoningTokens: 0, isEstimated: false },
        };
      }
      return {
        text: 'Updated a.txt to 99.',
        thinking: '',
        stopReason: 'end_turn',
        toolCalls: [],
        usage: { inputTokens: 180, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 12, reasoningTokens: 0, isEstimated: false },
      };
    };

    const approvals: string[] = [];
    const res = await runAgentTurn({
      provider: MOCK_PROVIDER,
      modelId: 'mock-model',
      effort: 'medium',
      mode: 'CODE',
      workspace: makeWorkspace(tmp),
      sessionId: 'sess-1',
      priorEntries: [],
      userPrompt: 'Update alpha',
      readFiles: [],
      registry: createDefaultToolRegistry(),
      fileState: new FileStateCache(20),
      permissionConfig: createDefaultPermissionConfig(),
      permissionSessionState: createPermissionSessionState(),
      signal: new AbortController().signal,
      llmRunner: mockLlm,
      onRequestApproval: async (req) => {
        approvals.push(req.toolName);
        return { action: 'allow-once' };
      },
    });

    assert.equal(res.aborted, false);
    assert.equal(res.text, 'Updated a.txt to 99.');
    assert.deepEqual(approvals, ['edit']);
    assert.equal(fs.readFileSync(path.join(tmp, 'a.txt'), 'utf8'), 'alpha = 99\n');
    // 2 assistant tool-call msgs + 3 tool result msgs
    assert.equal(res.toolMessages.length, 5);
    assert.ok(res.activity.steps.some((s) => s.kind === 'edit' && s.diffStats?.added === 1));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('rejection with feedback cancels remaining siblings and lets model adjust on next step', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-rej-'));
  try {
    fs.writeFileSync(path.join(tmp, 'x.txt'), 'one\n', 'utf8');
    const fileState = new FileStateCache(10);
    const stat = fs.statSync(path.join(tmp, 'x.txt'));
    fileState.recordRead(path.join(tmp, 'x.txt'), {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      content: 'one\n',
      isPartial: false,
    });

    let step = 0;
    let secondStepMsgs: LlmMessage[] = [];
    const mockLlm: LlmRunner = async (params) => {
      step++;
      if (step === 1) {
        return {
          text: '',
          thinking: '',
          stopReason: 'tool_use',
          toolCalls: [
            { id: 'e1', name: 'edit', arguments: { path: 'x.txt', old_string: 'one', new_string: 'two' }, rawArguments: '{}' },
            { id: 's2', name: 'shell', arguments: { command: 'npm test' }, rawArguments: '{}' },
          ],
          usage: { inputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 0, isEstimated: false },
        };
      }
      secondStepMsgs = params.messages;
      return {
        text: 'Understood, skipping edit.',
        thinking: '',
        stopReason: 'end_turn',
        toolCalls: [],
        usage: { inputTokens: 80, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 0, isEstimated: false },
      };
    };

    const res = await runAgentTurn({
      provider: MOCK_PROVIDER,
      modelId: 'mock-model',
      effort: 'auto',
      mode: 'CODE',
      workspace: makeWorkspace(tmp),
      sessionId: 'sess-rej',
      priorEntries: [],
      userPrompt: 'edit x',
      readFiles: [],
      registry: createDefaultToolRegistry(),
      fileState,
      permissionConfig: createDefaultPermissionConfig(),
      permissionSessionState: createPermissionSessionState(),
      signal: new AbortController().signal,
      llmRunner: mockLlm,
      onRequestApproval: async () => ({ action: 'reject', feedback: 'Leave x.txt alone' }),
    });

    assert.equal(res.aborted, false);
    assert.equal(fs.readFileSync(path.join(tmp, 'x.txt'), 'utf8'), 'one\n');
    const toolMsgs = secondStepMsgs.filter((m) => m.role === 'tool');
    assert.equal(toolMsgs.length, 2);
    assert.ok(toolMsgs[0].role === 'tool' && toolMsgs[0].content.includes('Leave x.txt alone'));
    assert.ok(toolMsgs[1].role === 'tool' && toolMsgs[1].content.includes('Skipped after earlier tool rejection'));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('abort during approval pads all unexecuted tool calls with [Aborted by user]', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-abt-'));
  try {
    fs.writeFileSync(path.join(tmp, 'x.txt'), 'one\n', 'utf8');
    const fileState = new FileStateCache(10);
    const stat = fs.statSync(path.join(tmp, 'x.txt'));
    fileState.recordRead(path.join(tmp, 'x.txt'), {
      mtimeMs: stat.mtimeMs,
      size: stat.size,
      content: 'one\n',
      isPartial: false,
    });

    const mockLlm: LlmRunner = async () => ({
      text: '',
      thinking: '',
      stopReason: 'tool_use',
      toolCalls: [
        { id: 'e1', name: 'edit', arguments: { path: 'x.txt', old_string: 'one', new_string: 'two' }, rawArguments: '{}' },
        { id: 'e2', name: 'write', arguments: { path: 'y.txt', content: 'hi' }, rawArguments: '{}' },
      ],
      usage: { inputTokens: 50, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 0, isEstimated: false },
    });

    const res = await runAgentTurn({
      provider: MOCK_PROVIDER,
      modelId: 'mock-model',
      effort: 'auto',
      mode: 'CODE',
      workspace: makeWorkspace(tmp),
      sessionId: 'sess-abt',
      priorEntries: [],
      userPrompt: 'edit x and write y',
      readFiles: [],
      registry: createDefaultToolRegistry(),
      fileState,
      permissionConfig: createDefaultPermissionConfig(),
      permissionSessionState: createPermissionSessionState(),
      signal: new AbortController().signal,
      llmRunner: mockLlm,
      onRequestApproval: async () => ({ action: 'abort' }),
    });

    assert.equal(res.aborted, true);
    const toolMsgs = res.toolMessages.filter((m) => m.role === 'tool');
    assert.equal(toolMsgs.length, 2);
    assert.equal(toolMsgs[0].role === 'tool' && toolMsgs[0].content, '[Aborted by user]');
    assert.equal(toolMsgs[1].role === 'tool' && toolMsgs[1].content, '[Aborted by user]');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reconstructHistoryMessages trims on whole turn boundaries without stranding tool messages', () => {
  const entries: ChatEntry[] = [
    { id: 'u1', role: 'user', text: 'turn 1' },
    {
      id: 'a1',
      role: 'assistant',
      text: 'done 1',
      toolMessages: [
        { role: 'assistant', content: '', toolCalls: [{ id: 'c1', name: 'read', arguments: {}, rawArguments: '{}' }] },
        { role: 'tool', toolCallId: 'c1', toolName: 'read', content: 'data1' },
      ],
    },
    { id: 'u2', role: 'user', text: 'turn 2' },
    { id: 'a2', role: 'assistant', text: 'done 2' },
  ];

  const reconstructed = reconstructHistoryMessages(entries, 1);
  assert.equal(reconstructed[0].role, 'user');
  assert.equal(reconstructed[0].content, 'turn 2');
  assert.equal(reconstructed.some((m) => m.role === 'tool'), false);
});

test('runAgentTurn performs no-tools wrap-up after MAX_AGENT_STEPS', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-max-'));
  try {
    fs.writeFileSync(path.join(tmp, 'a.txt'), 'ok', 'utf8');
    let calls = 0;
    let lastToolsCount = -1;
    const mockLlm: LlmRunner = async (params) => {
      calls++;
      lastToolsCount = params.tools?.length ?? 0;
      if (calls <= MAX_AGENT_STEPS) {
        return {
          text: '',
          thinking: '',
          stopReason: 'tool_use',
          toolCalls: [{ id: `r${calls}`, name: 'read', arguments: { path: 'a.txt' }, rawArguments: '{}' }],
          usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0, isEstimated: false },
        };
      }
      return {
        text: 'Final wrap-up summary.',
        thinking: '',
        stopReason: 'end_turn',
        toolCalls: [],
        usage: { inputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 0, isEstimated: false },
      };
    };

    const res = await runAgentTurn({
      provider: MOCK_PROVIDER,
      modelId: 'mock-model',
      effort: 'auto',
      mode: 'CODE',
      workspace: makeWorkspace(tmp),
      sessionId: 'sess-max',
      priorEntries: [],
      userPrompt: 'loop',
      readFiles: [],
      registry: createDefaultToolRegistry(),
      fileState: new FileStateCache(10),
      permissionConfig: createDefaultPermissionConfig(),
      permissionSessionState: createPermissionSessionState(),
      signal: new AbortController().signal,
      llmRunner: mockLlm,
      onRequestApproval: async () => ({ action: 'allow-once' }),
    });

    assert.equal(calls, MAX_AGENT_STEPS + 1);
    assert.equal(lastToolsCount, 0);
    assert.equal(res.text, 'Final wrap-up summary.');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('reconstructHistoryMessages omits synthetic failure/empty/stopped placeholder assistant entries', () => {
  const entries: ChatEntry[] = [
    { id: 'u1', role: 'user', text: 'hello' },
    { id: 'a1', role: 'assistant', text: 'Hi there!' },
    { id: 'u2', role: 'user', text: 'read codebase' },
    { id: 'a2', role: 'assistant', text: '(empty response)' },
    { id: 'u3', role: 'user', text: 'try again' },
    { id: 'a3', role: 'assistant', text: 'Error: HTTP 500 upstream' },
    { id: 'u4', role: 'user', text: 'stop' },
    { id: 'a4', role: 'assistant', text: '[Generation stopped by user]' },
  ];
  const msgs = reconstructHistoryMessages(entries, 8);
  const assistantTexts = msgs.filter((m) => m.role === 'assistant').map((m) => m.content);
  assert.deepEqual(assistantTexts, ['Hi there!']);
});
