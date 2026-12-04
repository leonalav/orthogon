import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  AgentTurnError,
  reconstructHistoryMessages,
  runAgentTurn,
  type LlmRunner,
} from '../src/core/agent.js';
import {
  createDefaultPermissionConfig,
  createEmptyConfig,
  setOrchestratorModelBindings,
  setPlanModelBindings,
  upsertProviderConfig,
  type ConfiguredProvider,
  type OrthogonalisConfig,
} from '../src/core/config.js';
import {
  AgentInterruptedError,
  resumeAgentRun,
  runAgentEngine,
} from '../src/core/orchestrator/engine.js';
import { createPermissionSessionState } from '../src/core/permissions.js';
import { createDefaultToolRegistry } from '../src/core/tools/builtin/index.js';
import { FileStateCache } from '../src/core/tools/fileState.js';
import type { WorkspaceInfo } from '../src/core/workspace.js';
import {
  isTransientNetworkError,
  ProviderStreamError,
  serializeAnthropicMessages,
  serializeGeminiContents,
  streamChatCompletion,
  type LlmMessage,
} from '../src/core/llm.js';
import {
  parseCliArgs,
  resolveCliSessionIntent,
} from '../src/core/cliArgs.js';
import {
  createNewSession,
  loadSession,
  saveSession,
  type ChatEntry,
} from '../src/core/sessions.js';
import {
  appendDecisionLog,
  createRunDirectory,
  getRunDir,
  loadCoderSessionMessages,
  loadContinuationCheckpoint,
  loadRunState,
  saveContinuationCheckpoint,
  saveRunState,
  trimCoderSessionMessages,
  writePlanMarkdown,
} from '../src/core/orchestrator/stateStore.js';
import type { AgentRunState, OrchestratorPlanPayload } from '../src/core/orchestrator/schema.js';
import {
  buildInterruptResumeRequestFromRunState,
  buildOrchestratorConversationContext,
  classifyOrchestratorFollowUp,
  findLatestSessionOrchestratorRunId,
  mergeOrchestratorUsageIntoSession,
  pickOrchestratorResumeRunId,
  reconstructTreeFromRunState,
  resolveSessionResumeTarget,
} from '../src/core/orchestrator/sessionSync.js';

function makeRunState(overrides: Partial<AgentRunState> = {}): AgentRunState {
  const now = new Date().toISOString();
  return {
    schema_version: '1.0.0',
    run_id: 'orchestrator_1700000000000_abc123',
    mode: 'orchestrator',
    fsm_state: 'EXECUTING_PHASE',
    created_at: now,
    updated_at: now,
    user_goal: 'Build chronosq package with priority scheduler',
    auto_approve: false,
    sizing_tier: 'medium',
    execution_strategy: 'per_phase',
    active_phase_id: 'P0',
    models: {
      orchestrator: 'google::gemini-4-neon',
      researcher: 'google::gemini-3-flash',
      explorer: 'google::gemini-3-flash',
      plan_reviewer: 'google::gemini-4-neon',
      coder: 'anthropic::claude-sonnet-4',
      verifier_medium: 'anthropic::claude-sonnet-4',
      verifier_high: 'google::gemini-4-neon',
    },
    workspace: {
      root_path: '/tmp/ws',
      vcs_mode: 'snapshot_fallback',
      branch_name: null,
      run_base_ref: 'base_ref',
      preexisting_dirty_files: [],
      locked_contract_paths: [],
    },
    discovery: {
      explorer_artifacts: ['.agent/runs/r1/artifacts/explorer_initial.json'],
      researcher_artifacts: ['.agent/runs/r1/artifacts/researcher_initial.json'],
    },
    plan: {
      version: 1,
      plan_md_path: null,
      review_iterations: 1,
      max_review_iterations: 2,
      reviewer_status: 'approved',
      last_reviewer_defects: [],
      user_approved: true,
    },
    phases: [
      {
        phase_id: 'P0',
        kind: 'mutation',
        index: 0,
        title: 'Core queue',
        is_phase_zero: true,
        status: 'in_progress',
        depends_on: [],
        owned_paths: ['chronosq/queue.py'],
        spec_summary: 'Implement priority queue',
        acceptance_criteria: ['Queue pops highest priority'],
        deterministic_checks: ['pytest'],
        git_base_ref: 'p0_base',
        git_verified_ref: null,
        coder_session_id: 'coder_P0_1',
        local_retry_count: 0,
        max_local_retries: 3,
        attempt_history: [],
      },
    ],
    integration_verification: {
      required: false,
      status: 'skipped',
      commands: [],
      retries: 0,
      max_retries: 2,
    },
    circuit_breaker: {
      max_total_steps: 120,
      current_steps: 2,
      max_replan_cycles: 3,
      current_replan_cycles: 0,
      max_token_budget: null,
      tripped: false,
      trip_reason: null,
    },
    telemetry: {
      by_role: {
        explorer: { calls: 1, input_tokens: 100, output_tokens: 50, cached_input_tokens: 20, latency_ms: 400 },
        coder: { calls: 2, input_tokens: 300, output_tokens: 120, cached_input_tokens: 50, latency_ms: 900 },
      },
      total_cost_usd: 0.042,
    },
    deviations: [],
    ...overrides,
  };
}

