import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { LlmRunner } from '../src/core/agent.js';
import { createEmptyConfig, setOrchestratorModelBindings, upsertProviderConfig } from '../src/core/config.js';
import { parseModeCommandArgs } from '../src/core/orchestrator/commandParser.js';
import { buildFinalRunReport, resumeAgentRun, runAgentEngine } from '../src/core/orchestrator/engine.js';
import { OrchestratorEventBus } from '../src/core/orchestrator/events.js';
import { validateOrchestratorDecision, validateOrchestratorPlanPayload } from '../src/core/orchestrator/schema.js';
import { getRunDir, loadRunState, saveRunState } from '../src/core/orchestrator/stateStore.js';

function setup(t: TestContext) {
  const workspaceCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoint5-control-'));
  t.after(() => fs.rmSync(workspaceCwd, { recursive: true, force: true }));
  const models = ['planner', 'explorer', 'researcher', 'reviewer', 'coder', 'medium', 'high'];
  const config = setOrchestratorModelBindings(upsertProviderConfig(createEmptyConfig(), {
    id: 'mock', kind: 'openai', name: 'Mock', apiKey: 'test', baseUrl: 'https://example.test', selectedModels: models,
  }), { orchestrator: 'mock::planner', explorer: 'mock::explorer', researcher: 'mock::researcher',
    plan_reviewer: 'mock::reviewer', coder: 'mock::coder', verifier_medium: 'mock::medium', verifier_high: 'mock::high' });
  return { workspaceCwd, config, mode: 'orchestrator' as const, autoApprove: true, forceSnapshotFallback: true };
}

type Response = Awaited<ReturnType<LlmRunner>>;
function response(body: unknown = {}, toolCalls: Response['toolCalls'] = []): Response {
  return { text: JSON.stringify(body), thinking: '', toolCalls, stopReason: toolCalls.length ? 'tool_use' : 'end_turn',
    usage: { inputTokens: 10, cacheReadTokens: 3, cacheWriteTokens: 2, outputTokens: 4, reasoningTokens: 1, isEstimated: false } };
}
function tool(name: string, args: Record<string, unknown>) {
  return response({}, [{ id: name, name, rawArguments: JSON.stringify(args), arguments: args }]);
}
function plan(two = false) {
  return { sizing_tier: 'small', execution_strategy: 'per_phase', rationale: 'Complete the work',
    locked_contract_paths: [], integration_checks: [], open_assumptions: [],
    phases: (two ? ['P1', 'P2'] : ['P1']).map((id, i) => ({
      phase_id: id, is_phase_zero: false, kind: 'mutation', depends_on: i ? ['P1'] : [], title: `Implement ${id}`,
      owned_paths: [`${id}.js`], spec_summary: `Write ${id} module`, acceptance_criteria: [`${id} works`], deterministic_checks: [],
    })) };
}
const pass = () => response({ verdict: 'PASS', defects: [], criteria_audit: [], escalation_reason: null });
const handoff = () => tool('pass_over', { implemented_criteria: {}, notes_for_verifier: 'Implemented the module', commands_run: [] });

test('a one-attempt budget reserves durably before planner dispatch and forbids JSON repair', async (t) => {
  const opts = setup(t);
  const runId = 'one-call-budget';
  const eventBus = new OrchestratorEventBus();
  let calls = 0;
  let liveTokens = 0;
  eventBus.subscribe((event) => { if (event.type === 'node_status') liveTokens += event.tokensDelta ?? 0; });
  const state = await runAgentEngine({ ...opts, runId, userGoal: 'Implement module', maxTotalSteps: 1, eventBus,
    llmRunner: async () => {
      calls++;
      if (calls === 1) assert.equal(loadRunState(getRunDir(opts.workspaceCwd, runId))?.circuit_breaker.current_steps, 1);
      return response('Unstructured planning answer');
    } });
  assert.equal(calls, 1);
  assert.equal(state.fsm_state, 'BLOCKED_NEEDS_USER');
  assert.equal(state.circuit_breaker.current_steps, 1);
  assert.equal(state.telemetry.by_role.orchestrator?.calls, 1);
  assert.equal(state.telemetry.by_role.orchestrator?.cache_write_tokens, 2);
  assert.equal(liveTokens, 20);
  assert.match(buildFinalRunReport(state, []), /call budget|max_total_steps/i);
});

