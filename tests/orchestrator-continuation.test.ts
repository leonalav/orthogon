import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { LlmRunner } from '../src/core/agent.js';
import {
  createEmptyConfig,
  type OrthogonalisConfig,
  setOrchestratorModelBindings,
  setPlanModelBindings,
  upsertProviderConfig,
} from '../src/core/config.js';
import {
  createEmptyFileHistoryState,
  createTurnMutationTracker,
  fileHistoryMakeTurnSnapshot,
  fileHistoryRewind,
} from '../src/core/fileHistory.js';
import type { StreamChatParams, StreamChatResult } from '../src/core/llm.js';
import { validateModeModelConfig } from '../src/core/orchestrator/configGate.js';
import {
  AgentInterruptedError,
  buildFinalRunReport,
  isTransientUpstreamError,
  resumeAgentRun,
  runAgentEngine,
} from '../src/core/orchestrator/engine.js';
import {
  applyOrchestratorEvent,
  createInitialTreeViewState,
  OrchestratorEventBus,
} from '../src/core/orchestrator/events.js';
import {
  createCoderRegistry,
  createExplorerRegistry,
  createOrchestratorRegistry,
  formatFormalToolName,
  formatFormalToolResult,
  formatFormalToolStart,
  RoleExecutionError,
  runRoleSession,
  runStructuredJsonRole,
} from '../src/core/orchestrator/roleRunner.js';
import {
  validateExplorerOutput,
  type ExplorerOutput,
} from '../src/core/orchestrator/schema.js';
import {
  findLatestInterruptedRun,
  getRunDir,
  loadContinuationCheckpoint,
  loadRunState,
  saveContinuationCheckpoint,
  saveRunState,
} from '../src/core/orchestrator/stateStore.js';
import { isRevertibleUserEntry } from '../src/core/sessions.js';
import { FileStateCache } from '../src/core/tools/fileState.js';
import { ToolRegistry } from '../src/core/tools/registry.js';

function makeConfiguredConfig(): OrthogonalisConfig {
  let cfg = createEmptyConfig();
  cfg = upsertProviderConfig(cfg, {
    id: 'mock',
    kind: 'openai',
    name: 'Mock',
    baseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test',
    selectedModels: [
      'orch-opus',
      'review-opus',
      'exp-flash',
      'res-haiku',
      'coder-sonnet',
      'ver-med',
      'ver-high',
    ],
  });
  cfg = setOrchestratorModelBindings(cfg, {
    orchestrator: 'mock::orch-opus',
    plan_reviewer: 'mock::review-opus',
    explorer: 'mock::exp-flash',
    researcher: 'mock::res-haiku',
    coder: 'mock::coder-sonnet',
    verifier_medium: 'mock::ver-med',
    verifier_high: 'mock::ver-high',
  });
  cfg = setPlanModelBindings(cfg, {
    planner: 'mock::orch-opus',
    executor: 'mock::coder-sonnet',
    explorer: 'mock::exp-flash',
    verifier: 'mock::ver-med',
  });
  return cfg;
}

function usage(inTok = 100, outTok = 40): StreamChatResult['usage'] {
  return {
    inputTokens: inTok,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: outTok,
    reasoningTokens: 0,
    isEstimated: false,
  };
}

