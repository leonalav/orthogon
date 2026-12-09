import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { LlmRunner } from '../agent.js';
import type { OrthogonalisConfig } from '../config.js';
import type { EffortLevel } from '../effort.js';
import { ProviderBudgetExceededError, ProviderStreamError, runInjectedProviderAttempt, type ProviderAttemptBudget } from '../llm.js';
import type { ResolvedModelBinding } from '../orchestrator/configGate.js';
import { withRunLease } from '../orchestrator/runLease.js';
import { RoleExecutionError } from '../orchestrator/roleRunner.js';
import { writeFileAtomicSync } from '../orchestrator/stateStore.js';
import { calculateTurnCostUsd, type TurnTokenUsage } from '../usage.js';
import { inEngineerHelperScope } from './pdf.js';
import { openEngineer, setupEngineer, type EngineerIndex, type SetupOptions } from './index.js';
import { type EngineerSessionOptions } from './session.js';
import { bindEngineerVision } from './visual.js';

const capMs = 6 * 60 * 60 * 1000;
const defaultTargetMs = 3 * 60 * 60 * 1000;
const monotonicNow = () => Number(process.hrtime.bigint() / 1_000_000n);
const stateName = 'controller.json';
const sourceDirectory = 'evidence';
const supportsEngineerVision = (modelId: string) => /^(?:gemini-|claude-|(?:z-ai\/)?glm-|gpt-)/i.test(modelId);

export function engineerSchedule({ agentTimeoutSec = null, targetMs = defaultTargetMs }: {
  agentTimeoutSec?: number | null;
  targetMs?: number;
} = {}) {
  if (!Number.isSafeInteger(targetMs) || targetMs <= 0 ||
      (agentTimeoutSec !== null && (!Number.isFinite(agentTimeoutSec) || agentTimeoutSec < 0))) {
    throw new Error('Invalid engineering time limit.');
  }
  const deadline = Math.floor(Math.min(targetMs, capMs, agentTimeoutSec === null ? capMs : agentTimeoutSec * 1000));
  return { read: Math.floor(deadline * 0.15), rules: Math.floor(deadline * 0.25),
    'safe-draft': Math.floor(deadline * 0.45), improve: Math.floor(deadline * 0.60),
    reserve: Math.floor(deadline * 0.90), deadline };
}

const defaultBindings = ['read', 'rules', 'safe-draft', 'improve', 'review', 'fix', 'solve', 'alternatives'] as const;
export const engineerConfigurations = {
  A0: { native: true, setup: false, guard: false, rules: false, draft: false, review: false },
  A1: { native: false, setup: true, guard: true, rules: false, draft: false, review: false },
  A2: { native: false, setup: true, guard: true, rules: true, draft: false, review: false },
  A3: { native: false, setup: true, guard: true, rules: true, draft: true, review: false },
  A4: { native: false, setup: true, guard: true, rules: true, draft: true, review: true },
  A5: { native: false, setup: true, guard: true, rules: true, draft: true, review: true, alternatives: true },
} as const;
export type EngineerConfiguration = Exclude<keyof typeof engineerConfigurations, 'A0'>;
type ModelStage = typeof defaultBindings[number];
type Stage = 'setup' | ModelStage | 'hand-in' | 'done';
type Route = Pick<ResolvedModelBinding, 'alias'> & {
  modelId: string; providerId: string; kind: ResolvedModelBinding['provider']['kind']; endpoint: string;
};
type LabProfile = { kind: 'lab'; defaultBinding: string; stageBindings?: Partial<Record<ModelStage, string>> };
type ContestProfile = { kind: 'contest'; binding: string; submissionYaml: string; approvedEndpoint: string };
type Pricing = { inputPerMtok: number; outputPerMtok: number; cacheReadPerMtok?: number; cacheWritePerMtok?: number;
  inputTokenLimit?: number; source: string };