test('concurrent discovery siblings share one reservation, even while the first call has not returned', async (t) => {
  const opts = setup(t);
  fs.writeFileSync(path.join(opts.workspaceCwd, 'service.js'), 'export const port = 1;');
  let calls = 0;
  const state = await runAgentEngine({ ...opts, userGoal: 'Use FastAPI and investigate supported APIs', maxTotalSteps: 1,
    llmRunner: async ({ modelId }) => {
      calls++;
      await new Promise<void>((resolve) => setImmediate(resolve));
      return modelId === 'explorer' ? response({ query_answered: 'ok', relevant_files: [], callers_and_dependencies: [],
        build_and_test_commands: { build: null, typecheck: null, lint: null, test: null }, risks_and_implicit_constraints: [], not_found: [],
      }) : response({ topic: 'FastAPI', verified_dependencies: [], compatibility_constraints: [], unverified_gaps: [] });
    } });
  assert.equal(calls, 1);
  assert.equal(state.fsm_state, 'BLOCKED_NEEDS_USER');
  assert.equal(state.discovery.explorer_artifacts.length + state.discovery.researcher_artifacts.length, 1);
});

test('resume discovery uses the same manifest-aware research routing as an initial run', async (t) => {
  const opts = setup(t);
  fs.writeFileSync(path.join(opts.workspaceCwd, 'package.json'), JSON.stringify({ dependencies: { tzdata: '1.0.0' } }));
  fs.writeFileSync(path.join(opts.workspaceCwd, 'service.js'), 'export const port = 1;');
  const bindings = (researcher: string | null) => setOrchestratorModelBindings(opts.config, {
    orchestrator: 'mock::planner', explorer: 'mock::explorer', researcher,
    plan_reviewer: 'mock::reviewer', coder: 'mock::coder', verifier_medium: 'mock::medium', verifier_high: 'mock::high',
  });
  const paused = await runAgentEngine({ ...opts, config: bindings(null), userGoal: 'Use tzdata', maxTotalSteps: 2,
    llmRunner: async ({ modelId }) => {
      if (modelId === 'explorer') {
        return response({ query_answered: 'ok', relevant_files: [], callers_and_dependencies: [],
          build_and_test_commands: { build: null, typecheck: null, lint: null, test: null }, risks_and_implicit_constraints: [], not_found: [] });
      }
      assert.equal(modelId, 'planner');
      return tool('submit_decision', { nextAction: 'block_needs_user', userQuestion: 'Confirm the tzdata target?',
        missingInputs: ['tzdata target'] });
    } });
  assert.equal(paused.fsm_state, 'BLOCKED_NEEDS_USER');
  assert.equal(paused.discovery.explorer_artifacts.length, 1);
  assert.equal(paused.budget_pause, undefined);
  const calls: string[] = [];
  const resumed = await resumeAgentRun({ ...opts, config: bindings('mock::researcher'), runId: paused.run_id,
    userReply: 'Confirm the installed tzdata target', budgetOverride: { maxTotalSteps: 3 },
    llmRunner: async ({ modelId }) => {
      calls.push(modelId);
      if (modelId === 'researcher') {
        return response({ topic: 'tzdata', verified_dependencies: [], compatibility_constraints: [], unverified_gaps: [] });
      }
      return response(plan());
    } });
  assert.ok(calls.includes('researcher'),
    `resume skipped required tzdata research: ${calls.join(', ')}; fsm=${resumed.fsm_state}; phases=${resumed.phases.length}; mode=${resumed.mode}; explorers=${resumed.discovery.explorer_artifacts.length}; researchers=${resumed.discovery.researcher_artifacts.length}`);
});

test('provider errors consume the attempt slot; a regular reply cannot authorize more calls', async (t) => {
  const opts = setup(t);
  let calls = 0;
  const llmRunner: LlmRunner = async () => {
    calls++;
    throw new Error('temporarily unavailable');
  };
  const blocked = await runAgentEngine({ ...opts, userGoal: 'Implement module', maxTotalSteps: 1, llmRunner });
  assert.equal(blocked.fsm_state, 'BLOCKED_NEEDS_USER');
  assert.equal(calls, 1);
  assert.equal(blocked.circuit_breaker.current_steps, 1);
  const refused = await resumeAgentRun({ ...opts, runId: blocked.run_id, userReply: 'Continue anyway', llmRunner });
  assert.equal(refused.fsm_state, 'BLOCKED_NEEDS_USER');
  assert.equal(calls, 1);
});