test('formatFormalToolStart and formatFormalToolResult hide raw tool JSON arguments', async () => {
  const writeLine = formatFormalToolStart('write', {
    path: 'chronosq/_model.py',
    content: '"""Very long file content"""\nclass Job: pass\n',
  });
  assert.equal(writeLine, '◈ Write chronosq/_model.py');
  assert.ok(!writeLine.includes('content='));

  const readLine = formatFormalToolStart('read', { path: 'src/index.ts', offset: 1, limit: 120 });
  assert.ok(readLine.startsWith('◇ Read src/index.ts'));
  assert.ok(!readLine.includes('read(path='));

  const shellLine = formatFormalToolStart('shell', {
    command: 'python -m pytest -q tests/test_contracts.py',
    timeout_ms: 120000,
  });
  assert.equal(shellLine, '▸ Run python -m pytest -q tests/test_contracts.py');
  assert.ok(!shellLine.includes('timeout_ms='));

  const passOverLine = formatFormalToolStart('pass_over', {
    commands_run: [{ command: 'pytest', exit_code: 0 }],
    implemented_criteria: ['done'],
  });
  assert.equal(passOverLine, '▸ Hand off phase to Verifier');
  assert.ok(!passOverLine.includes('commands_run'));

  const escLine = formatFormalToolStart('escalate_blocker', {
    reason: 'Locked interface mismatch',
  });
  assert.equal(escLine, '▲ Escalate blocker to Orchestrator');

  // Long command/query descriptions are preserved in full without mid-word slice truncation
  const longCmd =
    'python -m pytest -q tests/test_scheduler.py tests/test_cli_json_contracts.py --maxfail=1 --strict-markers';
  const longShellLine = formatFormalToolStart('shell', { command: longCmd });
  assert.equal(longShellLine, `▸ Run ${longCmd}`);
  assert.ok(!longShellLine.endsWith('…'));

  // Formal tool name conversion avoids exposing raw snake_case identifiers
  assert.equal(formatFormalToolName('pass_over'), 'Hand off phase to Verifier');
  assert.equal(formatFormalToolName('custom_contract_audit'), 'Custom contract audit');
  assert.equal(
    formatFormalToolResult('pass_over', { llmOutput: 'ok', activityTitle: '' }),
    '✓ Hand off phase to Verifier',
  );
  assert.equal(
    formatFormalToolStart('custom_contract_audit', {}),
    '▸ Custom contract audit',
  );

  // Dispatch and handoff tools emit formal activityTitle strings (no raw tool names or clipped prompts)
  const orchReg = createOrchestratorRegistry({
    onDispatchExplorer: async () => 'done',
    onDispatchResearcher: async () => 'done',
    onSubmitPlan: () => {},
  });
  const ctx = {
    workspaceCwd: process.cwd(),
    isSshWorkspace: false,
    sessionId: 's1',
    mode: 'CODE' as const,
    signal: new AbortController().signal,
    fileState: new FileStateCache(5),
  };
  const expRes = await orchReg.get('dispatch_explorer')!.execute(
    { query: 'Confirm greenfield workspace and any existing project scaffolding files' },
    ctx,
  );
  assert.equal(expRes.activityTitle, 'Codebase discovery completed');
  const resRes = await orchReg.get('dispatch_researcher')!.execute(
    { topic: 'Verify Python 3.11 sqlite3 explicit BEGIN IMMEDIATE and fromisoformat behavior' },
    ctx,
  );
  assert.equal(resRes.activityTitle, 'Dependency & API research completed');

  const coderReg = createCoderRegistry({ onPassOver: () => {}, onEscalateBlocker: () => {} });
  const poRes = await coderReg.get('pass_over')!.execute(
    {
      implemented_criteria: { c1: 'ok' },
      commands_run: [{ command: 'pytest', exit_code: 0 }],
      notes_for_verifier: 'ready',
    },
    ctx,
  );
  assert.equal(poRes.activityTitle, 'Handed off phase to Verifier');

  const okRes = formatFormalToolResult('write', {
    llmOutput: 'ok',
    activityTitle: 'chronosq/_model.py',
    diffStats: { added: 12, removed: 2 },
  });
  assert.equal(okRes, '✓ chronosq/_model.py (+12/-2)');

  const errRes = formatFormalToolResult('shell', {
    llmOutput: 'failed',
    isError: true,
    activityTitle: 'pytest failed (exit 1)',
  });
  assert.equal(errRes, '✕ pytest failed (exit 1)');
});

test('runStructuredJsonRole suppresses raw JSON output chunks from inspector logs', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-struct-log-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  const cfg = makeConfiguredConfig();
  const gate = validateModeModelConfig(cfg, 'orchestrator');
  assert.equal(gate.ok, true);
  if (!gate.ok) throw new Error('Expected valid gate');
  const expBinding = gate.resolved.explorer;
  assert.ok(expBinding);

  const logs: string[] = [];
  const controller = new AbortController();

  const mockRunner: LlmRunner = async (params) => {
    params.onTextDelta?.('{\n');
    params.onTextDelta?.('  "query_answered": "Checked files",\n');
    params.onTextDelta?.('  "relevant_files": []\n');
    params.onTextDelta?.('}\n');
    return {
      text: JSON.stringify({
        query_answered: 'Checked files',
        relevant_files: [],
        callers_and_dependencies: [],
        build_and_test_commands: { build: null, typecheck: null, lint: null, test: null },
        risks_and_implicit_constraints: [],
        not_found: [],
      } satisfies ExplorerOutput),
      thinking: '',
      toolCalls: [],
      stopReason: 'end_turn',
      usage: usage(50, 25),
    };
  };

  const res = await runStructuredJsonRole<ExplorerOutput>({
    role: 'explorer',
    binding: expBinding,
    config: cfg,
    effort: 'medium',
    systemPrompt: 'Inspect codebase.',
    userPrompt: 'Map files.',
    registry: createExplorerRegistry(),
    workspaceCwd: ws,
    fileState: new FileStateCache(20),
    signal: controller.signal,
    validator: validateExplorerOutput,
    llmRunner: mockRunner,
    onLog: (line) => logs.push(line),
  });

  assert.equal(res.ok, true);
  assert.ok(!logs.some((l) => l.includes('output:') || l.includes('"query_answered"')));
  assert.equal(logs.filter((l) => l.includes('Compiling structured report')).length, 1);
});

