import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  createDefaultOrchestratorModelBindings,
  createDefaultPlanModelBindings,
  createEmptyConfig,
  loadConfig,
  type OrthogonalisConfig,
  saveConfig,
  setOrchestratorModelBindings,
  setPlanModelBindings,
  upsertProviderConfig,
} from '../src/core/config.js';
import { parseModeCommandArgs } from '../src/core/orchestrator/commandParser.js';
import {
  resolveModelAlias,
  validateModeModelConfig,
} from '../src/core/orchestrator/configGate.js';
import { ModeConfigGateError, runAgentEngine } from '../src/core/orchestrator/engine.js';

function makeTestConfigWithModels(): OrthogonalisConfig {
  let cfg = createEmptyConfig();
  cfg = upsertProviderConfig(cfg, {
    id: 'anthropic',
    kind: 'anthropic',
    name: 'Anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
    apiKey: 'sk-ant-test',
    selectedModels: ['claude-opus-4-6', 'claude-sonnet-4-6', 'claude-haiku-4-5'],
  });
  cfg = upsertProviderConfig(cfg, {
    id: 'google',
    kind: 'google',
    name: 'Google',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
    apiKey: 'AIza-test',
    selectedModels: ['gemini-2.5-flash'],
  });
  return cfg;
}

test('first-run config gate hard-blocks /orchestrator and /plan when required roles are missing or invalid', async (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-gate-'));
  const cfgPath = path.join(tmp, 'config.json');
  const prevEnv = process.env.ORTHOGON_CONFIG_PATH;
  process.env.ORTHOGON_CONFIG_PATH = cfgPath;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.ORTHOGON_CONFIG_PATH;
    else process.env.ORTHOGON_CONFIG_PATH = prevEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const cfg = makeTestConfigWithModels();

  const orchBlocked = validateModeModelConfig(cfg, 'orchestrator');
  assert.equal(orchBlocked.ok, false);
  if (!orchBlocked.ok) {
    assert.ok(orchBlocked.notice.includes('Cannot start /orchestrator'));
    assert.deepEqual(orchBlocked.missingRequired, [
      'orchestrator',
      'plan_reviewer',
      'explorer',
      'coder',
      'verifier_medium',
      'verifier_high',
    ]);
  }

  const planBlocked = validateModeModelConfig(cfg, 'plan');
  assert.equal(planBlocked.ok, false);
  if (!planBlocked.ok) {
    assert.ok(planBlocked.notice.includes('Cannot start /plan'));
    assert.deepEqual(planBlocked.missingRequired, ['planner', 'executor']);
  }

  // Engine itself refuses to run when gate fails
  await assert.rejects(
    () =>
      runAgentEngine({
        mode: 'orchestrator',
        userGoal: 'Build feature',
        config: cfg,
        workspaceCwd: tmp,
      }),
    (err: unknown) => err instanceof ModeConfigGateError && err.mode === 'orchestrator',
  );

  // Invalid / stale model alias is rejected
  const staleCfg = setPlanModelBindings(cfg, {
    planner: 'anthropic::nonexistent-model',
    executor: 'anthropic::claude-sonnet-4-6',
    explorer: null,
    verifier: null,
  });
  const staleCheck = validateModeModelConfig(staleCfg, 'plan');
  assert.equal(staleCheck.ok, false);
  if (!staleCheck.ok) {
    assert.equal(staleCheck.invalidBindings.length, 1);
    assert.equal(staleCheck.invalidBindings[0].role, 'planner');
  }

  // Valid /plan configuration (optional explorer & verifier disabled) passes cleanly
  const validPlanCfg = setPlanModelBindings(cfg, {
    planner: 'anthropic::claude-opus-4-6',
    executor: 'anthropic::claude-sonnet-4-6',
    explorer: null,
    verifier: null,
  });
  const validCheck = validateModeModelConfig(validPlanCfg, 'plan');
  assert.equal(validCheck.ok, true);
  if (validCheck.ok) {
    assert.equal(validCheck.resolved.planner?.modelRef.modelId, 'claude-opus-4-6');
    assert.equal(validCheck.resolved.explorer, null);
    assert.equal(validCheck.resolved.verifier, null);
  }
});