export type EngineerModelError = {
  stage: Stage;
  kind: 'stage' | 'vision';
  attempt?: number;
  maxRetries?: number;
  waitMs?: number;
  error: string;
  retryable?: boolean;
};
export type EngineerRunSettings = {
  configuration?: EngineerConfiguration;
  targetMs?: number;
  limits?: { calls?: number; tokens?: number; usd?: number };
  prices?: Record<string, Pricing>;
  evidenceTokens?: number;
  solveEffort?: EffortLevel;
  visionEffort?: EffortLevel;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  maxRetryWaitMs?: number;
};
type StartOptions = EngineerRunSettings & Omit<SetupOptions, 'runDir' | 'signal' | 'adapters' | 'inputAllowed'> & {
  runDir: string; outputRoot: string; profile: ContestProfile | LabProfile;
  agentTimeoutSec?: number | null;
};
type Environment = {
  config: OrthogonalisConfig; bindings: readonly ResolvedModelBinding[];
  now?: () => number; wallNow?: () => number;
  startedAt?: number;
  signal?: AbortSignal; llmRunner?: LlmRunner;
  onChange?: (state: EngineerRunState) => void;
  prepareInputs?: (signal: AbortSignal) => Promise<NonNullable<SetupOptions['additionalFiles']>>;
  syncOutputs?: (files: ReturnType<EngineerIndex['deliverableFiles']>, signal: AbortSignal) => Promise<void>;
  taskTool?: EngineerSessionOptions['taskTool'];
  taskTools?: EngineerSessionOptions['taskTools'];
  onToolError?: (stage: Stage, toolName: string, output: string) => void;
  onModelError?: (info: EngineerModelError) => void;
  inputAllowed?: SetupOptions['inputAllowed'];
  writeAllowed?: (absolutePath: string) => boolean;
};
type Manifest = Awaited<ReturnType<EngineerIndex['guard']>>;
type Attempt = { stage: ModelStage; model: string; input: number; outputCap: number; tokens: number; usd: number;
  status: 'reserved' | 'reported' | 'unreported'; usage?: TurnTokenUsage };
type Stop = 'deadline' | 'cancelled' | 'budget-exhausted' | 'stage-failed';
type TransitionOutcome = { to: Stage; reason: string };
type AlternativeTrigger = { kind: 'ambiguity' | 'conflict'; ruleId?: string; findingId?: string; factIds?: string[];
  reason: string; interpretations: string[] };
type AlternativeComparison = { trigger: AlternativeTrigger; baseline: Manifest; candidates: {
  id: string; interpretation: string; status: 'running' | 'complete' | 'interrupted'; manifest?: Manifest;
  files?: ReturnType<EngineerIndex['deliverableFiles']>;
}[]; selected: string; pendingPromotion?: string };
export type EngineerRunState = {
  version: 1; stage: Stage; task: string; inputRoot?: string; outputRoot: string;
  configuration?: EngineerConfiguration;
  profile: 'contest' | 'lab'; routes: Record<ModelStage, Route>;
  schedule: ReturnType<typeof engineerSchedule>; created: number; createdWall: number; elapsedMs: number;
  limits: NonNullable<StartOptions['limits']>; prices: Record<string, Pricing>; evidenceTokens: number;
  solveEffort?: EffortLevel; visionEffort?: EffortLevel;
  maxRetries?: number; retryBaseDelayMs?: number; maxRetryWaitMs?: number;
  spend: { attempts: Attempt[]; tokens: number; usd: number };
  transitions: { from: Stage; to: Stage; reason: string; elapsedMs: number }[];
  pendingTransition?: TransitionOutcome;
  issues: string[]; stop?: Stop; manifest?: Manifest;
  alternatives?: AlternativeComparison;
};

function endpoint(value: string) {
  const url = new URL(value);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
    throw new Error('Invalid engineering provider endpoint.');
  return url.href.replace(/\/+$/, '');
}

function route(binding: ResolvedModelBinding): Route {
  return { alias: binding.alias, providerId: binding.provider.id, modelId: binding.modelRef.modelId,
    kind: binding.provider.kind, endpoint: endpoint(binding.provider.baseUrl) };
}

function declaredModel(file: string) {
  const yaml = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  const declarations = yaml.split(/\r?\n/).filter(line => /^model_api\s*:/.test(line));
  const match = /^model_api\s*:\s*(?:'(google-cloud\/[a-z\d.-]+)'|"(google-cloud\/[a-z\d.-]+)"|(google-cloud\/[a-z\d.-]+))\s*(?:#.*)?$/.exec(declarations[0] ?? '');
  if (declarations.length !== 1 || !match) throw new Error('Contest requires one google-cloud model_api in submission.yaml.');
  return (match[1] || match[2] || match[3]).slice('google-cloud/'.length);
}

function selectBinding(bindings: Environment['bindings'], alias: string): ResolvedModelBinding {
  const matches = bindings.filter(binding => binding.alias === alias);
  if (matches.length !== 1) throw new Error('Expected one engineering binding for ' + alias + '.');
  return matches[0];
}

function resolveRoutes(profile: StartOptions['profile'], bindings: Environment['bindings']) {
  const routes = {} as EngineerRunState['routes'];
  const model = profile.kind === 'contest' ? declaredModel(profile.submissionYaml) : undefined;
  for (const stage of defaultBindings) {
    const alias = profile.kind === 'contest' ? profile.binding : profile.stageBindings?.[stage] ?? profile.defaultBinding;
    const selected = route(selectBinding(bindings, alias));
    if (profile.kind === 'contest' && (selected.modelId !== model || selected.kind !== 'custom' ||
      selected.endpoint !== endpoint(profile.approvedEndpoint))) {
      throw new Error('Contest requires the declared model and approved inference endpoint.');
    }
    routes[stage] = selected;
  }
  return routes;
}

function isContained(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return !relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep));
}

