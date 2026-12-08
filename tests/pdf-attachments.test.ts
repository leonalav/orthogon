import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { runAgentTurn, type LlmRunner } from '../src/core/agent.js';
import { createDefaultPermissionConfig, createEmptyConfig, setOrchestratorModelBindings, setPlanModelBindings,
  upsertProviderConfig, type ConfiguredProvider } from '../src/core/config.js';
import { runEngineerCommand } from '../src/core/engineer/command.js';
import { countEngineerTokens } from '../src/core/engineer/pagination.js';
import { formatAttachmentChip, readAttachmentFromPath, toAttachmentSummary } from '../src/core/media.js';
import { resumeAgentRun, runAgentEngine } from '../src/core/orchestrator/engine.js';
import { getRunDir, loadRunState } from '../src/core/orchestrator/stateStore.js';
import { createPermissionSessionState } from '../src/core/permissions.js';
import { createDefaultToolRegistry } from '../src/core/tools/builtin/index.js';
import { FileStateCache } from '../src/core/tools/fileState.js';
import { inspectWorkspace } from '../src/core/workspace.js';
import { engineerPdf } from './fixtures/engineer-pdf.js';

test('the attachment picker accepts a quoted PDF path and labels it as a PDF', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-pdf-picker-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'A spec.PDF'), engineerPdf());
  fs.writeFileSync(path.join(dir, 'bad.pdf'), 'plain text');
  const attachment = readAttachmentFromPath('"A spec.PDF"', dir)!;
  assert.equal(attachment.kind, 'document');
  assert.equal(attachment.mediaType, 'application/pdf');
  assert.match(formatAttachmentChip(attachment, 0), /PDF #1.*A spec\.PDF/);
  assert.throws(() => readAttachmentFromPath('bad.pdf', dir), /PDF header/);
  assert.equal(readAttachmentFromPath('a sentence about PDFs', dir), null);
});

test('Code, Ask and Plan chat turns can search and read attached PDFs with a text-only provider', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-pdf-turn-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const oldHome = process.env.ORTHOGON_HOME;
  process.env.ORTHOGON_HOME = path.join(dir, 'app');
  t.after(() => {
    if (oldHome === undefined) delete process.env.ORTHOGON_HOME;
    else process.env.ORTHOGON_HOME = oldHome;
  });
  const source = path.join(dir, 'Spec.pdf');
  fs.writeFileSync(source, engineerPdf());
  const attachment = readAttachmentFromPath(source, dir)!;
  const provider: ConfiguredProvider = {
    id: 'mock', kind: 'custom', name: 'Mock', baseUrl: 'https://example.test', apiKey: '',
    selectedModels: ['text-only'],
  };
  const registry = createDefaultToolRegistry();
  for (const mode of ['CODE', 'ASK', 'PLAN'] as const) {
    let requests = 0;
    const llmRunner: LlmRunner = async request => {
      requests++;
      const usage = { inputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 10,
        reasoningTokens: 0, isEstimated: false };
      if (requests === 1) {
        const prompts = request.messages.map(message => message.content).join('\n');
        assert.match(prompts, /Spec\.pdf/);
        assert.ok(request.messages.every(message => !('attachments' in message && message.attachments?.some(item => item.kind === 'document'))));
        assert.ok(request.tools?.some(tool => tool.name === 'pdf_read'));
        assert.ok(request.tools?.some(tool => tool.name === 'pdf_search'));
        const args = { attachmentId: attachment.id, pages: [2, 2] };
        return { text: '', thinking: '', stopReason: 'tool_use', usage,
          toolCalls: [{ id: 'pdf-request', name: 'pdf_read', arguments: args, rawArguments: JSON.stringify(args) }] };
      }
      const result = request.messages.find(message => message.role === 'tool');
      assert.ok(result?.content);
      assert.ok(countEngineerTokens(result.content) <= 3000);
      assert.match(result.content, /Keep clearance at 2 m/);
      return { text: 'Read PDF.', thinking: '', stopReason: 'end_turn', usage, toolCalls: [] };
    };
    const answer = await runAgentTurn({
      provider, modelId: 'text-only', effort: 'low', mode, workspace: inspectWorkspace(dir),
      sessionId: 'pdf-chat', userPrompt: 'Check the clearance', readFiles: [], registry,
      attachments: mode === 'CODE' ? [attachment] : undefined,
      priorEntries: mode === 'CODE' ? [] : [{ id: 'prior', role: 'user', text: 'See the PDF', attachments: [toAttachmentSummary(attachment)] }],
      fileState: new FileStateCache(20), permissionConfig: createDefaultPermissionConfig(),
      permissionSessionState: createPermissionSessionState(), signal: new AbortController().signal,
      llmRunner, onRequestApproval: async () => { throw new Error('Reading an explicitly attached PDF should not prompt'); },
    });
    assert.equal(requests, 2);
    assert.equal(answer.text, 'Read PDF.');
    assert.equal(registry.get('pdf_read'), undefined, 'scope must stay inside the current turn');
    if (mode === 'CODE') fs.unlinkSync(source);
  }
});

