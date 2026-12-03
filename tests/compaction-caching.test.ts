import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  reconstructHistoryMessages,
  runAgentTurn,
  type LlmRunner,
} from '../src/core/agent.js';
import {
  compactConversation,
  microCompactMessages,
  shouldAutoCompact,
} from '../src/core/compaction.js';
import {
  createDefaultPermissionConfig,
  type ConfiguredProvider,
} from '../src/core/config.js';
import {
  applyAnthropicCacheBreakpoints,
  isContextOverflowError,
  type LlmMessage,
} from '../src/core/llm.js';
import { createPermissionSessionState } from '../src/core/permissions.js';
import type { ChatEntry } from '../src/core/sessions.js';
import { createDefaultToolRegistry } from '../src/core/tools/builtin/index.js';
import { FileStateCache } from '../src/core/tools/fileState.js';
import type { WorkspaceInfo } from '../src/core/workspace.js';

const MOCK_PROVIDER: ConfiguredProvider = {
  id: 'mock',
  kind: 'anthropic',
  name: 'Mock',
  baseUrl: 'https://api.example.com/v1',
  apiKey: 'sk-test',
  selectedModels: ['claude-sonnet-4'],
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

test('microCompactMessages clears older bulky tool outputs while preserving 1-to-1 tool pairings', () => {
  const big = 'x'.repeat(1200);
  const msgs: LlmMessage[] = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'go' }];
  for (let i = 1; i <= 8; i++) {
    msgs.push({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: `c${i}`, name: 'read', arguments: { path: `f${i}.ts` }, rawArguments: '{}' }],
    });
    msgs.push({
      role: 'tool',
      toolCallId: `c${i}`,
      toolName: 'read',
      content: `${i}:${big}`,
    });
  }

  const res = microCompactMessages(msgs, { keepRecentToolResults: 3, minCharsToClear: 600 });
  assert.equal(res.clearedCount, 5);
  assert.ok(res.savedChars > 5000);
  const tools = res.messages.filter((m): m is Extract<LlmMessage, { role: 'tool' }> => m.role === 'tool');
  assert.equal(tools.length, 8);
  assert.ok(tools[0].content.startsWith('[Earlier read output cleared'));
  assert.ok(tools[4].content.startsWith('[Earlier read output cleared'));
  assert.ok(tools[5].content.startsWith('6:'));
  assert.ok(tools[7].content.startsWith('8:'));
});

test('reconstructHistoryMessages honors compactionSummary and compactedThroughEntryId', () => {
  const entries: ChatEntry[] = [
    { id: 'u1', role: 'user', text: 'old turn 1' },
    { id: 'a1', role: 'assistant', text: 'old reply 1' },
    { id: 'u2', role: 'user', text: 'recent turn 2' },
    { id: 'a2', role: 'assistant', text: 'recent reply 2' },
  ];

  const out = reconstructHistoryMessages(entries, {
    compactionSummary: 'Goal: refactor auth.',
    compactedThroughEntryId: 'a1',
  });

  assert.equal(out[0].role, 'user');
  assert.ok(out[0].content.includes('[Compacted earlier session context]'));
  assert.ok(out[0].content.includes('Goal: refactor auth.'));
  assert.equal(out[1].role, 'assistant');
  assert.equal(out[2].role, 'user');
  assert.equal(out[2].content, 'recent turn 2');
  assert.equal(out[3].role, 'assistant');
  assert.equal(out[3].content, 'recent reply 2');
});

test('applyAnthropicCacheBreakpoints marks only last two user turns and isContextOverflowError detects limits', () => {
  const convo: Array<Record<string, unknown>> = [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'a1' },
    { role: 'user', content: 'second' },
    { role: 'assistant', content: 'a2' },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'ok' }] },
  ];

  const cached = applyAnthropicCacheBreakpoints(convo);
  assert.equal(typeof cached[0].content, 'string');
  assert.ok(Array.isArray(cached[2].content));
  assert.deepEqual((cached[2].content as Array<Record<string, unknown>>)[0].cache_control, {
    type: 'ephemeral',
  });
  assert.deepEqual((cached[4].content as Array<Record<string, unknown>>)[0].cache_control, {
    type: 'ephemeral',
  });

  assert.equal(isContextOverflowError(new Error('HTTP 400: prompt is too long: 210000 tokens')), true);
  assert.equal(isContextOverflowError(new Error('context_length_exceeded')), true);
  assert.equal(isContextOverflowError(new Error('network ECONNRESET')), false);
  assert.equal(shouldAutoCompact(105_000, 128_000), true);
  assert.equal(shouldAutoCompact(40_000, 128_000), false);
});

test('compactConversation falls back deterministically when LLM call fails', async () => {
  const res = await compactConversation({
    provider: MOCK_PROVIDER,
    modelId: 'claude-sonnet-4',
    effort: 'low',
    messages: [
      { role: 'user', content: 'Fix bug in src/core/agent.ts' },
      { role: 'assistant', content: 'Updated agent.ts loop.' },
    ],
    focus: 'agent.ts',
    llmRunner: async () => {
      throw new Error('rate limit');
    },
  });

  assert.equal(res.fallback, true);
  assert.ok(res.summary.includes('Focus: agent.ts'));
  assert.ok(res.summary.includes('Fix bug in src/core/agent.ts'));
});

test('runAgentTurn continues on max_tokens truncation and recovers from context overflow via auto-compaction', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-cmp-'));
  try {
    let callNum = 0;
    let compactedTriggered = false;

    const mockLlm: LlmRunner = async (params) => {
      callNum++;
      // Call 1: simulate context overflow error -> triggers auto-compaction
      if (callNum === 1) {
        throw new Error('HTTP 400: prompt is too long for context window');
      }
      // Call 2: compaction summary call (tools: [])
      if (callNum === 2) {
        assert.equal(params.tools?.length, 0);
        return {
          text: 'Compacted summary: continuing task.',
          thinking: '',
          stopReason: 'end_turn',
          toolCalls: [],
          usage: { inputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 0, isEstimated: false },
        };
      }
      // Call 3: truncated by max_tokens
      if (callNum === 3) {
        return {
          text: 'Part 1 ',
          thinking: '',
          stopReason: 'max_tokens',
          toolCalls: [],
          usage: { inputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 0, isEstimated: false },
        };
      }
      // Call 4: continuation completes
      return {
        text: 'Part 2.',
        thinking: '',
        stopReason: 'end_turn',
        toolCalls: [],
        usage: { inputTokens: 35, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 0, isEstimated: false },
      };
    };

    const res = await runAgentTurn({
      provider: MOCK_PROVIDER,
      modelId: 'claude-sonnet-4',
      effort: 'auto',
      mode: 'CODE',
      workspace: makeWorkspace(tmp),
      sessionId: 'sess-cmp',
      priorEntries: [],
      userPrompt: 'Write full answer',
      readFiles: [],
      registry: createDefaultToolRegistry(),
      fileState: new FileStateCache(10),
      permissionConfig: createDefaultPermissionConfig(),
      permissionSessionState: createPermissionSessionState(),
      contextWindow: 128_000,
      onCompacted: () => {
        compactedTriggered = true;
      },
      signal: new AbortController().signal,
      llmRunner: mockLlm,
      onRequestApproval: async () => ({ action: 'allow-once' }),
    });

    assert.equal(compactedTriggered, true);
    assert.equal(res.aborted, false);
    assert.equal(res.text, 'Part 1 Part 2.');
    assert.equal(callNum, 4);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