function readState(runDir: string): EngineerRunState {
  const state: EngineerRunState = JSON.parse(fs.readFileSync(path.join(runDir, stateName), 'utf8'));
  if (state.version !== 1) throw new Error('Unsupported engineering controller state.');
  return state;
}

function hasIndex(runDir: string) { return fs.existsSync(path.join(runDir, sourceDirectory, 'file-map.json')); }

export function readEngineerRun(runDir: string) {
  const state = readState(runDir);
  const index = hasIndex(runDir) ? openEngineer(path.join(runDir, sourceDirectory)) : undefined;
  return { ...state, files: index?.deliverableFiles(state.outputRoot) ?? [],
    findings: index?.reviewStatus(state.outputRoot).findings.filter(item => !item.resolved) ?? [] };
}

export async function startEngineerRun(options: StartOptions, environment: Environment) {
  const configuration = options.configuration ?? 'A4';
  if (!['A1', 'A2', 'A3', 'A4', 'A5'].includes(configuration)) throw new Error('Expected an Engineering Mode configuration A1–A5.');
  const parent = fs.realpathSync(path.dirname(options.runDir));
  const runDir = path.join(parent, path.basename(options.runDir));
  const outputRoot = fs.realpathSync(options.outputRoot);
  const inputRoot = options.root === undefined ? undefined : fs.realpathSync(options.root);
  if (isContained(outputRoot, runDir) || isContained(runDir, outputRoot) || (inputRoot && isContained(inputRoot, runDir)))
    throw new Error('Use a separate run folder outside the input and output roots.');
  const limits = options.limits ?? {};
  for (const [name, value] of Object.entries(limits)) {
    if (!Number.isFinite(value) || value < 0 || (name !== 'usd' && !Number.isSafeInteger(value)))
      throw new Error('Invalid engineering spend limit: ' + name);
  }
  for (const pricing of Object.values(options.prices ?? {})) {
    const prices = [pricing.inputPerMtok, pricing.outputPerMtok, pricing.cacheReadPerMtok ?? 0, pricing.cacheWritePerMtok ?? 0];
    if (!prices.every(price => Number.isFinite(price) && price >= 0) || !pricing.source ||
        (pricing.inputTokenLimit !== undefined && (!Number.isSafeInteger(pricing.inputTokenLimit) || pricing.inputTokenLimit < 1)))
      throw new Error('Invalid engineering model pricing.');
  }
  const evidenceTokens = options.evidenceTokens ?? 3000;
  if (!Number.isSafeInteger(evidenceTokens) || evidenceTokens < 16) throw new Error('Invalid evidence token limit.');
  if (options.maxRetries !== undefined && (!Number.isSafeInteger(options.maxRetries) || options.maxRetries < 0))
    throw new Error('Invalid engineering maxRetries.');
  if (options.retryBaseDelayMs !== undefined && (!Number.isFinite(options.retryBaseDelayMs) || options.retryBaseDelayMs < 0))
    throw new Error('Invalid engineering retryBaseDelayMs.');
  if (options.maxRetryWaitMs !== undefined && (!Number.isFinite(options.maxRetryWaitMs) || options.maxRetryWaitMs < 0))
    throw new Error('Invalid engineering maxRetryWaitMs.');
  const state: EngineerRunState = {
    version: 1, configuration, stage: 'setup', task: options.task, inputRoot, outputRoot, profile: options.profile.kind,
    routes: resolveRoutes(options.profile, environment.bindings), schedule: engineerSchedule(options),
    created: environment.startedAt ?? (environment.now ?? monotonicNow)(),
    createdWall: (environment.wallNow ?? Date.now)(), elapsedMs: 0,
    limits, evidenceTokens,
    ...(options.solveEffort ? { solveEffort: options.solveEffort } : {}),
    ...(options.visionEffort ? { visionEffort: options.visionEffort } : {}),
    ...(options.maxRetries !== undefined ? { maxRetries: options.maxRetries } : {}),
    ...(options.retryBaseDelayMs !== undefined ? { retryBaseDelayMs: options.retryBaseDelayMs } : {}),
    ...(options.maxRetryWaitMs !== undefined ? { maxRetryWaitMs: options.maxRetryWaitMs } : {}),
    prices: options.prices ?? {}, spend: { attempts: [], tokens: 0, usd: 0 }, transitions: [], issues: [],
  };
  fs.mkdirSync(runDir, { mode: 0o700 });
  return withRunLease(runDir, async () => {
    const inputs = path.join(runDir, 'additional-inputs.json');
    if (options.additionalFiles?.length) writeFileAtomicSync(inputs, JSON.stringify(
      options.additionalFiles.map(({ relativePath, bytes }) => ({ relativePath, data: bytes.toString('base64') }))));
    writeFileAtomicSync(path.join(runDir, stateName), JSON.stringify(state));
    return drive(runDir, environment);
  });
}