test('runRoleSession idleTimeoutMs aborts hung stream quickly and retries cleanly', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-watchdog-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  const cfg = makeConfiguredConfig();
  const gate = validateModeModelConfig(cfg, 'orchestrator');
  assert.equal(gate.ok, true);
  if (!gate.ok) throw new Error('Expected valid gate');
  const expBinding = gate.resolved.explorer;
  assert.ok(expBinding);

  let attempts = 0;
  const mockRunner: LlmRunner = async (params) => {
    attempts++;
    if (attempts === 1) {
      // Simulate stalled HTTP response that never emits tokens until aborted
      return await new Promise((_resolve, reject) => {
        params.signal.addEventListener(
          'abort',
          () => reject(new Error('Request aborted by stall watchdog')),
          { once: true },
        );
      });
    }
    return {
      text: 'Recovered after retry.',
      thinking: '',
      toolCalls: [],
      stopReason: 'end_turn',
      usage: usage(40, 15),
    };
  };

  const startedAt = Date.now();
  const res = await runRoleSession({
    role: 'explorer',
    binding: expBinding,
    config: cfg,
    effort: 'low',
    systemPrompt: 'Inspect',
    userPrompt: 'Check workspace',
    registry: new ToolRegistry(),
    workspaceCwd: ws,
    fileState: new FileStateCache(10),
    signal: new AbortController().signal,
    llmRunner: mockRunner,
    idleTimeoutMs: 60,
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(res.aborted, false);
  assert.equal(attempts, 2);
  assert.equal(res.finalText, 'Recovered after retry.');
  assert.ok(elapsedMs < 2000, `Expected fast recovery, took ${elapsedMs}ms`);
});

test('Parallel discovery runs explorer and researcher concurrently, supports mid-phase resume with continuation checkpoint, and builds formal final report', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-resume-cont-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.writeFileSync(path.join(ws, 'README.md'), '# App\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'seed.js'), 'export const seed = 1;\n');
  fs.writeFileSync(path.join(ws, 'package.json'), '{"dependencies":{"example-third-party":"1.0.0"}}');

  const cfg = makeConfiguredConfig();
  let inFlightDiscovery = 0;
  let maxConcurrentDiscovery = 0;
  let coderCall = 0;
  const abortCtrl = new AbortController();
  const capturedCoderPrompts: string[] = [];

  const mockRunner: LlmRunner = async (params) => {
    if (params.modelId === 'exp-flash' || params.modelId === 'res-haiku') {
      inFlightDiscovery++;
      maxConcurrentDiscovery = Math.max(maxConcurrentDiscovery, inFlightDiscovery);
      await new Promise((r) => setTimeout(r, 70));
      inFlightDiscovery--;

      if (params.modelId === 'exp-flash') {
        return {
          text: JSON.stringify({
            query_answered: 'Initial workspace map',
            relevant_files: [
              {
                path: 'README.md',
                role: 'readme',
                key_symbols: [],
                snippets: [{ start_line: 1, end_line: 1, code: '# App' }],
              },
            ],
            callers_and_dependencies: [],
            build_and_test_commands: { build: null, typecheck: null, lint: null, test: null },
            risks_and_implicit_constraints: [],
            not_found: [],
          }),
          thinking: '',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: usage(60, 20),
        };
      }
      return {
        text: JSON.stringify({
          topic: 'stdlib verification',
          verified_dependencies: [],
          compatibility_constraints: [],
          unverified_gaps: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(50, 20),
      };
    }

    if (params.modelId === 'orch-opus') {
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: 'plan_1',
            name: 'submit_plan',
            arguments: {
              sizing_tier: 'small',
              execution_strategy: 'per_plan',
              rationale: 'Single file creation.',
              locked_contract_paths: [],
              phases: [
                {
                  phase_id: 'P0',
                  kind: 'mutation',
                  title: 'Create module',
                  is_phase_zero: false,
                  depends_on: [],
                  owned_paths: ['app.js'],
                  spec_summary: 'Create app.js exporting greet',
                  acceptance_criteria: ['app.js exports greet'],
                  deterministic_checks: ['node -e "process.exit(0)"'],
                },
              ],
              integration_checks: [],
              open_assumptions: [],
            },
          },
        ],
        stopReason: 'tool_use',
        usage: usage(120, 60),
      };
    }

    if (params.modelId === 'coder-sonnet') {
      coderCall++;
      const lastMsg = params.messages[params.messages.length - 1];
      if (lastMsg?.role === 'user') {
        capturedCoderPrompts.push(lastMsg.content);
      }

      if (coderCall === 1) {
        // Step 1: write app.js and abort right after tool execution completes
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'w_app',
              name: 'write',
              arguments: {
                path: 'app.js',
                content: 'export function greet() { return "hi"; }\n',
              },
            },
          ],
          stopReason: 'tool_use',
          usage: usage(90, 30),
        };
      }

      if (coderCall === 2) {
        // Interrupt mid-phase (simulates TUI close/restart before pass_over)
        abortCtrl.abort();
        return {
          text: '',
          thinking: '',
          toolCalls: [],
          stopReason: 'end_turn',
          usage: usage(20, 5),
        };
      }

      // After resume: hand off directly to Verifier
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: 'pass_p0',
            name: 'pass_over',
            arguments: {
              implemented_criteria: { 'app.js exports greet': 'app.js:1' },
              commands_run: [{ command: 'node -e "process.exit(0)"', exit_code: 0 }],
              notes_for_verifier: 'Created app.js and verified deterministic checks.',
            },
          },
        ],
        stopReason: 'tool_use',
        usage: usage(80, 30),
      };
    }

    if (params.modelId === 'ver-med' || params.modelId === 'ver-high') {
      return {
        text: JSON.stringify({
          verdict: 'PASS',
          criteria_audit: [
            { criterion: 'app.js exports greet', status: 'met', evidence: 'app.js:1' },
          ],
          defects: [],
          escalation_reason: null,
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(70, 25),
      };
    }

    throw new Error(`Unexpected model: ${params.modelId}`);
  };

  // Start run -> interrupts mid-phase during Coder turn
  const interruptedState = await runAgentEngine({
    mode: 'orchestrator',
    userGoal: 'Create app.js module and verify example-third-party APIs',
    config: cfg,
    workspaceCwd: ws,
    effort: 'medium',
    autoApprove: true,
    signal: abortCtrl.signal,
    llmRunner: mockRunner,
  });

  assert.equal(maxConcurrentDiscovery, 2, 'Explorer and Researcher should run concurrently');
  assert.equal(interruptedState.fsm_state, 'ABORTED');

  // Verify continuation checkpoint was written during Coder tool execution
  const runDir = getRunDir(ws, interruptedState.run_id);
  const cp = loadContinuationCheckpoint(runDir);
  assert.ok(cp !== null, 'Continuation checkpoint should exist');
  assert.equal(cp.phaseId, 'P0');
  assert.ok(cp.recentActions.some((a) => a.includes('app.js')));

  // When process crashes or restarts abruptly without clean handleAbort, state remains non-terminal.
  // Simulate abrupt exit while EXECUTING_PHASE and verify findLatestInterruptedRun detects it.
  saveRunState(runDir, {
    ...interruptedState,
    fsm_state: 'EXECUTING_PHASE',
  });
  saveContinuationCheckpoint(runDir, cp);

  const detected = findLatestInterruptedRun(ws);
  assert.ok(detected !== null);
  assert.equal(detected.run_id, interruptedState.run_id);

  // Resume interrupted run -> must inject Resumed Continuation Context into Coder prompt
  const finalState = await resumeAgentRun({
    runId: interruptedState.run_id,
    config: cfg,
    workspaceCwd: ws,
    effort: 'medium',
    signal: new AbortController().signal,
    llmRunner: mockRunner,
  });

  assert.equal(finalState.fsm_state, 'COMPLETED');
  assert.equal(findLatestInterruptedRun(ws), null);

  const resumedCoderPrompt = capturedCoderPrompts[capturedCoderPrompts.length - 1] ?? '';
  assert.ok(resumedCoderPrompt.includes('## Continuation Context (Resumed After Interruption)'));
  assert.ok(resumedCoderPrompt.includes('Last checkpointed action'));
  assert.ok(resumedCoderPrompt.includes('app.js'));

  const reloaded = loadRunState(runDir);
  assert.ok(reloaded && reloaded.fsm_state === 'COMPLETED');

  // Verify main-chat completion report format
  const report = buildFinalRunReport(finalState, ['app.js']);
  assert.ok(report.includes('/orchestrator Completed'));
  assert.ok(report.includes('Create app.js module'));
  assert.ok(report.includes('`P0`') || report.includes('**P0**'));
  assert.ok(report.includes('`app.js`'));
  assert.ok(report.includes('### Role Usage'));
  assert.ok(report.includes('state.json'));
});