test('two engine instances cannot resume and spend the same run concurrently', async (t) => {
  const opts = setup(t);
  const runId = 'exclusive-resume';
  const paused = await runAgentEngine({ ...opts, runId, userGoal: 'Implement module', maxTotalSteps: 1,
    llmRunner: async () => response('needs JSON repair') });
  assert.equal(paused.fsm_state, 'BLOCKED_NEEDS_USER');
  let entered!: () => void;
  let unblock!: () => void;
  const inProvider = new Promise<void>((r) => { entered = r; });
  const release = new Promise<void>((r) => { unblock = r; });
  const args = { ...opts, runId, budgetOverride: { maxTotalSteps: 2 }, llmRunner: async () => {
    entered();
    await release;
    return response(plan());
  } };
  const first = resumeAgentRun(args);
  await inProvider;
  try {
    await assert.rejects(resumeAgentRun({ ...args, budgetOverride: { maxTotalSteps: 3 },
      llmRunner: async () => response(plan()) }), /run is already active/i);
  } finally { unblock(); }
  await first;
  await assert.rejects(runAgentEngine({ ...opts, runId, userGoal: 'Cannot reset', llmRunner: async () => response(plan()) }), /already exists/i);
});

test('an input estimate that cannot fit blocks without spending a provider attempt', async (t) => {
  const opts = setup(t);
  let calls = 0;
  const state = await runAgentEngine({ ...opts, userGoal: 'Implement module', maxTokenBudget: 10,
    llmRunner: async () => { calls++; return response(plan()); } });
  assert.equal(calls, 0);
  assert.equal(state.circuit_breaker.current_steps, 0);
  assert.equal(state.fsm_state, 'BLOCKED_NEEDS_USER');
  assert.match(buildFinalRunReport(state, []), /token budget|max_token_budget/i);
});

test('one owner stop lists both a prerequisite and a spent call budget', async (t) => {
  const opts = setup(t);
  let calls = 0;
  const state = await runAgentEngine({ ...opts, userGoal: 'Implement module', maxTotalSteps: 1,
    llmRunner: async () => { calls++; return tool('submit_decision', { nextAction: 'block_needs_user',
      userQuestion: 'Where is the Python interpreter?', missingInputs: ['Python interpreter'] }); } });
  assert.equal(calls, 1);
  assert.equal(state.fsm_state, 'BLOCKED_NEEDS_USER');
  assert.match(buildFinalRunReport(state, []), /Python interpreter/);
  assert.match(buildFinalRunReport(state, []), /call budget|max_total_steps/i);
  assert.ok(state.missingInputs?.some((input) => /call budget|max_total_steps/i.test(input)));
});

test('explicit budget increase resumes the same paused verifier without touching accepted phases', async (t) => {
  const opts = setup(t);
  const calls: string[] = [];
  let coders = 0;
  const runner: LlmRunner = async ({ modelId }) => {
    calls.push(modelId);
    if (modelId === 'planner') return response(plan(true));
    if (modelId === 'coder') {
      const phase = ++coders;
      fs.writeFileSync(path.join(opts.workspaceCwd, `P${phase}.js`), `export const x = ${phase};\n`);
      return handoff();
    }
    return pass();
  };
  const blocked = await runAgentEngine({ ...opts, userGoal: 'Implement two modules', maxTotalSteps: 4, llmRunner: runner });
  assert.deepEqual(calls, ['planner', 'coder', 'medium', 'coder']);
  assert.equal(blocked.fsm_state, 'BLOCKED_NEEDS_USER');
  assert.deepEqual(blocked.phases.map((p) => p.status), ['verified', 'verifying']);
  const resumed = await resumeAgentRun({ ...opts, runId: blocked.run_id, budgetOverride: { maxTotalSteps: 5 }, llmRunner: runner });
  assert.deepEqual(calls, ['planner', 'coder', 'medium', 'coder', 'medium']);
  assert.equal(resumed.fsm_state, 'COMPLETED');
  assert.equal(resumed.run_id, blocked.run_id);
  assert.equal(resumed.user_goal, blocked.user_goal);
  assert.deepEqual(resumed.phases[0], blocked.phases[0]);
  assert.equal(resumed.circuit_breaker.current_steps, 5);
});