test('sessions.ts round-trips ORCHESTRATOR mode and orchestratorTelemetrySynced', (t) => {
  const prevHome = process.env.ORTHOGON_HOME;
  const homeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-sess-orch-'));
  process.env.ORTHOGON_HOME = homeRoot;
  t.after(() => {
    if (prevHome === undefined) delete process.env.ORTHOGON_HOME;
    else process.env.ORTHOGON_HOME = prevHome;
    fs.rmSync(homeRoot, { recursive: true, force: true });
  });

  const sess = createNewSession({
    workspacePath: '/tmp/proj',
    modelId: 'gemini-4-neon',
    providerName: 'Google',
    mode: 'ORCHESTRATOR',
    effort: 'medium',
  });
  sess.entries.push({
    id: 'u1',
    role: 'user',
    text: '/orchestrator Build chronosq',
    turnKind: 'prompt',
    orchestratorRunId: 'orchestrator_123_abc',
  });
  sess.orchestratorTelemetrySynced = {
    orchestrator_123_abc: {
      costUsd: 0.05,
      inputTokens: 200,
      outputTokens: 100,
      cachedInputTokens: 30,
      calls: 2,
    },
  };

  saveSession(sess);
  const loaded = loadSession(sess.id);
  assert.ok(loaded);
  assert.equal(loaded.mode, 'ORCHESTRATOR');
  assert.deepEqual(loaded.orchestratorTelemetrySynced?.orchestrator_123_abc, {
    costUsd: 0.05,
    inputTokens: 200,
    outputTokens: 100,
    cachedInputTokens: 30,
    calls: 2,
  });
});

test('mergeOrchestratorUsageIntoSession populates cost/tokens/title/mode and is idempotent across resume', () => {
  const sess = createNewSession({
    workspacePath: '/tmp/proj',
    modelId: 'gemini-4-neon',
    providerName: 'Google',
    mode: 'CODE',
    effort: 'medium',
  });

  const partialRun = makeRunState();
  const afterPartial = mergeOrchestratorUsageIntoSession(sess, partialRun);
  assert.equal(afterPartial.mode, 'ORCHESTRATOR');
  assert.ok(afterPartial.title !== 'New Chat');
  assert.ok(Math.abs(afterPartial.costUsd - 0.042) < 1e-9);
  assert.equal(afterPartial.usage.inputTokens, 400);
  assert.equal(afterPartial.usage.outputTokens, 170);
  assert.equal(afterPartial.usage.cacheReadTokens, 70);
  assert.equal(afterPartial.usage.turns, 3);
  assert.equal(afterPartial.totalTokens, 640);

  // Calling again with identical run state must NOT double-count
  const idempotent = mergeOrchestratorUsageIntoSession(afterPartial, partialRun);
  assert.ok(Math.abs(idempotent.costUsd - 0.042) < 1e-9);
  assert.equal(idempotent.usage.inputTokens, 400);
  assert.equal(idempotent.usage.turns, 3);

  // Resumed run adds verifier call -> only delta is merged
  const completedRun = makeRunState({
    fsm_state: 'COMPLETED',
    telemetry: {
      by_role: {
        ...partialRun.telemetry.by_role,
        verifier_medium: {
          calls: 1,
          input_tokens: 150,
          output_tokens: 60,
          cached_input_tokens: 10,
          latency_ms: 300,
        },
      },
      total_cost_usd: 0.065,
    },
  });
  const afterCompleted = mergeOrchestratorUsageIntoSession(idempotent, completedRun);
  assert.ok(Math.abs(afterCompleted.costUsd - 0.065) < 1e-9);
  assert.equal(afterCompleted.usage.inputTokens, 550);
  assert.equal(afterCompleted.usage.outputTokens, 230);
  assert.equal(afterCompleted.usage.cacheReadTokens, 80);
  assert.equal(afterCompleted.usage.turns, 4);
  assert.equal(afterCompleted.totalTokens, 860);
});

test('reconstructTreeFromRunState and buildInterruptResumeRequestFromRunState handle all FSM states', () => {
  const discovering = makeRunState({
    fsm_state: 'DISCOVERING',
    phases: [],
    active_phase_id: null,
    discovery: { explorer_artifacts: ['a.json'], researcher_artifacts: [] },
    plan: {
      version: 0,
      plan_md_path: null,
      review_iterations: 0,
      max_review_iterations: 2,
      reviewer_status: 'pending',
      user_approved: false,
    },
  });
  const cpDisc = {
    updatedAt: new Date().toISOString(),
    activeRole: 'researcher',
    phaseId: null,
    lastAction: 'Interrupted (researcher): terminated',
    recentActions: [],
  };
  const discTree = reconstructTreeFromRunState(discovering, cpDisc);
  assert.equal(discTree.nodes.explorer.status, 'passed');
  assert.equal(discTree.nodes.researcher.status, 'failed');
  assert.equal(discTree.nodes.researcher.detail, 'interrupted');
  const discReq = buildInterruptResumeRequestFromRunState(discovering, cpDisc);
  assert.ok(discReq);
  assert.equal(discReq.role, 'researcher');
  assert.equal(discReq.fsmState, 'DISCOVERING');

  const aborted = makeRunState({ fsm_state: 'ABORTED' });
  const cpCoder = {
    updatedAt: new Date().toISOString(),
    activeRole: 'coder',
    phaseId: 'P0',
    lastAction: '◈ Write chronosq/queue.py',
    recentActions: [],
  };
  const abortedTree = reconstructTreeFromRunState(aborted, cpCoder);
  assert.equal(abortedTree.nodes.coder.status, 'blocked');
  assert.equal(abortedTree.nodes.coder.detail, 'paused');
  assert.equal(buildInterruptResumeRequestFromRunState(aborted, cpCoder), null);

  const failed = makeRunState({ fsm_state: 'FAILED' });
  const failedReq = buildInterruptResumeRequestFromRunState(failed, cpCoder);
  assert.ok(failedReq);
  assert.equal(failedReq.role, 'coder');

  const completed = makeRunState({
    fsm_state: 'COMPLETED',
    phases: [{ ...makeRunState().phases[0], status: 'verified' }],
  });
  const compTree = reconstructTreeFromRunState(completed, null);
  assert.equal(compTree.nodes.coder.status, 'passed');
  assert.equal(compTree.nodes.verifier.status, 'passed');
  assert.equal(buildInterruptResumeRequestFromRunState(completed, null), null);
});