test('Transient 429 preserves non-terminal fsm_state + sessionId in continuation.json for auto-resume, and /orchestrator prompts support fileHistory rewind', async (t) => {
  const prevHome = process.env.ORTHOGON_HOME;
  const homeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-home-429-'));
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-429-ws-'));
  process.env.ORTHOGON_HOME = homeRoot;
  t.after(() => {
    if (prevHome === undefined) delete process.env.ORTHOGON_HOME;
    else process.env.ORTHOGON_HOME = prevHome;
    fs.rmSync(homeRoot, { recursive: true, force: true });
    fs.rmSync(ws, { recursive: true, force: true });
  });

  fs.writeFileSync(path.join(ws, 'existing.js'), 'original content\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'seed.js'), 'export const seed = 1;\n');
  assert.equal(isTransientUpstreamError(new Error('HTTP 429: Upstream rate limit exceeded')), true);
  assert.equal(isTransientUpstreamError(new Error('Invalid API schema syntax')), false);
  assert.equal(
    isRevertibleUserEntry({
      id: 'u_orch',
      role: 'user',
      text: '/orchestrator Build chronosq',
      turnKind: 'prompt',
    }),
    true,
  );

  const cfg = makeConfiguredConfig();
  let pauseExpOn429 = true;
  const toolOutputsSeen: string[] = [];

  const mockRunner: LlmRunner = async (params) => {
    if (params.modelId === 'exp-flash' && pauseExpOn429) {
      throw new Error('HTTP 429: Upstream rate limit exceeded, please retry later');
    }
    if (params.modelId === 'exp-flash') {
      return {
        text: JSON.stringify({
          query_answered: 'Mapped ws',
          relevant_files: [],
          callers_and_dependencies: [],
          build_and_test_commands: { build: null, typecheck: null, lint: null, test: null },
          risks_and_implicit_constraints: [],
          not_found: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(40, 20),
      };
    }
    if (params.modelId === 'res-haiku') {
      return {
        text: JSON.stringify({
          topic: 'deps',
          verified_dependencies: [],
          compatibility_constraints: [],
          unverified_gaps: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(30, 15),
      };
    }
    if (params.modelId === 'orch-opus') {
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: 'plan_1',
            name: 'submit_plan',
            arguments: {
              sizing_tier: 'small',
              execution_strategy: 'per_plan',
              rationale: 'Modify existing.js cleanly.',
              locked_contract_paths: [],
              phases: [
                {
                  phase_id: 'P0',
                  kind: 'mutation',
                  title: 'Update existing.js',
                  is_phase_zero: false,
                  depends_on: [],
                  owned_paths: ['existing.js'],
                  spec_summary: 'Update existing.js',
                  acceptance_criteria: ['existing.js updated'],
                  deterministic_checks: ['node -e "console.log(\'det check ok\')"'],
                },
              ],
              integration_checks: [],
              open_assumptions: [],
            },
          },
        ],
        stopReason: 'tool_use',
        usage: usage(100, 40),
      };
    }
    if (params.modelId === 'coder-sonnet') {
      const hasRead = params.messages.some((m) => m.role === 'tool' && m.toolName === 'read');
      const hasWrote = params.messages.some((m) => m.role === 'tool' && m.toolName === 'write');
      if (!hasRead) {
        return {
          text: '',
          thinking: '',
          toolCalls: [{ id: 'r1', name: 'read', arguments: { path: 'existing.js' } }],
          stopReason: 'tool_use',
          usage: usage(50, 20),
        };
      }
      if (!hasWrote) {
        return {
          text: '',
          thinking: '',
          toolCalls: [
            {
              id: 'w1',
              name: 'write',
              arguments: { path: 'existing.js', content: 'mutated by coder\n' },
            },
          ],
          stopReason: 'tool_use',
          usage: usage(60, 25),
        };
      }
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: 'po1',
            name: 'pass_over',
            arguments: {
              implemented_criteria: { updated: 'existing.js:1' },
              commands_run: [{ command: 'node -e "process.exit(0)"', exit_code: 0 }],
              notes_for_verifier: 'Updated',
            },
          },
        ],
        stopReason: 'tool_use',
        usage: usage(50, 20),
      };
    }
    return {
      text: JSON.stringify({
        verdict: 'PASS',
        criteria_audit: [{ criterion: 'updated', status: 'met', evidence: 'existing.js:1' }],
        defects: [],
        escalation_reason: null,
      }),
      thinking: '',
      toolCalls: [],
      stopReason: 'end_turn',
      usage: usage(40, 15),
    };
  };

  let fhState = createEmptyFileHistoryState();
  fhState = await fileHistoryMakeTurnSnapshot({
    sessionId: 'sess_429_restore',
    state: fhState,
    userEntryId: 'u_orch',
    workspaceCwd: ws,
    captureWorkspaceTree: true,
  });
  const trackMutation = createTurnMutationTracker({
    sessionId: 'sess_429_restore',
    workspaceCwd: ws,
    getState: () => fhState,
    setState: (next) => {
      fhState = next;
    },
  });

  // Run hits 429 on discovery -> throws, but leaves run non-terminal with sessionId in continuation.json
  await assert.rejects(
    () =>
      runAgentEngine({
        mode: 'orchestrator',
        userGoal: 'Update existing.js',
        config: cfg,
        workspaceCwd: ws,
        effort: 'medium',
        autoApprove: true,
        sessionId: 'sess_429_restore',
        onBeforeFileMutate: trackMutation,
        llmRunner: mockRunner,
      }),
    /HTTP 429/,
  );

  const interrupted = findLatestInterruptedRun(ws);
  assert.ok(interrupted !== null, '429 failure should remain resumable');
  const runDir = getRunDir(ws, interrupted.run_id);
  const cp = loadContinuationCheckpoint(runDir);
  assert.equal(cp?.sessionId, 'sess_429_restore');
  assert.equal(cp?.activeRole, 'explorer');
  pauseExpOn429 = false;

  // Resume with eventBus listening for Coder tool outputs & deterministic output
  const bus = new OrchestratorEventBus();
  bus.subscribe((ev) => {
    if (ev.type === 'node_status' && ev.role === 'coder' && ev.outputText) {
      toolOutputsSeen.push(ev.outputText);
    }
  });

  const finished = await resumeAgentRun({
    runId: interrupted.run_id,
    config: cfg,
    workspaceCwd: ws,
    effort: 'medium',
    sessionId: 'sess_429_restore',
    onBeforeFileMutate: trackMutation,
    eventBus: bus,
    llmRunner: mockRunner,
  });

  assert.equal(finished.fsm_state, 'COMPLETED');
  assert.equal(fs.readFileSync(path.join(ws, 'existing.js'), 'utf8'), 'mutated by coder\n');
  assert.ok(toolOutputsSeen.some((o) => o.includes('mutated by coder')));
  assert.ok(toolOutputsSeen.some((o) => o.includes('det check ok')));

  // Rewind via fileHistory restores existing.js back to pre-orchestrator state
  await fileHistoryRewind({
    sessionId: 'sess_429_restore',
    state: fhState,
    userEntryId: 'u_orch',
    workspaceCwd: ws,
    isSshWorkspace: false,
  });
  assert.equal(fs.readFileSync(path.join(ws, 'existing.js'), 'utf8'), 'original content\n');
});