test('a budget stop before escalation resumes the original blocking decision instead of rerunning the coder', async (t) => {
  const opts = setup(t);
  const calls: string[] = [];
  const runner: LlmRunner = async ({ modelId, messages }) => {
    calls.push(modelId);
    if (modelId === 'planner' && messages.some((m) => m.content.includes('Escalation Triggered'))) {
      assert.ok(messages.some((m) => m.content.includes('UNRESOLVED_INTERPRETER')));
      return tool('submit_decision', { nextAction: 'block_needs_user', userQuestion: 'Supply the interpreter?', missingInputs: ['Interpreter'] });
    }
    if (modelId === 'planner') return response(plan());
    return tool('escalate_blocker', { reason: 'UNRESOLVED_INTERPRETER', suggested_change: 'Use installed Python', affected_contracts: [] });
  };
  const blocked = await runAgentEngine({ ...opts, userGoal: 'Implement module', maxTotalSteps: 2, llmRunner: runner });
  assert.equal(blocked.fsm_state, 'BLOCKED_NEEDS_USER');
  assert.deepEqual(calls, ['planner', 'coder']);
  const resumed = await resumeAgentRun({ ...opts, runId: blocked.run_id, budgetOverride: { maxTotalSteps: 4 }, llmRunner: runner });
  assert.deepEqual(calls, ['planner', 'coder', 'planner']);
  assert.equal(resumed.userQuestion, 'Supply the interpreter?');
  assert.equal(resumed.phases[0].attempt_history.length, 1);
});

test('a budget stop before integration repair preserves findings and resumes the repair before verifying again', async (t) => {
  const opts = setup(t);
  const calls: string[] = [];
  const runner: LlmRunner = async ({ modelId, messages }) => {
    calls.push(modelId);
    if (modelId === 'planner') return response({ ...plan(), integration_checks: ['node -e "process.exit(0)"'] });
    if (modelId === 'coder') {
      const repair = calls.filter((c) => c === 'coder').length > 1;
      if (repair) assert.ok(messages.some((m) => m.content.includes('INTEGRATION_MISSING_WIRING')));
      fs.writeFileSync(path.join(opts.workspaceCwd, 'P1.js'), `export const x = ${repair ? 1 : 0};\n`);
      return handoff();
    }
    if (modelId === 'high' && calls.filter((c) => c === 'high').length === 1) {
      return response({ verdict: 'LOCAL_FAIL', defects: [{ id: 'I1', severity: 'blocking', category: 'wiring', location: 'P1.js:1',
        description: 'INTEGRATION_MISSING_WIRING', required_fix: 'Fix the wiring' }], criteria_audit: [], escalation_reason: null });
    }
    return pass();
  };
  const blocked = await runAgentEngine({ ...opts, userGoal: 'Implement module', maxTotalSteps: 4, llmRunner: runner });
  assert.equal(blocked.fsm_state, 'BLOCKED_NEEDS_USER');
  assert.deepEqual(calls, ['planner', 'coder', 'medium', 'high']);
  const resumed = await resumeAgentRun({ ...opts, runId: blocked.run_id, budgetOverride: { maxTotalSteps: 6 }, llmRunner: runner });
  assert.deepEqual(calls, ['planner', 'coder', 'medium', 'high', 'coder', 'high']);
  assert.deepEqual(resumed.phases, blocked.phases);
  assert.equal(resumed.fsm_state, 'COMPLETED');
});

test('a cycle is rejected in a plan and an escalation replan, naming affected phase IDs', () => {
  const cycle = plan(true);
  cycle.phases[0].depends_on = ['P2'];
  for (const validated of [validateOrchestratorPlanPayload(cycle), validateOrchestratorDecision({ nextAction: 'replan', plan: cycle })]) {
    assert.equal(validated.ok, false);
    if (!validated.ok) assert.match(validated.errors.join('\n'), /cycle.*P1.*P2/i);
  }
});

