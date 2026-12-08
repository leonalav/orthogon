import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { createEmptyConfig } from '../src/core/config.js';
import type { LlmRunner } from '../src/core/agent.js';
import type { ResolvedModelBinding } from '../src/core/orchestrator/configGate.js';
import { digest, workspace } from './fixtures/engineer-reader.js';

const binding: ResolvedModelBinding = {
  alias: 'fixture', modelRef: { key: 'fixture::model', modelId: 'model', providerId: 'fixture', providerName: 'Fixture' },
  provider: { id: 'fixture', name: 'Fixture', kind: 'custom', baseUrl: 'https://fixture.invalid/v1',
    apiKey: 'fixture-key', selectedModels: ['model'] },
};

test('controller runs cumulative A1–A4 through the real guard and excludes disabled provider calls and tools', async t => {
  const { startEngineerRun } = await import('../src/core/engineer/controller.js');
  const fixtures = [
    ['A1', ['setup', 'solve', 'hand-in'], ['solve', 'solve']],
    ['A2', ['setup', 'read', 'rules', 'solve', 'hand-in'], ['read', 'rules', 'solve', 'solve']],
    ['A3', ['setup', 'read', 'rules', 'safe-draft', 'improve', 'hand-in'], ['read', 'rules', 'safe-draft', 'safe-draft', 'improve']],
    ['A4', ['setup', 'read', 'rules', 'safe-draft', 'improve', 'review', 'hand-in'],
      ['read', 'rules', 'safe-draft', 'safe-draft', 'improve', 'review', 'review', 'review', 'review']],
  ] as const;
  for (const [configuration, transitions, calls] of fixtures) {
    const directory = workspace(t);
    const outputRoot = path.join(directory, 'output');
    const runDir = path.join(directory, 'run');
    fs.mkdirSync(outputRoot);
    const observed: string[] = [];
    const bytes = 'Verified memo\n';
    const llmRunner: LlmRunner = async request => {
      const [prompt] = request.messages;
      const stage = prompt.content.startsWith('Complete the deliverables.') ? 'solve'
        : prompt.content.startsWith('Read the files.') ? 'read'
        : prompt.content.startsWith('Review the file map,') ? 'rules'
        : prompt.content.startsWith('Safe draft.') ? 'safe-draft'
        : prompt.content.startsWith('Improve.') ? 'improve'
        : prompt.content.startsWith('Fresh-eyes check.') ? 'review' : 'unexpected';
      observed.push(stage);
      assert.equal(request.modelId, 'model');
      const tools = request.tools.map(tool => tool.name);
      if (stage === 'solve') {
        assert.ok(tools.includes('engineer_write_output'));
        for (const hidden of ['engineer_draft', 'engineer_fact', 'engineer_rule', 'engineer_check'])
          assert.ok(!tools.includes(hidden));
      }
      const data = Buffer.from(bytes).toString('base64');
      const file = { path: '/Memo.txt', data };
      const call = stage === 'solve' ? ['engineer_write_output', file] as const
        : stage === 'safe-draft' ? ['engineer_draft', { ...file, action: 'write', completion: 'complete' }] as const
        : stage === 'review' ? ['engineer_review_output', { path: '/Memo.txt' }] as const : undefined;
      const send = call && !request.messages.some(message => message.role === 'tool');
      return { text: stage === 'review' ? '{"findings":[]}' : 'Ready', thinking: '',
        usage: { inputTokens: 20, outputTokens: 2, cacheReadTokens: 0, cacheWriteTokens: 0, reasoningTokens: 0, isEstimated: false },
        stopReason: send ? 'tool_use' : 'end_turn', toolCalls: send ? [{
          id: 'tool', name: call[0], arguments: call[1], rawArguments: JSON.stringify(call[1]),
        }] : [] };
    };
    const result = await startEngineerRun({ outputRoot, runDir, task: 'Required output: /Memo.txt',
      profile: { kind: 'lab', defaultBinding: 'fixture' }, configuration, targetMs: 100_000 },
    { config: createEmptyConfig(), bindings: [binding], llmRunner, now: () => 0 });
    assert.deepEqual(result.transitions.map(step => step.from), transitions, configuration);
    assert.deepEqual(observed, calls, configuration);
    assert.equal(result.configuration, configuration);
    assert.equal(result.schedule.deadline, 100_000);
    assert.equal(result.manifest?.status, 'passed');
    assert.equal(result.files[0].sha256, digest(bytes));
    assert.equal(fs.existsSync(path.join(runDir, 'evidence', 'draft', 'state.json')), configuration >= 'A3');
  }
});