test('roleRunner retries transient API errors visibly and throws RoleExecutionError when exhausted', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-role-retry-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));

  const cfg = makeConfiguredConfig();
  const gate = validateModeModelConfig(cfg, 'orchestrator');
  assert.equal(gate.ok, true);
  if (!gate.ok) throw new Error('Expected valid gate');
  const expBinding = gate.resolved.explorer!;

  const logs: string[] = [];
  let transientCalls = 0;
  const recoveringRunner: LlmRunner = async () => {
    transientCalls++;
    if (transientCalls < 3) {
      throw new Error('HTTP 503: upstream server_error');
    }
    return {
      text: 'Succeeded on third try',
      thinking: '',
      toolCalls: [],
      stopReason: 'end_turn',
      usage: usage(20, 10),
    };
  };

  const okRes = await runRoleSession({
    role: 'explorer',
    binding: expBinding,
    config: cfg,
    effort: 'low',
    systemPrompt: 'Sys',
    userPrompt: 'Usr',
    registry: new ToolRegistry(),
    workspaceCwd: ws,
    fileState: new FileStateCache(10),
    signal: new AbortController().signal,
    llmRunner: recoveringRunner,
    onLog: (l) => logs.push(l),
  });
  assert.equal(transientCalls, 3);
  assert.equal(okRes.finalText, 'Succeeded on third try');
  assert.ok(logs.some((l) => l.includes('retrying (1/2)')));
  assert.ok(logs.some((l) => l.includes('retrying (2/2)')));

  // Non-retryable error immediately throws RoleExecutionError without wasting retries
  let badCalls = 0;
  await assert.rejects(
    () =>
      runRoleSession({
        role: 'coder',
        binding: gate.resolved.coder!,
        config: cfg,
        effort: 'low',
        systemPrompt: 'Sys',
        userPrompt: 'Usr',
        registry: new ToolRegistry(),
        workspaceCwd: ws,
        fileState: new FileStateCache(10),
        signal: new AbortController().signal,
        llmRunner: async () => {
          badCalls++;
          throw new Error('Invalid API key');
        },
      }),
    (err: unknown) =>
      err instanceof RoleExecutionError &&
      err.role === 'coder' &&
      err.retryable === false &&
      err.causeMessage === 'Invalid API key',
  );
  assert.equal(badCalls, 1);
});