test('legacy unresolved dependencies fail closed without invoking integration, even if a phase says skipped', async (t) => {
  const opts = setup(t);
  const controller = new AbortController();
  const paused = await runAgentEngine({ ...opts, userGoal: 'Implement two modules', signal: controller.signal,
    llmRunner: async ({ modelId }) => {
      if (modelId === 'planner') return response(plan(true));
      controller.abort();
      return response();
    } });
  const runDir = getRunDir(opts.workspaceCwd, paused.run_id);
  paused.fsm_state = 'EXECUTING_PHASE';
  paused.phases[0] = { ...paused.phases[0], status: 'skipped' };
  paused.integration_verification.required = true;
  saveRunState(runDir, paused);
  let calls = 0;
  const final = await resumeAgentRun({ ...opts, runId: paused.run_id,
    llmRunner: async () => { calls++; return pass(); } });
  assert.equal(calls, 0);
  assert.notEqual(final.fsm_state, 'COMPLETED');
  assert.match(buildFinalRunReport(final, []), /unresolved.*P1.*P2/i);
});

test('plan review receives observed source and can read, and revision keeps the actual rejected plan', async (t) => {
  const opts = setup(t);
  fs.writeFileSync(path.join(opts.workspaceCwd, 'contract.js'), 'export const importantContract = "PROOF_SEEN_BY_PLANNER";\n');
  fs.writeFileSync(path.join(opts.workspaceCwd, 'second.js'), 'export const second = "PROOF_REQUESTED_BY_REVIEWER";\n');
  let planning = 0;
  let reviewing = 0;
  const state = await runAgentEngine({ ...opts, userGoal: 'Implement a module with the contract',
    llmRunner: async ({ modelId, messages, tools }) => {
      const text = messages.map((m) => m.content).join('\n');
      if (modelId === 'explorer') return response({ query_answered: 'ok', relevant_files: [], callers_and_dependencies: [],
        build_and_test_commands: { build: null, typecheck: null, lint: null, test: null }, risks_and_implicit_constraints: [], not_found: [],
      });
      if (modelId === 'planner') {
        planning++;
        if (planning === 1) return tool('read', { path: 'contract.js' });
        if (planning === 2) return tool('submit_plan', { ...plan(), sizing_tier: 'medium', rationale: 'UNIQUE_REJECTED_RATIONALE_KEEP_ONLY_IN_PLANNING' });
        assert.match(text, /UNIQUE_REJECTED_RATIONALE_KEEP_ONLY_IN_PLANNING/);
        assert.match(text, /PROOF_SEEN_BY_PLANNER/);
        assert.match(text, /REVIEWER_REQUIRED_DETAIL/);
        return response({ ...plan(), sizing_tier: 'medium', rationale: 'REVISED_IRRELEVANT_TO_CODER_RATIONALE' });
      }
      if (modelId === 'reviewer') {
        reviewing++;
        assert.match(text, /PROOF_SEEN_BY_PLANNER/);
        assert.ok(tools?.some((def) => def.name === 'read'));
        assert.ok(!tools?.some((def) => def.name === 'write' || def.name === 'shell'));
        if (reviewing === 1) return tool('read', { path: 'second.js' });
        if (reviewing === 2) assert.match(text, /PROOF_REQUESTED_BY_REVIEWER/);
        return response({ verdict: reviewing === 2 ? 'REVISE' : 'APPROVE',
          grounding_check: { ungrounded_references: [] }, stress_test_failure_modes: [], required_revisions: reviewing === 2
            ? [{ phase_id: 'P1', defect: 'REVIEWER_REQUIRED_DETAIL', concrete_fix: 'Use the signature' }] : [],
        });
      }
      if (modelId === 'coder') {
        assert.match(text, /PLAN\.md/);
        assert.doesNotMatch(text, /REVISED_IRRELEVANT_TO_CODER_RATIONALE/);
        assert.equal(text.split('P1 works').length - 1, 1);
        fs.writeFileSync(path.join(opts.workspaceCwd, 'P1.js'), 'export const x = true;\n');
        return handoff();
      }
      return pass();
    } });
  assert.equal(state.fsm_state, 'COMPLETED');
  assert.equal(planning, 3);
  assert.equal(reviewing, 3);
});