test('resolveSessionResumeTarget handles linked sessions and legacy screenshot-style sessions', (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-res-target-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  const state = makeRunState({
    workspace: {
      root_path: ws,
      vcs_mode: 'snapshot_fallback',
      branch_name: null,
      run_base_ref: 'base',
      preexisting_dirty_files: [],
      locked_contract_paths: [],
    },
  });
  const runDir = createRunDirectory(ws, state.run_id);
  saveRunState(runDir, state);
  saveContinuationCheckpoint(runDir, {
    updatedAt: new Date().toISOString(),
    activeRole: 'coder',
    phaseId: 'P0',
    lastAction: 'Interrupted (coder): terminated',
    recentActions: [],
  });

  // Linked session
  const linked = createNewSession({ workspacePath: ws, mode: 'CODE' });
  linked.entries.push({
    id: 'u1',
    role: 'user',
    text: '/orchestrator Build chronosq package with priority scheduler',
    turnKind: 'prompt',
    orchestratorRunId: state.run_id,
  });
  assert.equal(findLatestSessionOrchestratorRunId(linked.entries), state.run_id);
  const res1 = resolveSessionResumeTarget(linked, ws);
  assert.equal(res1.runState?.run_id, state.run_id);
  assert.equal(res1.inferredMode, 'ORCHESTRATOR');
  assert.ok(res1.tree);
  assert.ok(res1.interruptRequest);

  // Legacy unlinked session (like user's screenshot: mode: CODE, /orchestrator error: terminated)
  const legacy = createNewSession({ workspacePath: ws, mode: 'CODE' });
  legacy.entries.push(
    {
      id: 'u1',
      role: 'user',
      text: '/orchestrator Build chronosq package with priority scheduler',
      turnKind: 'prompt',
    },
    {
      id: 's1',
      role: 'system',
      text: '/orchestrator error: terminated',
    },
  );
  const res2 = resolveSessionResumeTarget(legacy, ws);
  assert.equal(res2.runState?.run_id, state.run_id);
  assert.equal(res2.inferredMode, 'ORCHESTRATOR');
  assert.ok(res2.interruptRequest);
});

test('pickOrchestratorResumeRunId prioritizes incomplete session run over newer completed workspace run', () => {
  const incompleteSessionRun = makeRunState({
    run_id: 'orchestrator_100_old',
    fsm_state: 'EXECUTING_PHASE',
    updated_at: '2026-12-03T10:00:00.000Z',
  });
  const newerCompletedOtherRun = makeRunState({
    run_id: 'orchestrator_200_new',
    fsm_state: 'COMPLETED',
    updated_at: '2026-12-03T11:00:00.000Z',
  });
  const entries: ChatEntry[] = [
    {
      id: 'u1',
      role: 'user',
      text: '/orchestrator Build A',
      orchestratorRunId: 'orchestrator_100_old',
    },
  ];

  const picked = pickOrchestratorResumeRunId({
    targetMode: 'orchestrator',
    sessionEntries: entries,
    workspaceRuns: [newerCompletedOtherRun, incompleteSessionRun],
  });
  assert.equal(picked, 'orchestrator_100_old');

  const explicit = pickOrchestratorResumeRunId({
    explicitRunId: 'orchestrator_200_new',
    targetMode: 'orchestrator',
    sessionEntries: entries,
    workspaceRuns: [newerCompletedOtherRun, incompleteSessionRun],
  });
  assert.equal(explicit, 'orchestrator_200_new');
});

test('classifyOrchestratorFollowUp distinguishes resume commands from new continuation goals', () => {
  const incomplete = makeRunState({ fsm_state: 'ABORTED' });
  assert.deepEqual(
    classifyOrchestratorFollowUp({ input: 'continue', latestRun: incomplete }),
    { kind: 'resume_run', runId: incomplete.run_id },
  );
  assert.deepEqual(
    classifyOrchestratorFollowUp({ input: 'Retry please!', latestRun: incomplete }),
    { kind: 'new_continuation_run', goal: 'Retry please!' },
  );
  assert.deepEqual(
    classifyOrchestratorFollowUp({ input: 'retry.', latestRun: incomplete }),
    { kind: 'resume_run', runId: incomplete.run_id },
  );
  assert.deepEqual(
    classifyOrchestratorFollowUp({ input: 'Add JSON export flag to CLI', latestRun: incomplete }),
    { kind: 'new_continuation_run', goal: 'Add JSON export flag to CLI' },
  );

  const completed = makeRunState({ fsm_state: 'COMPLETED' });
  assert.deepEqual(
    classifyOrchestratorFollowUp({ input: 'continue', latestRun: completed }),
    { kind: 'new_continuation_run', goal: 'continue' },
  );
});