test('events applyOrchestratorEvent run_finished marks exact interruptedRole failed and stops all active nodes', () => {
  let tree = createInitialTreeViewState({
    runId: 'run_ev_err',
    mode: 'orchestrator',
    models: {
      orchestrator: 'm::o',
      researcher: 'm::r',
      explorer: 'm::e',
      plan_reviewer: 'm::pr',
      coder: 'm::c',
      verifier_medium: 'm::vm',
      verifier_high: 'm::vh',
    },
  });
  tree = applyOrchestratorEvent(tree, {
    type: 'node_status',
    role: 'orchestrator',
    status: 'active',
    detail: 'discovering',
  });
  tree = applyOrchestratorEvent(tree, {
    type: 'node_status',
    role: 'researcher',
    status: 'active',
    detail: 'researching...',
  });
  tree = applyOrchestratorEvent(tree, {
    type: 'node_status',
    role: 'explorer',
    status: 'passed',
    detail: '3 files',
  });
  tree = applyOrchestratorEvent(tree, {
    type: 'run_finished',
    fsmState: 'DISCOVERING',
    interruptedRole: 'researcher',
    summary: 'HTTP 429 rate limit',
  });

  assert.equal(tree.nodes.researcher.status, 'failed');
  assert.equal(tree.nodes.researcher.detail, 'interrupted');
  assert.ok(tree.nodes.researcher.logs.some((l) => l.includes('HTTP 429 rate limit')));
  assert.equal(tree.nodes.orchestrator.status, 'blocked');
  assert.equal(tree.nodes.explorer.status, 'passed');
});