test('hydrating a trimmed retry reconstructs current assignment and pending findings', async (t) => {
  const opts = setup(t);
  const controller = new AbortController();
  let coders = 0;
  const defect = { id: 'D-1', severity: 'blocking', category: 'bug', location: 'P1.js:1',
    description: 'LATEST_KNOWN_BUG', required_fix: 'Export 42', evidence: 'Incorrect value' };
  const paused = await runAgentEngine({ ...opts, userGoal: 'Goal: QUIETLY_FIX_THE_MODULE', signal: controller.signal,
    llmRunner: async ({ modelId }) => {
      if (modelId === 'planner') return response(plan());
      if (modelId === 'coder') {
        if (++coders === 1) {
          fs.writeFileSync(path.join(opts.workspaceCwd, 'P1.js'), 'export const x = 0;\n');
          return handoff();
        }
        controller.abort();
        return response();
      }
      return response({ verdict: 'LOCAL_FAIL', defects: [defect], criteria_audit: [], escalation_reason: null });
    } });
  assert.equal(paused.fsm_state, 'ABORTED');
  const runDir = getRunDir(opts.workspaceCwd, paused.run_id);
  fs.writeFileSync(path.join(runDir, 'coder-session-P1.json'), JSON.stringify([
    { role: 'system', content: 'Prior coder system prompt' },
    { role: 'user', content: '## Verification Retry\nLATEST_KNOWN_BUG (old, trimmed retry alone)' },
    { role: 'assistant', content: 'Did not finish the current attempt yet.' },
  ]));
  const final = await resumeAgentRun({ ...opts, runId: paused.run_id, llmRunner: async ({ modelId, messages }) => {
    if (modelId === 'coder') {
      const text = messages.filter((m) => m.role === 'user').map((m) => m.content).join('\n');
      assert.match(text, /QUIETLY_FIX_THE_MODULE/);
      assert.match(text, /P1 works/);
      assert.match(text, /LATEST_KNOWN_BUG/);
      assert.equal(text.split('LATEST_KNOWN_BUG').length - 1, 1);
      fs.writeFileSync(path.join(opts.workspaceCwd, 'P1.js'), 'export const x = 42;\n');
      return handoff();
    }
    return pass();
  } });
  assert.equal(final.fsm_state, 'COMPLETED');
});

test('a declared exact command is harness-owned; unchanged resume reuses it but final integration reruns it', async (t) => {
  const opts = setup(t);
  const eventBus = new OrchestratorEventBus();
  const label = 'workspace-original-environment-test';
  const launches: Array<{ scope: string; reused: boolean; stdout: string }> = [];
  const gates = { requiredCommands: [label], exact: { [label]: {
    executable: process.execPath, cwd: opts.workspaceCwd,
    args: ['-e', 'process.stdout.write(process.env.CHECKPOINT5_PINNED)'],
    env: { ...process.env, CHECKPOINT5_PINNED: 'exact-process-env' }, externalInputs: [],
  } } };
  eventBus.subscribe((e) => {
    if (e.type === 'deterministic_gate' && e.output.command === label) {
      launches.push({ scope: e.scope, reused: e.reused, stdout: e.output.stdout.trim() });
    }
  });
  const runner: LlmRunner = async ({ modelId, messages }) => {
    if (modelId === 'planner') return response(plan());
    if (modelId === 'coder') {
      assert.ok(messages.some((m) => m.content.includes(label)));
      fs.writeFileSync(path.join(opts.workspaceCwd, 'P1.js'), 'export const x = 1;\n');
      return handoff();
    }
    assert.ok(messages.some((m) => m.content.includes('exact-process-env')));
    return pass();
  };
  const paused = await runAgentEngine({ ...opts, userGoal: 'Implement and test module', eventBus, gates, llmRunner: runner, maxTotalSteps: 2 });
  assert.equal(paused.fsm_state, 'BLOCKED_NEEDS_USER');
  assert.deepEqual(launches, [{ scope: 'phase', reused: false, stdout: 'exact-process-env' }]);
  const done = await resumeAgentRun({ ...opts, runId: paused.run_id, budgetOverride: { maxTotalSteps: 4 }, eventBus, gates, llmRunner: runner });
  assert.equal(done.fsm_state, 'COMPLETED');
  assert.deepEqual(launches, [
    { scope: 'phase', reused: false, stdout: 'exact-process-env' },
    { scope: 'phase', reused: true, stdout: 'exact-process-env' },
    { scope: 'integration', reused: false, stdout: 'exact-process-env' },
  ]);
});