test('buildOrchestratorConversationContext includes prior chat turns, PLAN.md, and DECISIONS.md', (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-ctx-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  const state = makeRunState({
    fsm_state: 'COMPLETED',
    workspace: {
      root_path: ws,
      vcs_mode: 'snapshot_fallback',
      branch_name: null,
      run_base_ref: 'base',
      preexisting_dirty_files: [],
      locked_contract_paths: [],
    },
  });
  const runDir = createRunDirectory(ws, state.run_id);
  const plan: OrchestratorPlanPayload = {
    sizing_tier: 'medium',
    execution_strategy: 'per_phase',
    rationale: 'Split into P0 and P1.',
    locked_contract_paths: ['chronosq/model.py'],
    phases: [
      {
        phase_id: 'P0',
        kind: 'mutation',
        title: 'Core queue',
        is_phase_zero: true,
        depends_on: [],
        owned_paths: ['chronosq/model.py'],
        spec_summary: 'Define Job dataclass',
        acceptance_criteria: ['Job validates priority'],
        deterministic_checks: ['pytest'],
      },
    ],
    integration_checks: ['pytest'],
    open_assumptions: [],
  };
  writePlanMarkdown(runDir, state, plan);
  appendDecisionLog(runDir, {
    id: 'DEV-1',
    timestamp: new Date().toISOString(),
    phase_id: 'P0',
    reason: 'Use heapq',
    resolution: 'Stdlib heapq selected',
  });
  saveRunState(runDir, state);

  const entries: ChatEntry[] = [
    {
      id: 'u1',
      role: 'user',
      text: '/orchestrator Build chronosq package',
      turnKind: 'prompt',
      orchestratorRunId: state.run_id,
    },
    {
      id: 'a1',
      role: 'assistant',
      text: 'Completed P0 cleanly with chronosq/model.py.',
    },
  ];

  const ctx = buildOrchestratorConversationContext(entries, ws);
  assert.ok(ctx.includes('Build chronosq package'));
  assert.ok(ctx.includes('Completed P0 cleanly'));
  assert.ok(ctx.includes('Define Job dataclass'));
  assert.ok(ctx.includes('Stdlib heapq selected'));
});