export async function resumeEngineerRun(runDir: string, environment: Environment) {
  const actual = fs.realpathSync(runDir);
  return withRunLease(actual, () => drive(actual, environment));
}

class StageStop extends Error {
  constructor(readonly reason: Stop) { super(reason); }
}

async function timebox<T>(remaining: () => number, parent: AbortSignal | undefined,
  work: (signal: AbortSignal, gate: () => void) => Promise<T>) {
  const controller = new AbortController();
  const stop = (reason: Stop) => controller.abort(new StageStop(reason));
  const cancel = () => stop('cancelled');
  const gate = () => {
    if (parent?.aborted) cancel();
    if (remaining() <= 0) stop('deadline');
    controller.signal.throwIfAborted();
  };
  parent?.addEventListener('abort', cancel, { once: true });
  const timer = setTimeout(() => stop('deadline'), Math.max(0, remaining()));
  let abort!: () => void;
  try {
    gate();
    const interruption = new Promise<never>((_, reject) => {
      abort = () => reject(controller.signal.reason);
      controller.signal.addEventListener('abort', abort, { once: true });
    });
    const output = await Promise.race([interruption, inEngineerHelperScope(controller.signal, () => work(controller.signal, gate))]);
    gate();
    return output;
  } finally {
    clearTimeout(timer);
    parent?.removeEventListener('abort', cancel);
    if (abort) controller.signal.removeEventListener('abort', abort);
    // Revoke the stage capability before the next stage starts.
    controller.abort(new StageStop('cancelled'));
  }
}