test('cross-mode config isolation: editing /plan never alters /orchestrator bindings and atomic save roundtrips', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'orthogon-iso-'));
  const cfgPath = path.join(tmp, 'config.json');
  const prevEnv = process.env.ORTHOGON_CONFIG_PATH;
  process.env.ORTHOGON_CONFIG_PATH = cfgPath;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.ORTHOGON_CONFIG_PATH;
    else process.env.ORTHOGON_CONFIG_PATH = prevEnv;
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  let cfg = makeTestConfigWithModels();
  const orchBindings = {
    ...createDefaultOrchestratorModelBindings(),
    orchestrator: 'anthropic::claude-opus-4-6',
    plan_reviewer: 'anthropic::claude-opus-4-6',
    explorer: 'google::gemini-2.5-flash',
    researcher: null,
    coder: 'anthropic::claude-sonnet-4-6',
    verifier_medium: 'anthropic::claude-sonnet-4-6',
    verifier_high: 'anthropic::claude-opus-4-6',
  };
  cfg = saveConfig(setOrchestratorModelBindings(cfg, orchBindings));

  const planBindings = {
    ...createDefaultPlanModelBindings(),
    planner: 'anthropic::claude-sonnet-4-6',
    executor: 'anthropic::claude-haiku-4-5',
    explorer: 'google::gemini-2.5-flash',
    verifier: 'anthropic::claude-sonnet-4-6',
  };
  cfg = saveConfig(setPlanModelBindings(cfg, planBindings));

  const reloaded = loadConfig();
  assert.deepEqual(reloaded.modes?.orchestrator.models, orchBindings);
  assert.deepEqual(reloaded.modes?.plan.models, planBindings);

  // Now mutate orchestrator and confirm plan stays byte-for-byte identical
  const updatedOrch = {
    ...orchBindings,
    coder: 'anthropic::claude-haiku-4-5',
  };
  saveConfig(setOrchestratorModelBindings(reloaded, updatedOrch));
  const reloaded2 = loadConfig();
  assert.equal(reloaded2.modes?.orchestrator.models.coder, 'anthropic::claude-haiku-4-5');
  assert.deepEqual(reloaded2.modes?.plan.models, planBindings);

  // Resolve unambiguous bare modelId as alias as well
  const resolved = resolveModelAlias(reloaded2, 'gemini-2.5-flash');
  assert.equal(resolved.ok, true);
  if (resolved.ok) {
    assert.equal(resolved.binding.modelRef.providerId, 'google');
  }
});

test('parseModeCommandArgs handles config, status, resume, --auto, and bare forms', () => {
  assert.deepEqual(parseModeCommandArgs('orchestrator', ''), { kind: 'bare', mode: 'orchestrator' });
  assert.deepEqual(parseModeCommandArgs('orchestrator', 'config'), { kind: 'config', mode: 'orchestrator' });
  assert.deepEqual(parseModeCommandArgs('plan', 'status'), { kind: 'status', mode: 'plan' });
  assert.deepEqual(parseModeCommandArgs('orchestrator', 'resume orch_123'), {
    kind: 'resume',
    mode: 'orchestrator',
    runId: 'orch_123',
  });
  assert.deepEqual(parseModeCommandArgs('orchestrator', 'inspect coder'), {
    kind: 'inspect',
    mode: 'orchestrator',
    role: 'coder',
  });
  assert.deepEqual(parseModeCommandArgs('orchestrator', '--auto build auth API'), {
    kind: 'run',
    mode: 'orchestrator',
    goal: 'build auth API',
    autoApprove: true,
  });
  assert.deepEqual(parseModeCommandArgs('plan', 'fix typo --auto'), {
    kind: 'run',
    mode: 'plan',
    goal: 'fix typo',
    autoApprove: true,
  });
});