async function withHttpServer(
  handler: (req: http.IncomingMessage, body: string, res: http.ServerResponse) => void,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
    });
    req.on('end', () => handler(req, body, res));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address() as { port: number };
  try {
    await fn(`http://127.0.0.1:${addr.port}`);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test('isTransientNetworkError detects fetch terminated and socket errors', () => {
  assert.equal(isTransientNetworkError(new TypeError('terminated')), true);
  assert.equal(isTransientNetworkError(new TypeError('fetch failed')), true);
  const wrapped = new Error('request failed', { cause: { code: 'ECONNRESET' } });
  assert.equal(isTransientNetworkError(wrapped), true);
  assert.equal(isTransientNetworkError(new Error('Invalid API key')), false);
});

test('streamChatCompletion retries socket drop before first delta and wraps mid-stream termination as retryable ProviderStreamError', async () => {
  let attemptsBeforeDelta = 0;
  await withHttpServer(
    (_req, _body, res) => {
      attemptsBeforeDelta++;
      if (attemptsBeforeDelta === 1) {
        res.socket?.destroy();
        return;
      }
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Recovered' }, finish_reason: 'stop' }] })}\n\n`);
      res.end('data: [DONE]\n\n');
    },
    async (baseUrl) => {
      const provider: ConfiguredProvider = {
        id: 'p1',
        kind: 'openai',
        name: 'Mock',
        baseUrl,
        apiKey: 'sk-test',
        selectedModels: ['m1'],
      };
      const res = await streamChatCompletion({
        provider,
        modelId: 'm1',
        effort: 'low',
        retryBaseDelayMs: 5,
        messages: [{ role: 'user', content: 'hi' }],
      });
      assert.equal(attemptsBeforeDelta, 2);
      assert.equal(res.text, 'Recovered');
    },
  );

  let attemptsMidStream = 0;
  await withHttpServer(
    (_req, _body, res) => {
      attemptsMidStream++;
      res.setHeader('Content-Type', 'text/event-stream');
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'Partial ' } }] })}\n\n`);
      setTimeout(() => {
        res.socket?.destroy();
      }, 15);
    },
    async (baseUrl) => {
      const provider: ConfiguredProvider = {
        id: 'p1',
        kind: 'openai',
        name: 'Mock',
        baseUrl,
        apiKey: 'sk-test',
        selectedModels: ['m1'],
      };
      await assert.rejects(
        () =>
          streamChatCompletion({
            provider,
            modelId: 'm1',
            effort: 'low',
            maxRetries: 2,
            retryBaseDelayMs: 5,
            messages: [{ role: 'user', content: 'hi' }],
            onTextDelta: () => {},
          }),
        (err: unknown) => err instanceof ProviderStreamError && err.retryable === true,
      );
      assert.equal(attemptsMidStream, 1);
    },
  );
});

test('serializeAnthropicMessages and serializeGeminiContents coalesce consecutive same-role messages', () => {
  const history: LlmMessage[] = [
    { role: 'user', content: 'first prompt' },
    { role: 'user', content: 'second orphaned prompt' },
    {
      role: 'assistant',
      content: 'part 1',
      toolCalls: [{ id: 't1', name: 'read', arguments: { path: 'a.ts' }, rawArguments: '{}' }],
    },
    { role: 'tool', toolCallId: 't1', toolName: 'read', content: 'file body' },
    { role: 'user', content: '[User steering] focus on tests' },
    { role: 'assistant', content: 'Compacted ack' },
    { role: 'assistant', content: 'Next assistant reply' },
  ];

  const anthropic = serializeAnthropicMessages(history);
  for (let i = 1; i < anthropic.length; i++) {
    assert.notEqual(
      anthropic[i].role,
      anthropic[i - 1].role,
      `Anthropic consecutive role at index ${i}: ${String(anthropic[i].role)}`,
    );
  }
  const mergedUser = anthropic[2] as { role: string; content: Array<{ type: string }> };
  assert.equal(mergedUser.role, 'user');
  assert.equal(mergedUser.content[0].type, 'tool_result');
  assert.equal(mergedUser.content[1].type, 'text');

  const gemini = serializeGeminiContents(history);
  for (let i = 1; i < gemini.length; i++) {
    assert.notEqual(
      gemini[i].role,
      gemini[i - 1].role,
      `Gemini consecutive role at index ${i}: ${String(gemini[i].role)}`,
    );
  }
  const mergedGeminiUser = gemini[2] as { role: string; parts: Array<Record<string, unknown>> };
  assert.equal(mergedGeminiUser.role, 'user');
  assert.ok('functionResponse' in mergedGeminiUser.parts[0]);
  assert.ok('text' in mergedGeminiUser.parts[1]);
});

function makeWs(cwd: string): WorkspaceInfo {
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

test('reconstructHistoryMessages attaches system error note to orphaned user turn and guards compaction boundary alternation', () => {
  const legacyEntries: ChatEntry[] = [
    { id: 'u1', role: 'user', text: '/orchestrator Build chronosq', turnKind: 'prompt' },
    { id: 's1', role: 'system', text: '/orchestrator error: terminated' },
  ];
  const reconstructed = reconstructHistoryMessages(legacyEntries);
  assert.equal(reconstructed.length, 1);
  assert.equal(reconstructed[0].role, 'user');
  assert.ok(reconstructed[0].content.includes('/orchestrator error: terminated'));

  // Compaction boundary pointing to user entry instead of previous turn's assistant entry
  const compactedEntries: ChatEntry[] = [
    { id: 'u1', role: 'user', text: 'earlier task' },
    { id: 'a1', role: 'assistant', text: 'earlier reply' },
    { id: 'u2', role: 'user', text: 'turn 2' },
    { id: 'a2', role: 'assistant', text: 'reply 2' },
  ];
  const compactedMsgs = reconstructHistoryMessages(compactedEntries, {
    compactionSummary: 'Summary of earlier work',
    compactedThroughEntryId: 'u2',
  });
  for (let i = 1; i < compactedMsgs.length; i++) {
    assert.notEqual(
      compactedMsgs[i].role,
      compactedMsgs[i - 1].role,
      `Consecutive same-role at ${i}: ${compactedMsgs[i].role}`,
    );
  }
});

test('runAgentTurn scales history budget with contextWindow, retries mid-stream drops without duplicating text, and preserves toolMessages on AgentTurnError', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-agent-cont-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.writeFileSync(path.join(ws, 'hello.txt'), 'world\n', 'utf8');

  const provider: ConfiguredProvider = {
    id: 'mock',
    kind: 'anthropic',
    name: 'Mock',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    selectedModels: ['claude-sonnet-4'],
  };

  // 1. Dynamic history budget > 60k when contextWindow is 200k
  const bigText = 'x'.repeat(240_000); // ~60k tokens -> would truncate older turn under fixed 60k cap
  const bigEntries: ChatEntry[] = [
    { id: 'u1', role: 'user', text: 'TURN_ONE_MARKER ' + 'a'.repeat(40_000) },
    { id: 'a1', role: 'assistant', text: 'REPLY_ONE ' + 'b'.repeat(40_000) },
    { id: 'u2', role: 'user', text: 'TURN_TWO ' + bigText.slice(0, 120_000) },
    { id: 'a2', role: 'assistant', text: 'REPLY_TWO ' + bigText.slice(0, 80_000) },
  ];
  let sawTurnOne = false;
  await runAgentTurn({
    provider,
    modelId: 'claude-sonnet-4',
    effort: 'low',
    mode: 'CODE',
    workspace: makeWs(ws),
    sessionId: 'sess-budget',
    priorEntries: bigEntries,
    userPrompt: 'continue',
    readFiles: [],
    registry: createDefaultToolRegistry(),
    fileState: new FileStateCache(10),
    permissionConfig: createDefaultPermissionConfig(),
    permissionSessionState: createPermissionSessionState(),
    contextWindow: 200_000,
    signal: new AbortController().signal,
    onRequestApproval: async () => ({ action: 'allow-once' }),
    llmRunner: async (params) => {
      sawTurnOne = params.messages.some(
        (m) => m.role === 'user' && m.content.includes('TURN_ONE_MARKER'),
      );
      return {
        text: 'ok',
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, reasoningTokens: 0, isEstimated: false },
      };
    },
  });
  assert.equal(sawTurnOne, true, '200k contextWindow should retain turns beyond 60k token cap');

  // 2. Mid-stream transient retry does not duplicate streamed text
  let retryCalls = 0;
  const streamedStates: string[] = [];
  const retryRes = await runAgentTurn({
    provider,
    modelId: 'claude-sonnet-4',
    effort: 'low',
    mode: 'CODE',
    workspace: makeWs(ws),
    sessionId: 'sess-retry',
    priorEntries: [],
    userPrompt: 'say hi',
    readFiles: [],
    registry: createDefaultToolRegistry(),
    fileState: new FileStateCache(10),
    permissionConfig: createDefaultPermissionConfig(),
    permissionSessionState: createPermissionSessionState(),
    signal: new AbortController().signal,
    onTextDelta: (txt) => streamedStates.push(txt),
    onRequestApproval: async () => ({ action: 'allow-once' }),
    llmRunner: async (params) => {
      retryCalls++;
      if (retryCalls === 1) {
        params.onTextDelta?.('Stale partial ');
        throw new ProviderStreamError('terminated', { retryable: true });
      }
      params.onTextDelta?.('Clean final answer.');
      return {
        text: 'Clean final answer.',
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0, isEstimated: false },
      };
    },
  });
  assert.equal(retryCalls, 2);
  assert.equal(retryRes.text, 'Clean final answer.');

  // 3. Partial toolMessages & partialText preserved on AgentTurnError when step 2 fails
  let stepCall = 0;
  await assert.rejects(
    () =>
      runAgentTurn({
        provider,
        modelId: 'claude-sonnet-4',
        effort: 'low',
        mode: 'CODE',
        workspace: makeWs(ws),
        sessionId: 'sess-err-preserve',
        priorEntries: [],
        userPrompt: 'read hello.txt and summarize',
        readFiles: [],
        registry: createDefaultToolRegistry(),
        fileState: new FileStateCache(10),
        permissionConfig: createDefaultPermissionConfig(),
        permissionSessionState: createPermissionSessionState(),
        signal: new AbortController().signal,
        onRequestApproval: async () => ({ action: 'allow-once' }),
        llmRunner: async (params) => {
          stepCall++;
          if (stepCall === 1) {
            return {
              text: 'Reading file first.',
              thinking: '',
              toolCalls: [{ id: 'tc1', name: 'read', arguments: { path: 'hello.txt' }, rawArguments: '{"path":"hello.txt"}' }],
              stopReason: 'tool_use',
              usage: { inputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 5, reasoningTokens: 0, isEstimated: false },
            };
          }
          params.onTextDelta?.('Halfway summary...');
          throw new Error('Fatal upstream error');
        },
      }),
    (err: unknown) => {
      assert.ok(err instanceof AgentTurnError);
      assert.equal(err.toolMessages.length, 2, 'Expected assistant(toolCalls) + tool result preserved');
      assert.equal(err.toolMessages[1].role, 'tool');
      assert.ok(err.partialText.includes('Halfway summary'));
      assert.ok(err.message.includes('Fatal upstream error'));
      return true;
    },
  );
});

function makeOrchConfig(): OrthogonalisConfig {
  let cfg = createEmptyConfig();
  cfg = upsertProviderConfig(cfg, {
    id: 'mock',
    kind: 'openai',
    name: 'Mock',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    selectedModels: ['orch', 'rev', 'exp', 'res', 'coder', 'vm', 'vh'],
  });
  cfg = setOrchestratorModelBindings(cfg, {
    orchestrator: 'mock::orch',
    plan_reviewer: 'mock::rev',
    explorer: 'mock::exp',
    researcher: 'mock::res',
    coder: 'mock::coder',
    verifier_medium: 'mock::vm',
    verifier_high: 'mock::vh',
  });
  cfg = setPlanModelBindings(cfg, {
    planner: 'mock::orch',
    executor: 'mock::coder',
    explorer: 'mock::exp',
    verifier: 'mock::vm',
  });
  return cfg;
}

test('trimCoderSessionMessages preserves system prompt and cuts strictly on safe tool boundaries', () => {
  const msgs: LlmMessage[] = [{ role: 'system', content: 'SYSTEM' }];
  for (let i = 0; i < 15; i++) {
    msgs.push({ role: 'user', content: `step ${i}` });
    msgs.push({
      role: 'assistant',
      content: '',
      toolCalls: [{ id: `c${i}`, name: 'read', arguments: { path: `f${i}.ts` }, rawArguments: '{}' }],
    });
    msgs.push({ role: 'tool', toolCallId: `c${i}`, toolName: 'read', content: 'x'.repeat(9000) });
    msgs.push({ role: 'assistant', content: `done ${i}` });
  }

  const trimmed = trimCoderSessionMessages(msgs, 20);
  assert.equal(trimmed[0].role, 'system');
  assert.ok(trimmed.length <= 20);
  assert.notEqual(trimmed[1].role, 'tool', 'Must never start kept tail with orphaned tool result');
  for (let i = 1; i < trimmed.length; i++) {
    const m = trimmed[i];
    if (m.role === 'tool') {
      assert.ok(
        trimmed[i - 1].role === 'assistant' || trimmed[i - 1].role === 'tool',
        'Tool message must follow assistant(toolCalls) or sibling tool',
      );
      assert.ok(m.content.length <= 8100, 'Bulky tool output should be truncated on checkpoint');
    }
  }
});

test('orchestrator preserves real chat sessionId (no shadowing), persists warm Coder history across terminated drop, and inherits conversationContext', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-orch-warm-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.writeFileSync(path.join(ws, 'README.md'), '# Demo\n', 'utf8');

  const cfg = makeOrchConfig();
  let failCoderSecondCall = true;
  let coderCalls = 0;
  let resumedSawPriorTool = false;
  let capturedPlannerPrompt = '';

  const mockRunner: LlmRunner = async (params) => {
    const u = { inputTokens: 40, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 20, reasoningTokens: 0, isEstimated: false };
    if (params.modelId === 'exp') {
      return {
        text: JSON.stringify({
          query_answered: 'ok',
          relevant_files: [],
          callers_and_dependencies: [],
          build_and_test_commands: { build: null, typecheck: null, lint: null, test: null },
          risks_and_implicit_constraints: [],
          not_found: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: u,
      };
    }
    if (params.modelId === 'res') {
      return {
        text: JSON.stringify({
          topic: 'stdlib',
          verified_dependencies: [],
          compatibility_constraints: [],
          unverified_gaps: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: u,
      };
    }
    if (params.modelId === 'orch') {
      const userMsg = params.messages.find((m) => m.role === 'user');
      if (userMsg && userMsg.role === 'user') capturedPlannerPrompt = userMsg.content;
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: 'p1',
            name: 'submit_plan',
            arguments: {
              sizing_tier: 'small',
              execution_strategy: 'per_plan',
              rationale: 'Create mod.js.',
              locked_contract_paths: [],
              phases: [
                {
                  phase_id: 'P0',
                  kind: 'mutation',
                  title: 'Create mod.js',
                  is_phase_zero: false,
                  depends_on: [],
                  owned_paths: ['mod.js'],
                  spec_summary: 'Create mod.js',
                  acceptance_criteria: ['mod.js exists'],
                  deterministic_checks: ['node -e "process.exit(0)"'],
                },
              ],
              integration_checks: [],
              open_assumptions: [],
            },
          },
        ],
        stopReason: 'tool_use',
        usage: u,
      };
    }
    if (params.modelId === 'coder') {
      coderCalls++;
      if (coderCalls === 1) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'w1', name: 'write', arguments: { path: 'mod.js', content: 'export const v = 1;\n' } }],
          stopReason: 'tool_use',
          usage: u,
        };
      }
      if (failCoderSecondCall) {
        throw new TypeError('terminated');
      }
      resumedSawPriorTool = params.messages.some(
        (m) => m.role === 'tool' && m.toolName === 'write' && m.content.includes('mod.js'),
      );
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: 'po1',
            name: 'pass_over',
            arguments: {
              implemented_criteria: { c1: 'mod.js:1' },
              commands_run: [{ command: 'node -e "process.exit(0)"', exit_code: 0 }],
              notes_for_verifier: 'Done',
            },
          },
        ],
        stopReason: 'tool_use',
        usage: u,
      };
    }
    return {
      text: JSON.stringify({
        verdict: 'PASS',
        criteria_audit: [{ criterion: 'c1', status: 'met', evidence: 'mod.js:1' }],
        defects: [],
        escalation_reason: null,
      }),
      thinking: '',
      toolCalls: [],
      stopReason: 'end_turn',
      usage: u,
    };
  };

  let interruptedErr!: AgentInterruptedError;
  await assert.rejects(
    () =>
      runAgentEngine({
        mode: 'orchestrator',
        userGoal: 'Add CLI flag',
        conversationContext: 'Prior turn created chronosq core package.',
        config: cfg,
        workspaceCwd: ws,
        effort: 'low',
        autoApprove: true,
        sessionId: 'sess_real_chat_123',
        llmRunner: mockRunner,
      }),
    (err: unknown) => {
      assert.ok(err instanceof AgentInterruptedError);
      interruptedErr = err;
      return true;
    },
  );

  assert.ok(capturedPlannerPrompt.includes('Prior Conversation & Run Context'));
  assert.ok(capturedPlannerPrompt.includes('Prior turn created chronosq core package.'));

  const runDir = getRunDir(ws, interruptedErr.runId);
  const cp = loadContinuationCheckpoint(runDir);
  assert.equal(cp?.sessionId, 'sess_real_chat_123', 'sessionId must not be shadowed by coder_session_id');
  const persistedState = loadRunState(runDir);
  assert.equal(persistedState?.fsm_state, 'EXECUTING_PHASE');
  const savedCoderMsgs = loadCoderSessionMessages(runDir, 'P0');
  assert.ok(savedCoderMsgs && savedCoderMsgs.length > 2, 'Expected warm Coder messages persisted on disk');

  failCoderSecondCall = false;
  const completed = await resumeAgentRun({
    runId: interruptedErr.runId,
    config: cfg,
    workspaceCwd: ws,
    effort: 'low',
    llmRunner: mockRunner,
  });
  assert.equal(completed.fsm_state, 'COMPLETED');
  assert.equal(resumedSawPriorTool, true, 'Resumed Coder should inherit prior tool call & result from disk');
});

test('resumeAgentRun re-runs discovery when aborted/failed during DISCOVERING before phases exist', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-disc-resume-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.writeFileSync(path.join(ws, 'README.md'), '# Demo\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'seed.js'), 'export const seed = 1;\n');

  const cfg = makeOrchConfig();
  let expCalls = 0;
  let failExp = true;

  const mockRunner: LlmRunner = async (params) => {
    const u = { inputTokens: 30, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 15, reasoningTokens: 0, isEstimated: false };
    if (params.modelId === 'exp') {
      expCalls++;
      if (failExp) {
        throw new TypeError('terminated');
      }
      return {
        text: JSON.stringify({
          query_answered: 'ok',
          relevant_files: [],
          callers_and_dependencies: [],
          build_and_test_commands: { build: null, typecheck: null, lint: null, test: null },
          risks_and_implicit_constraints: [],
          not_found: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: u,
      };
    }
    if (params.modelId === 'res') {
      return {
        text: JSON.stringify({ topic: 'none', verified_dependencies: [], compatibility_constraints: [], unverified_gaps: [] }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: u,
      };
    }
    if (params.modelId === 'orch') {
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: 'p1',
            name: 'submit_plan',
            arguments: {
              sizing_tier: 'small',
              execution_strategy: 'per_plan',
              rationale: 'Create out.js.',
              locked_contract_paths: [],
              phases: [
                {
                  phase_id: 'P0',
                  kind: 'mutation',
                  title: 'Create out.js',
                  is_phase_zero: false,
                  depends_on: [],
                  owned_paths: ['out.js'],
                  spec_summary: 'Write out.js',
                  acceptance_criteria: ['out.js exists'],
                  deterministic_checks: ['node -e "process.exit(0)"'],
                },
              ],
              integration_checks: [],
              open_assumptions: [],
            },
          },
        ],
        stopReason: 'tool_use',
        usage: u,
      };
    }
    if (params.modelId === 'coder') {
      fs.writeFileSync(path.join(ws, 'out.js'), 'ok\n', 'utf8');
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: 'po1',
            name: 'pass_over',
            arguments: {
              implemented_criteria: { c1: 'out.js:1' },
              commands_run: [{ command: 'node -e "process.exit(0)"', exit_code: 0 }],
              notes_for_verifier: 'Done',
            },
          },
        ],
        stopReason: 'tool_use',
        usage: u,
      };
    }
    return {
      text: JSON.stringify({ verdict: 'PASS', criteria_audit: [], defects: [], escalation_reason: null }),
      thinking: '',
      toolCalls: [],
      stopReason: 'end_turn',
      usage: u,
    };
  };

  let interrupted!: AgentInterruptedError;
  await assert.rejects(
    () =>
      runAgentEngine({
        mode: 'orchestrator',
        userGoal: 'Create out.js',
        config: cfg,
        workspaceCwd: ws,
        effort: 'low',
        autoApprove: true,
        llmRunner: mockRunner,
      }),
    (err: unknown) => {
      assert.ok(err instanceof AgentInterruptedError);
      interrupted = err;
      return true;
    },
  );

  // Even if state was marked ABORTED during DISCOVERING, resuming must run discovery before planning
  const runDir = getRunDir(ws, interrupted.runId);
  const st = loadRunState(runDir)!;
  saveRunState(runDir, { ...st, fsm_state: 'ABORTED' });

  const callsBeforeResume = expCalls;
  failExp = false;
  const completed = await resumeAgentRun({
    runId: interrupted.runId,
    config: cfg,
    workspaceCwd: ws,
    effort: 'low',
    llmRunner: mockRunner,
  });
  assert.equal(completed.fsm_state, 'COMPLETED');
  assert.ok(expCalls > callsBeforeResume, 'Explorer must re-run when resuming from aborted DISCOVERING');
  assert.ok(completed.discovery.explorer_artifacts.length > 0);
});

test('parseCliArgs and resolveCliSessionIntent support -c, --continue, --resume, and --resume <query>', (t) => {
  const prevHome = process.env.ORTHOGON_HOME;
  const homeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-cli-cont-'));
  process.env.ORTHOGON_HOME = homeRoot;
  t.after(() => {
    if (prevHome === undefined) delete process.env.ORTHOGON_HOME;
    else process.env.ORTHOGON_HOME = prevHome;
    fs.rmSync(homeRoot, { recursive: true, force: true });
  });

  const cOpts = parseCliArgs(['-c']);
  assert.equal(cOpts.continueLatest, true);
  assert.equal(cOpts.noSplash, true);

  const contOpts = parseCliArgs(['--continue']);
  assert.equal(contOpts.continueLatest, true);
  assert.equal(contOpts.noSplash, true);

  const resBare = parseCliArgs(['--resume']);
  assert.equal(resBare.resumeMode, true);
  assert.equal(resBare.resumeQuery, undefined);
  assert.equal(resBare.noSplash, true);

  const resQuery = parseCliArgs(['--resume', 'chronosq', '--fast']);
  assert.equal(resQuery.resumeMode, true);
  assert.equal(resQuery.resumeQuery, 'chronosq');
  assert.equal(resQuery.fast, true);

  const s1 = createNewSession({ workspacePath: '/tmp/ws-a', mode: 'ORCHESTRATOR' });
  s1.title = 'Chronosq Scheduler';
  s1.entries.push({ id: 'u1', role: 'user', text: 'Build chronosq' });
  saveSession(s1);

  const s2 = createNewSession({ workspacePath: '/tmp/ws-b', mode: 'CODE' });
  s2.title = 'Other Task';
  s2.entries.push({ id: 'u1', role: 'user', text: 'Other' });
  saveSession(s2);

  const resolvedContinue = resolveCliSessionIntent(cOpts, '/tmp/ws-a');
  assert.equal(resolvedContinue.initialSessionId, s1.id);
  assert.equal(resolvedContinue.openResumeScreen, false);

  const resolvedQuery = resolveCliSessionIntent(resQuery, '/tmp/ws-b');
  assert.equal(resolvedQuery.initialSessionId, s1.id);

  const resolvedBare = resolveCliSessionIntent(resBare, '/tmp/ws-a');
  assert.equal(resolvedBare.openResumeScreen, true);
});