test('Plan and Orchestrator run roles can search attachments and reopen them on resume', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-pdf-runs-'));
  const oldHome = process.env.ORTHOGON_HOME;
  process.env.ORTHOGON_HOME = path.join(dir, 'app');
  t.after(() => {
    if (oldHome === undefined) delete process.env.ORTHOGON_HOME;
    else process.env.ORTHOGON_HOME = oldHome;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const provider: ConfiguredProvider = {
    id: 'mock', kind: 'openai', name: 'Mock', baseUrl: 'https://example.test', apiKey: 'test',
    selectedModels: ['text-only'],
  };
  const binding = 'mock::text-only';
  let config = upsertProviderConfig(createEmptyConfig(), provider);
  config = setPlanModelBindings(config, { planner: binding, executor: binding });
  config = setOrchestratorModelBindings(config, {
    orchestrator: binding, plan_reviewer: binding, explorer: binding, coder: binding,
    verifier_medium: binding, verifier_high: binding,
  });
  for (const mode of ['plan', 'orchestrator'] as const) {
    const workspaceCwd = path.join(dir, mode);
    fs.mkdirSync(workspaceCwd);
    const pdfPath = path.join(dir, mode + '.pdf');
    fs.writeFileSync(pdfPath, engineerPdf());
    const attachment = readAttachmentFromPath(pdfPath)!;
    const runId = 'pdf-' + mode + '-test';
    for (const resumed of [false, true]) {
      const controller = new AbortController();
      let found = false;
      const llmRunner: LlmRunner = async request => {
        try {
          assert.ok(request.tools?.some(tool => tool.name === 'pdf_search'));
          assert.ok(request.messages.some(message => message.role === 'system' && message.content.includes(attachment.label)));
          assert.ok(request.messages.every(message => !('attachments' in message && message.attachments?.length)));
          const usage = { inputTokens: 10, outputTokens: 10, cacheReadTokens: 0,
            cacheWriteTokens: 0, reasoningTokens: 0, isEstimated: false };
          const result = request.messages.find(message => message.role === 'tool' && message.toolName === 'pdf_search');
          if (!result) {
            const input = { attachmentId: attachment.id, query: 'Shared citation' };
            return { text: '', thinking: '', usage, stopReason: 'tool_use',
              toolCalls: [{ id: 'search-pdf', name: 'pdf_search', arguments: input, rawArguments: JSON.stringify(input) }] };
          }
          assert.deepEqual(JSON.parse(result.content).items.map((item: any) => item.locator.page), [1, 2]);
          found = true;
          return { text: 'Attachment verified.', thinking: '', usage, stopReason: 'end_turn', toolCalls: [] };
        } finally {
          if (found) controller.abort();
        }
      };
      const options = { config, runId, workspaceCwd, signal: controller.signal, llmRunner };
      if (resumed) {
        await resumeAgentRun(options);
      } else {
        await runAgentEngine({ ...options, mode, userGoal: 'Check the attached specification',
          attachments: [attachment], forceSnapshotFallback: true });
        fs.unlinkSync(pdfPath);
      }
      assert.equal(found, true, mode + (resumed ? ' resume' : ' start'));
      assert.deepEqual(loadRunState(getRunDir(workspaceCwd, runId))?.pdf_attachment_ids, [attachment.id]);
    }
  }
});

test('/engineer setup includes PDFs attached through the shared composer', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ortho-pdf-engineer-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'inputs'));
  fs.writeFileSync(path.join(dir, 'task.md'), 'Output path: results.txt');
  fs.writeFileSync(path.join(dir, 'spec.pdf'), engineerPdf());
  const attachment = readAttachmentFromPath('spec.pdf', dir)!;
  const setup = await runEngineerCommand(['setup', 'inputs', 'run', 'task.md'], dir, [attachment]);
  assert.equal(JSON.parse(setup).files, 1);
  const search = await runEngineerCommand(['search', 'run', 'Turned label'], dir);
  assert.equal(JSON.parse(search).items[0].locator.page, 4);
});