test('AgentInterruptedError resumes exact interrupted agent: researcher after partial discovery and verifier during VERIFYING_PHASE', async (t) => {
  const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-exact-resume-'));
  t.after(() => fs.rmSync(ws, { recursive: true, force: true }));
  fs.writeFileSync(path.join(ws, 'README.md'), '# Demo\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'seed.js'), 'export const seed = 1;\n');
  fs.writeFileSync(path.join(ws, 'package.json'), '{"dependencies":{"example-third-party":"1.0.0"}}');

  const cfg = makeConfiguredConfig();
  let expCalls = 0;
  let resCalls = 0;
  let coderCalls = 0;
  let verCalls = 0;

  let failResearcher = true;
  let failVerifier = true;

  const mockRunner: LlmRunner = async (params) => {
    if (params.modelId === 'exp-flash') {
      expCalls++;
      return {
        text: JSON.stringify({
          query_answered: 'Mapped files',
          relevant_files: [],
          callers_and_dependencies: [],
          build_and_test_commands: { build: null, typecheck: null, lint: null, test: null },
          risks_and_implicit_constraints: [],
          not_found: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(40, 20),
      };
    }
    if (params.modelId === 'res-haiku') {
      resCalls++;
      if (failResearcher) {
        throw new Error('HTTP 502: Bad Gateway');
      }
      return {
        text: JSON.stringify({
          topic: 'deps',
          verified_dependencies: [],
          compatibility_constraints: [],
          unverified_gaps: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(30, 15),
      };
    }
    if (params.modelId === 'orch-opus') {
      return {
        text: '',
        thinking: '',
        toolCalls: [
          {
            id: 'plan_1',
            name: 'submit_plan',
            arguments: {
              sizing_tier: 'medium',
              execution_strategy: 'per_phase',
              rationale: 'Single phase needing verifier.',
              locked_contract_paths: ['mod.js'],
              phases: [
                {
                  phase_id: 'P0',
                  kind: 'mutation',
                  title: 'Write module',
                  is_phase_zero: true,
                  depends_on: [],
                  owned_paths: ['mod.js'],
                  spec_summary: 'Write mod.js',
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
        usage: usage(100, 40),
      };
    }
    if (params.modelId === 'review-opus') {
      return {
        text: JSON.stringify({
          verdict: 'APPROVE',
          grounding_check: { ungrounded_references: [] },
          stress_test_failure_modes: [
            { scenario: 'Missing export', severity: 'minor', affected_phase: 'P0' },
            { scenario: 'Syntax typo', severity: 'minor', affected_phase: 'P0' },
            { scenario: 'Empty workspace', severity: 'minor', affected_phase: 'P0' },
          ],
          required_revisions: [],
        }),
        thinking: '',
        toolCalls: [],
        stopReason: 'end_turn',
        usage: usage(50, 20),
      };
    }
    if (params.modelId === 'coder-sonnet') {
      coderCalls++;
      fs.writeFileSync(path.join(ws, 'mod.js'), 'export const x = 1;\n', 'utf8');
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
        usage: usage(70, 20),
      };
    }
    if (params.modelId === 'ver-med' || params.modelId === 'ver-high') {
      verCalls++;
      if (failVerifier) {
        throw new Error('HTTP 429: Rate limit on verifier');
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
        usage: usage(50, 20),
      };
    }
    throw new Error(`Unexpected model ${params.modelId}`);
  };

  // 1. Fails in parallel discovery on researcher (explorer already succeeded!)
  let firstInterrupt!: AgentInterruptedError;
  await assert.rejects(
    () =>
      runAgentEngine({
        mode: 'orchestrator',
        userGoal: 'Write mod.js and verify example-third-party APIs',
        config: cfg,
        workspaceCwd: ws,
        effort: 'medium',
        autoApprove: true,
        llmRunner: mockRunner,
      }),
    (err: unknown) => {
      assert.ok(err instanceof AgentInterruptedError);
      assert.equal(err.role, 'researcher');
      firstInterrupt = err;
      return true;
    },
  );
  assert.equal(expCalls, 1);

  // Resume -> must NOT re-run explorer (expCalls stays 1), then runs through to verifier where verifier fails
  failResearcher = false;
  let secondInterrupt!: AgentInterruptedError;
  await assert.rejects(
    () =>
      resumeAgentRun({
        runId: firstInterrupt.runId,
        config: cfg,
        workspaceCwd: ws,
        effort: 'medium',
        llmRunner: mockRunner,
      }),
    (err: unknown) => {
      assert.ok(err instanceof AgentInterruptedError);
      assert.equal(err.role, 'verifier');
      assert.equal(err.fsmState, 'VERIFYING_PHASE');
      secondInterrupt = err;
      return true;
    },
  );
  assert.equal(expCalls, 1, 'Explorer artifact was already saved and must not re-run');
  assert.equal(coderCalls, 1);

  // Resume again -> must resume directly on Verifier WITHOUT re-running Coder!
  failVerifier = false;
  const completed = await resumeAgentRun({
    runId: secondInterrupt.runId,
    config: cfg,
    workspaceCwd: ws,
    effort: 'medium',
    llmRunner: mockRunner,
  });
  assert.equal(completed.fsm_state, 'COMPLETED');
  assert.equal(coderCalls, 1, 'Coder must not re-run when resuming interrupted Verifier');
  assert.ok(verCalls > 3, 'Verifier retried and completed cleanly');
});
