import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAgentTurn, type LlmRunner } from '../src/core/agent.js';
import {
  createDefaultPermissionConfig,
  type ConfiguredProvider,
} from '../src/core/config.js';
import { createPermissionSessionState } from '../src/core/permissions.js';
import { BackgroundProcessManager } from '../src/core/processManager.js';
import { createDefaultToolRegistry } from '../src/core/tools/builtin/index.js';
import { FileStateCache } from '../src/core/tools/fileState.js';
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
    fileCount: 1,
  };
}

test('shell(background=true), task_output, and task_stop manage background tasks cleanly', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-bg-'));
  const pm = new BackgroundProcessManager();
  try {
    const reg = createDefaultToolRegistry();
    const ctx = {
      workspaceCwd: tmp,
      isSshWorkspace: false,
      sessionId: 'sess-bg',
      mode: 'CODE' as const,
      signal: new AbortController().signal,
      fileState: new FileStateCache(10),
      processManager: pm,
    };

    const cmd = `"${process.execPath}" -e "console.log('BG_READY'); setInterval(() => {}, 1000)"`;
    const psCmd = process.platform === 'win32' ? `& ${cmd}` : cmd;
    const startRes = await reg.get('shell')!.execute(
      { command: psCmd, background: true },
      ctx,
    );
    assert.equal(startRes.isError, undefined);
    const idMatch = startRes.output.match(/bg_\d+_[a-z0-9]+/);
    assert.ok(idMatch, `Expected task_id in output: ${startRes.output}`);
    const taskId = idMatch[0];

    // Wait briefly for stdout flush
    for (let i = 0; i < 30; i++) {
      const out = pm.getOutput(taskId, 20);
      if (out && out.output.includes('BG_READY')) break;
      await new Promise((r) => setTimeout(r, 100));
    }

    const tailRes = await reg.get('task_output')!.execute({ task_id: taskId }, ctx);
    assert.equal(tailRes.isError, undefined);
    assert.ok(tailRes.output.includes('BG_READY'));

    const stopRes = await reg.get('task_stop')!.execute({ task_id: taskId }, ctx);
    assert.equal(stopRes.isError, undefined);
    assert.ok(stopRes.output.includes('Stopped'));
    assert.equal(pm.runningCount(), 0);
  } finally {
    pm.stopAll();
    await new Promise((r) => setTimeout(r, 200));
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    } catch {
      // Windows may briefly retain temp cwd handle after async taskkill
    }
  }
});

test('runAgentTurn executes ask_user and drains mid-turn steering messages between steps', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-steer-'));
  try {
    const steeringQueue: string[] = [];
    let step = 0;
    let sawAnswer = '';
    let sawSteering = false;

    const mockLlm: LlmRunner = async (params) => {
      step++;
      if (step === 1) {
        // Queue a steering message during step 1
        steeringQueue.push('Also include TypeScript strict types');
        return {
          text: '',
          thinking: '',
          stopReason: 'tool_use',
          toolCalls: [
            {
              id: 'q1',
              name: 'ask_user',
              arguments: { question: 'Which test runner?', options: ['node:test', 'vitest'] },
              rawArguments: '{}',
            },
          ],
          usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0, isEstimated: false },
        };
      }
      const tMsg = params.messages.find((m) => m.role === 'tool');
      if (tMsg && tMsg.role === 'tool') sawAnswer = tMsg.content;
      sawSteering = params.messages.some(
        (m) => m.role === 'user' && m.content.includes('Also include TypeScript strict types'),
      );
      return {
        text: 'Done with node:test and strict types.',
        thinking: '',
        stopReason: 'end_turn',
        toolCalls: [],
        usage: { inputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10, reasoningTokens: 0, isEstimated: false },
      };
    };

    const res = await runAgentTurn({
      provider: MOCK_PROVIDER,
      modelId: 'gpt-4o',
      effort: 'auto',
      mode: 'CODE',
      workspace: makeWorkspace(tmp),
      sessionId: 'sess-steer',
      priorEntries: [],
      userPrompt: 'Set up tests',
      readFiles: [],
      registry: createDefaultToolRegistry(),
      fileState: new FileStateCache(10),
      permissionConfig: createDefaultPermissionConfig(),
      permissionSessionState: createPermissionSessionState(),
      signal: new AbortController().signal,
      llmRunner: mockLlm,
      onRequestApproval: async () => ({ action: 'allow-once' }),
      onAskUser: async () => ({ selected: ['node:test'] }),
      drainSteeringMessages: () => steeringQueue.splice(0, steeringQueue.length),
    });

    assert.equal(sawAnswer, 'User answered: node:test');
    assert.equal(sawSteering, true);
    assert.equal(res.text, 'Done with node:test and strict types.');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