test('only an applicable passing test can waive the independent verifier for a tiny edit', async (t) => {
  for (const coversPhaseAcceptance of [false, true]) {
    const opts = setup(t);
    const taskPlan = plan();
    const command = 'check module';
    taskPlan.phases[0].deterministic_checks = [command];
    let verifiers = 0;
    const state = await runAgentEngine({ ...opts, userGoal: 'Implement module', gates: { exact: { [command]: {
      executable: process.execPath, cwd: opts.workspaceCwd, coversPhaseAcceptance,
      args: ['-e', "if (require('node:fs').readFileSync('P1.js', 'utf8') !== 'const x = 1;\\n') process.exit(1)"],
    } } }, llmRunner: async ({ modelId }) => {
      if (modelId === 'planner') return response(taskPlan);
      if (modelId === 'coder') {
        fs.writeFileSync(path.join(opts.workspaceCwd, 'P1.js'), 'const x = 1;\n');
        return handoff();
      }
      verifiers++;
      return pass();
    } });
    assert.equal(state.fsm_state, 'COMPLETED');
    assert.equal(verifiers, coversPhaseAcceptance ? 0 : 1);
  }
});

test('a clean annotation repair runs a focused Python signature probe and does not repeat the broad gate', async (t) => {
  const python = spawnSync('python', ['-c', 'import sys; print(sys.executable)'], { encoding: 'utf8' });
  if (python.status !== 0 || !python.stdout.trim()) return t.skip('Python interpreter unavailable');
  const opts = setup(t);
  const eventBus = new OrchestratorEventBus();
  const checked: string[] = [];
  eventBus.subscribe((e) => { if (e.type === 'deterministic_gate') checked.push(e.output.command); });
  const moduleName = 'service.py';
  const broadLabel = 'broad source check';
  const interpreter = { executable: python.stdout.trim(), env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' }, externalInputs: [] };
  const taskPlan = plan();
  taskPlan.phases[0].owned_paths = [moduleName];
  taskPlan.phases[0].deterministic_checks = [broadLabel];
  let coders = 0;
  const result = await runAgentEngine({ ...opts, userGoal: 'Implement the contract', eventBus,
    gates: { python: interpreter, exact: { [broadLabel]: { ...interpreter, cwd: opts.workspaceCwd,
      args: ['-B', '-c', "compile(open('service.py').read(), 'service.py', 'exec')"],
    } } },
    llmRunner: async ({ modelId, messages }) => {
      const prompt = messages.map((m) => m.content).join('\n');
      if (modelId === 'planner') return response(taskPlan);
      if (modelId === 'coder') {
        const repaired = ++coders > 1;
        fs.writeFileSync(path.join(opts.workspaceCwd, moduleName),
          `def get_total(value=1)${repaired ? ' -> int' : ''}:\n    return value\n\nCUMULATIVE_ONLY = 123\n` + '# context not part of the repair\n'.repeat(28));
        return handoff();
      }
      if (coders === 1) return response({ verdict: 'LOCAL_FAIL', criteria_audit: [], escalation_reason: null, defects: [{
        id: 'R1', severity: 'blocking', category: 'contract_violation', location: `${moduleName}:1`,
        description: 'get_total needs the frozen return annotation', required_fix: 'Annotate get_total with -> int',
      }] });
      assert.match(prompt, /Narrow Signature Retry/);
      assert.match(prompt, /Verified return annotation and import/);
      assert.doesNotMatch(prompt, /CUMULATIVE_ONLY/);
      return pass();
    } });
  assert.deepEqual(checked, [broadLabel, 'Python return signature: service.py:1 (get_total)']);
  assert.equal(result.fsm_state, 'COMPLETED');
  assert.deepEqual(result.phases[0].attempt_history.at(-1)?.verifier_routing_reasons, ['focused_signature_retry']);
});

test('resume budget flags require explicit safe positive integers', () => {
  assert.deepEqual(parseModeCommandArgs('orchestrator', 'resume my_run --max-calls 96 --max-tokens 1800000'), {
    kind: 'resume', mode: 'orchestrator', runId: 'my_run', budgetOverride: { maxTotalSteps: 96, maxTokenBudget: 1800000 },
  });
  assert.equal(parseModeCommandArgs('orchestrator', 'resume --max-calls 1.5').kind, 'invalid');
  assert.equal(parseModeCommandArgs('orchestrator', 'resume --max-calls 0').kind, 'invalid');
});