async function drive(runDir: string, environment: Environment) {
  let state: EngineerRunState = readState(runDir);
  const configuration = engineerConfigurations[state.configuration ?? 'A4'];
  const afterDraft = configuration.review ? 'review' : 'hand-in';
  const afterRules = configuration.draft ? 'safe-draft' : 'solve';
  const root = state.outputRoot;
  const now = environment.now ?? monotonicNow;
  const wallNow = environment.wallNow ?? (environment.now ? () => state.createdWall : Date.now);
  const resumedAt = now();
  const resumedElapsed = Math.max(state.elapsedMs, resumedAt - state.created, wallNow() - state.createdWall);
  const elapsed = () => Math.max(state.elapsedMs, resumedElapsed + Math.max(0, now() - resumedAt));
  const indexDir = path.join(runDir, sourceDirectory);
  let index = hasIndex(runDir) ? openEngineer(indexDir) : undefined;
  let persistenceError: unknown;
  function publish(next: EngineerRunState) {
    const committed = { ...next, elapsedMs: elapsed() };
    try {
      writeFileAtomicSync(path.join(runDir, stateName), JSON.stringify(committed));
    } catch (error) {
      persistenceError = error;
      throw error;
    }
    state = committed;
    if (environment.onChange) environment.onChange(structuredClone(state));
  }
  function transition(to: Stage, reason: string, patch: Partial<EngineerRunState> = {}) {
    publish({ ...state, ...patch, stage: to, pendingTransition: undefined,
      transitions: [...state.transitions, { from: state.stage, to, reason, elapsedMs: elapsed() }] });
  }
  function requireStageBinding(stage: ModelStage) {
    const expected = state.routes[stage];
    const binding = selectBinding(environment.bindings, expected.alias);
    if (JSON.stringify(route(binding)) !== JSON.stringify(expected)) throw new Error('Engineering model binding differs from the recorded route.');
    return structuredClone(binding);
  }
  function budget(stage: ModelStage, gate: () => void, signal: AbortSignal): ProviderAttemptBudget {
    return ({ inputTokens, maxOutputTokens }) => {
      gate();
      const { limits, spend } = state;
      const binding = state.routes[stage];
      const price = state.prices[binding.alias];
      const input = Math.max(1, Math.ceil(inputTokens));
      const inputRate = price ? Math.max(price.inputPerMtok, price.cacheReadPerMtok ?? 0, price.cacheWritePerMtok ?? 0) : 0;
      const outputRate = price?.outputPerMtok ?? 0;
      const inputCost = input * inputRate / 1_000_000;
      const dollars = limits.usd === undefined ? Infinity : limits.usd - spend.usd - inputCost;
      const byCost = outputRate > 0 ? Math.floor(dollars * 1_000_000 / outputRate) : Infinity;
      const allowance = Math.min(maxOutputTokens, (limits.tokens ?? Infinity) - spend.tokens - input, byCost);
      const billedAttempts = spend.attempts.filter(a => !(a.status === 'unreported' && a.tokens === 0)).length;
      if (billedAttempts >= (limits.calls ?? Infinity) || input > (price?.inputTokenLimit ?? Infinity) ||
          (limits.usd !== undefined && !price) || dollars < 0 || allowance < 1) {
        throw new ProviderBudgetExceededError('max_token_budget_exceeded', 'Engineering provider attempt cannot fit the recorded limits.');
      }
      const reservation: Attempt = { stage, model: binding.modelId, input, outputCap: allowance,
        tokens: input + allowance, usd: inputCost + allowance * outputRate / 1_000_000, status: 'reserved' };
      const position = spend.attempts.length;
      publish({ ...state, spend: { attempts: [...spend.attempts, reservation],
        tokens: spend.tokens + reservation.tokens, usd: spend.usd + reservation.usd } });
      return { maxOutputTokens: allowance, settle: (usage, meta) => {
        const latest = state.spend;
        if (signal.aborted || latest.attempts[position]?.status !== 'reserved') return;
        const tokens = usage ? usage.inputTokens + usage.cacheReadTokens + usage.cacheWriteTokens + usage.outputTokens + usage.reasoningTokens : 0;
        const reported = !!usage && !usage.isEstimated && tokens > 0;
        const cost = reported && price ? calculateTurnCostUsd(usage, {
          pricing: { ...price, cacheReadPerMtok: price.cacheReadPerMtok ?? price.inputPerMtok,
            cacheWritePerMtok: price.cacheWritePerMtok ?? price.inputPerMtok },
          contextWindow: price.inputTokenLimit ?? Number.MAX_SAFE_INTEGER, source: 'override',
        }).costUsd : null;
        const refundRateLimit = !reported && Boolean(meta?.rateLimited);
        const settled: Attempt = { ...reservation, status: reported ? 'reported' : 'unreported',
          tokens: reported ? tokens : (refundRateLimit ? 0 : reservation.tokens),
          usd: reported ? (cost ?? reservation.usd) : (refundRateLimit ? 0 : reservation.usd), usage };
        const attempts = [...latest.attempts];
        attempts[position] = settled;
        publish({ ...state, spend: { attempts, tokens: latest.tokens - reservation.tokens + settled.tokens,
          usd: latest.usd - reservation.usd + settled.usd } });
      } };
    };
  }
  const cutoff = (stage: Stage) => stage === 'setup' ? state.schedule.read :
    stage === 'hand-in' ? state.schedule.deadline :
    stage === 'review' || stage === 'fix' || stage === 'solve' || stage === 'alternatives' || stage === 'done' ? state.schedule.reserve : state.schedule[stage];
  async function alternativeTrigger(): Promise<AlternativeTrigger | undefined> {
    if (state.configuration !== 'A5') return;
    const facts = await index!.evidenceRecords('facts');
    for (const rule of await index!.evidenceRecords('rules')) {
      const alternative = rule.alternatives;
      if (alternative && alternative.factIds.every(id => facts.some(fact => fact.id === id && fact.status === 'verified'))) {
        return { kind: 'ambiguity', ruleId: rule.id, ...alternative };
      }
    }
    const review = index!.reviewStatus(root);
    for (const finding of review.findings.filter(item => !item.resolved && item.severity === 'Blocker')) {
      const rounds = review.repairs.filter(item => item.findingId === finding.id && ['accepted', 'rejected'].includes(item.status));
      if (rounds.length >= 2) return { kind: 'conflict', findingId: finding.id, reason: finding.explanation,
        interpretations: ['Rework the design to resolve this verified finding: ' + finding.explanation,
          'Develop an independent design using a materially different approach to resolve: ' + finding.explanation] };
    }
  }
  async function afterReview(reason: string): Promise<TransitionOutcome> {
    const trigger = await alternativeTrigger();
    if (!trigger || state.schedule.reserve - elapsed() < 1000 ||
        (state.limits.calls ?? Infinity) - state.spend.attempts.length < 2 ||
        (state.limits.tokens ?? Infinity) - state.spend.tokens < 2 ||
        (state.limits.usd !== undefined && (state.spend.usd >= state.limits.usd || !state.prices[state.routes.alternatives.alias])))
      return { to: 'hand-in', reason };
    return { to: 'alternatives', reason: 'source-backed-' + trigger.kind };
  }
  async function setup(signal?: AbortSignal, empty = false) {
    const pending = path.join(runDir, 'setup-pending');
    // This directory is owned by the controller and becomes visible only at publication.
    fs.rmSync(pending, { recursive: true, force: true });
    const extra = path.join(runDir, 'additional-inputs.json');
    const additionalFiles: NonNullable<SetupOptions['additionalFiles']> = !empty && fs.existsSync(extra)
      ? (JSON.parse(fs.readFileSync(extra, 'utf8')) as { relativePath: string; data: string }[])
        .map(({ relativePath, data }) => ({ relativePath, bytes: Buffer.from(data, 'base64') })) : [];
    if (signal && !empty && environment.prepareInputs) additionalFiles.push(...await environment.prepareInputs(signal));
    await setupEngineer({ root: empty ? undefined : state.inputRoot, runDir: pending, task: state.task,
      additionalFiles, signal, inputAllowed: environment.inputAllowed });
    signal?.throwIfAborted();
    fs.renameSync(pending, indexDir);
    index = openEngineer(indexDir);
  }

  if (configuration.draft && index && state.stage !== 'done') await index.draftAction(root, { action: 'recover' });
  for (;;) {
    const stage: Stage = state.stage;
    if (stage === 'done') return readEngineerRun(runDir);
    if (state.pendingTransition) {
      transition(state.pendingTransition.to, state.pendingTransition.reason);
      continue;
    }
    if (stage === 'hand-in') {
      let manifest: Manifest | undefined;
      try {
        if (!index) await setup(undefined, true);
        if (environment.syncOutputs && !environment.signal?.aborted) {
          await timebox(() => state.schedule.deadline - elapsed(), environment.signal,
            signal => environment.syncOutputs!(index!.deliverableFiles(root), signal));
        }
        manifest = await timebox(() => state.schedule.deadline - elapsed(), undefined,
          signal => index!.guard(root, { signal, issues: state.issues }));
      } catch (error) {
        if (!(error instanceof StageStop)) throw error;
        transition('done', 'guard-deadline', { issues: [...state.issues, 'Hand-in deadline elapsed before checks finished.'] });
        continue;
      }
      transition('done', manifest.status === 'passed' ? 'guard-passed' : 'guard-failed', { manifest });
      continue;
    }
    if (environment.signal?.aborted || elapsed() >= state.schedule.reserve) {
      const stop = environment.signal?.aborted ? 'cancelled' : 'deadline';
      transition('hand-in', stop, { stop, issues: [...state.issues, 'Interrupted stage: ' + stage] });
      continue;
    }
    let next: TransitionOutcome;
    try {
      next = await timebox(() => cutoff(stage) - elapsed(), environment.signal, async (signal, gate) => {
        if (stage === 'setup') {
          if (!index) await setup(signal);
          return { to: configuration.rules ? 'read' : 'solve', reason: 'file-map-ready' };
        }
        if (!index) throw new Error('Engineering file map is unavailable.');
        const binding = requireStageBinding(stage);
        const admitted = budget(stage, gate, signal);
        const pleInference = state.profile === 'contest';
        const options: EngineerSessionOptions = {
          binding, config: environment.config, llmRunner: environment.llmRunner, signal,
          gate, evidenceTokens: state.evidenceTokens, attemptBudget: admitted, pleInference,
          maxRetries: state.maxRetries, retryBaseDelayMs: state.retryBaseDelayMs, maxRetryWaitMs: state.maxRetryWaitMs,
          maxSteps: stage === 'solve' || stage === 'safe-draft' ? 28 : undefined,
          taskTool: stage === 'read' || stage === 'safe-draft' || stage === 'solve' ? environment.taskTool : undefined,
          taskTools: ['read', 'safe-draft', 'improve', 'solve', 'fix'].includes(stage) ? environment.taskTools : undefined,
          onToolError: environment.onToolError ? (name, output) => environment.onToolError!(stage, name, output) : undefined,
          onModelError: environment.onModelError ? info => environment.onModelError!({ stage, kind: 'stage', ...info }) : undefined,
          beforeTool: environment.writeAllowed ? (name, input) => {
            if ((name === 'engineer_write_output' || name === 'engineer_fix_write' ||
                name === 'engineer_draft' && ['write', 'remove'].includes(String(input.action))) &&
                !environment.writeAllowed!(path.resolve(root, String(input.path).replace(/^\//, '')))) {
              throw new Error('Engineering output is blocked by workspace permissions.');
            }
          } : undefined,
          vision: supportsEngineerVision(binding.modelRef.modelId)
            ? bindEngineerVision({
                modelId: binding.modelRef.modelId, provider: binding.provider, pleInference, attemptBudget: admitted,
                effort: state.visionEffort ?? 'low',
                maxRetries: state.maxRetries, retryBaseDelayMs: state.retryBaseDelayMs, maxRetryWaitMs: state.maxRetryWaitMs,
                onRetry: environment.onModelError ? info => environment.onModelError!({ stage, kind: 'vision', ...info, retryable: true }) : undefined,
              },
              environment.llmRunner && (request => runInjectedProviderAttempt(environment.llmRunner!, request))) : undefined,
          afterTool: (stage === 'safe-draft' || stage === 'solve') && environment.syncOutputs ? async (name, input) => {
            if (name === 'engineer_write_output' || (name === 'engineer_draft' && input.action === 'write' && !input.candidate))
              await environment.syncOutputs!(index!.deliverableFiles(root), signal);
          } : undefined,
        };
        if (stage === 'read' || stage === 'rules') {
          const result = await index.runSourceModel(root, stage, options, state.configuration === 'A5');
          gate();
          if (result.aborted) throw new StageStop('stage-failed');
          return stage === 'read' ? { to: 'rules', reason: 'read-finished' } : { to: afterRules, reason: 'rules-reviewed' };
        }
        if (stage === 'solve') {
          const result = await index.runDeliveryModel(root, options, configuration.rules, undefined, state.solveEffort ?? 'medium');
          gate();
          if (result.aborted) throw new StageStop('stage-failed');
          await environment.syncOutputs?.(index.deliverableFiles(root), signal);
          return { to: 'hand-in', reason: 'solve-finished' };
        }
        if (stage === 'safe-draft') {
          const status = await index.draftStatus(root);
          if (status.certification !== 'current') await index.runDraftModel(root, stage, options, state.solveEffort ?? 'medium');
          gate();
          await environment.syncOutputs?.(index.deliverableFiles(root), signal);
          const manifest = await index.guard(root, { signal });
          gate();
          if (manifest.status === 'passed') {
            if ((await index.draftStatus(root)).certification !== 'current') await index.draftAction(root, { action: 'checkpoint' }, signal);
            return elapsed() >= state.schedule.improve
              ? { to: afterDraft, reason: 'improvement-window-closed' } : { to: 'improve', reason: 'verified-draft' };
          }
          const reason = manifest.rules.some(rule => rule.classification === 'must-pass' && rule.status === 'unchecked')
            ? 'unchecked-must-pass' : manifest.rules.some(rule => rule.classification === 'must-pass' && rule.status !== 'passed')
              ? 'failed-must-pass' : 'incomplete-draft';
          return { to: afterDraft, reason };
        }
        if (stage === 'improve') {
          await index.runDraftModel(root, stage, options, state.solveEffort ?? 'medium');
          gate();
          await index.draftAction(root, { action: 'recover' }, signal);
          await environment.syncOutputs?.(index.deliverableFiles(root), signal);
          return { to: afterDraft, reason: 'improvement-finished' };
        }
        if (stage === 'alternatives') {
          const trigger = state.alternatives?.trigger ?? await alternativeTrigger();
          if (!trigger) return { to: 'hand-in', reason: 'no-alternative-trigger' };
          let comparison: AlternativeComparison = state.alternatives ?? {
            trigger, baseline: await index.guard(root, { signal }), candidates: [], selected: 'baseline',
          };
          if (comparison.pendingPromotion) {
            const proposed = comparison.candidates.find(item => item.id === comparison.pendingPromotion);
            if (proposed?.files && isDeepStrictEqual(proposed.files, index.deliverableFiles(root))) {
              comparison = { ...comparison, selected: proposed.id, pendingPromotion: undefined };
              publish({ ...state, alternatives: comparison });
            }
          }
          if (comparison.selected !== 'baseline') {
            await environment.syncOutputs?.(index.deliverableFiles(root), signal);
            return { to: 'hand-in', reason: 'alternative-compared' };
          }
          for (const [position, interpretation] of trigger.interpretations.entries()) {
            gate();
            const id = 'candidate-' + (position + 1);
            const prior = comparison.candidates.find(item => item.id === id);
            if (prior) {
              if (prior.status === 'running') {
                comparison = { ...comparison, candidates: comparison.candidates.map(item =>
                  item.id === id ? { ...item, status: 'interrupted' } : item) };
                publish({ ...state, alternatives: comparison });
              }
              continue;
            }
            const folder = path.join(runDir, 'alternatives', id);
            const evidence = path.join(folder, 'evidence');
            const candidateRoot = path.join(folder, 'output');
            comparison = { ...comparison, candidates: [...comparison.candidates, { id, interpretation, status: 'running' }] };
            publish({ ...state, alternatives: comparison });
            fs.mkdirSync(candidateRoot, { recursive: true });
            for (const file of index.deliverableFiles(root)) {
              const destination = path.join(candidateRoot, file.path);
              fs.mkdirSync(path.dirname(destination), { recursive: true });
              fs.copyFileSync(path.join(root, file.path), destination);
            }
            fs.cpSync(indexDir, evidence, { recursive: true });
            const candidateIndex = openEngineer(evidence);
            // Candidate writes and source receipts belong to its private workspace.
            const result = await candidateIndex.runDeliveryModel(candidateRoot, { ...options, afterTool: undefined,
              taskTool: undefined }, true, interpretation, state.solveEffort ?? 'medium');
            gate();
            const manifest = await index.compareAlternative(candidateRoot, signal);
            comparison = { ...comparison, candidates: comparison.candidates.map(item => item.id === id
              ? { ...item, status: result.aborted ? 'interrupted' : 'complete', manifest,
                files: candidateIndex.deliverableFiles(candidateRoot) } : item) };
            publish({ ...state, alternatives: comparison });
          }
          const winner = comparison.candidates.find(item => item.status === 'complete' && item.manifest?.status === 'passed');
          const unresolvedBlockers = index.reviewStatus(root).findings.some(item => item.severity === 'Blocker' && !item.resolved);
          if (comparison.baseline.status !== 'passed' && !unresolvedBlockers && winner &&
              comparison.candidates.every(item => item.status === 'complete')) {
            const candidateRoot = path.join(runDir, 'alternatives', winner.id, 'output');
            comparison = { ...comparison, pendingPromotion: winner.id };
            publish({ ...state, alternatives: comparison });
            const promoted = await index.promoteAlternative(root, candidateRoot, signal);
            comparison = { ...comparison, selected: promoted.status === 'promoted' ? winner.id : 'baseline', pendingPromotion: undefined };
            publish({ ...state, alternatives: comparison });
            if (promoted.status === 'promoted') {
              await environment.syncOutputs?.(index.deliverableFiles(root), signal);
            }
          }
          return { to: 'hand-in', reason: 'alternative-compared' };
        }
        const reviewOptions = { ...options, profile: state.profile, declaredModel: binding.modelRef.modelId,
          now: elapsed, deadline: state.schedule.reserve };
        if (stage === 'review') {
          if (!index.deliverableFiles(root).length) return afterReview('no-deliverables');
          for (let passes = 0; passes < 4; passes++) {
            const previous = index.reviewStatus(root);
            if (previous.consecutiveBlockerFree >= 2) return afterReview('two-blocker-free');
            if (previous.findings.some(item => !item.resolved) &&
                previous.attempts.length > 0 && state.transitions.at(-1)?.from !== 'fix')
              return { to: 'fix', reason: 'review-findings' };
            const review = await index.runReview(root, { ...reviewOptions, maxPasses: 1 });
            gate();
            if (review.findings.some(item => !item.resolved)) return { to: 'fix', reason: 'review-findings' };
            if (review.consecutiveBlockerFree >= 2) return afterReview('two-blocker-free');
          }
          return afterReview('review-incomplete');
        }
        const findings = index.reviewStatus(root).findings.filter(item => !item.resolved);
        let promoted = false;
        for (const finding of findings) {
          gate();
          let repair = await index.runFix(root, finding.id, reviewOptions);
          if (state.configuration === 'A5' && finding.severity === 'Blocker' && repair.status === 'rejected' &&
              index.reviewStatus(root).repairs.filter(item => item.findingId === finding.id).length < 2) {
            gate();
            repair = await index.runFix(root, finding.id, reviewOptions);
          }
          gate();
          if (repair.status === 'accepted') {
            await environment.syncOutputs?.(index.deliverableFiles(root), signal);
            promoted = true;
          }
        }
        return promoted ? { to: 'review', reason: 'repair-promoted' } : afterReview('findings-open');
      });
    } catch (error) {
      if (persistenceError) throw persistenceError;
      if (error instanceof ProviderBudgetExceededError || error instanceof ProviderStreamError) {
        environment.onModelError?.({
          stage,
          kind: 'stage',
          error: error.message,
          retryable: error instanceof ProviderStreamError ? error.retryable : false,
        });
      }
      const stop = error instanceof StageStop ? error.reason
        : error instanceof ProviderBudgetExceededError ? 'budget-exhausted' : 'stage-failed';
      if (stop === 'stage-failed' && !(error instanceof StageStop || error instanceof RoleExecutionError) && stage !== 'alternatives') throw error;
      if (configuration.draft && index && (stop !== 'cancelled' || stage === 'alternatives')) await index.draftAction(root, { action: 'recover' });
      if (stage === 'alternatives' && state.alternatives) publish({ ...state, alternatives: {
        ...state.alternatives, candidates: state.alternatives.candidates.map(item =>
          item.status === 'running' ? { ...item, status: 'interrupted' } : item),
      } });
      const onward = stop === 'deadline' && stage === 'read' ? 'rules'
        : stop === 'deadline' && stage === 'rules' ? afterRules
          : stop === 'deadline' && (stage === 'safe-draft' || stage === 'improve') ? afterDraft : 'hand-in';
      transition(onward, stop, { stop, issues: [...state.issues, 'Interrupted stage: ' + stage] });
      continue;
    }
    publish({ ...state, pendingTransition: next });
    transition(next.to, next.reason);
  }
}
