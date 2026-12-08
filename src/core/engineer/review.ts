import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { performance } from 'node:perf_hooks';
import { isDeepStrictEqual } from 'node:util';
import { writeFileAtomicSync } from '../orchestrator/stateStore.js';
import { withRunLease } from '../orchestrator/runLease.js';
import { getSupportedEfforts } from '../effort.js';
import type { ToolDefinition } from '../tools/types.js';
import type { EngineerIndex } from './index.js';
import { RunEvidence, type FactInput } from './evidence.js';
import { exactPath, type ParseOutput } from './outputs.js';
import { paginate, sha256 } from './pagination.js';
import { runEngineerSession, type EngineerSessionOptions } from './session.js';
import type { DeliverableSnapshot, EngineerDraft } from './draft.js';
import type { CheckInput } from './checks.js';
import type { Locator } from './types.js';
import { normalizeQuantity, type Quantity } from './units.js';

export const FRESH_EYES_PROMPT = 'Fresh-eyes check. Re-read every cited must-pass and governing source in full using engineer_read and follow continuations. Read deliverables with engineer_review_output. Read the current sourced rules, coverage and deliverable paths using engineer_review_evidence. Recalculate independently using exact source and output operands with engineer_review_compare. Look for omitted clauses, exceptions, wrong revisions, unit slips and discrepancies across deliverables. Return a single JSON object with a findings array, including an empty array only after completing the review. Each finding requires severity (Blocker, Should fix, or Minor), category (revision, omission, units, agreement, or other), ruleId or omittedRequirement, explanation, sources and outputs (arrays of exact citations with fileId, sha256, record, offset, locator, quote). Supply calculationId from engineer_review_compare for units and agreement findings.';
export const FIX_PROMPT = 'Fix. Address only the selected finding. Read current sources and deliverables. Write the minimal changes to the candidate. The harness will repeat the independent finding check and the complete hand-in checks before publication.';
export const reviewEvidenceKinds = ['findings', 'review-attempts', 'repairs'] as const;
export type ReviewEvidenceKind = typeof reviewEvidenceKinds[number];

type Severity = 'Blocker' | 'Should fix' | 'Minor';
const severityRank: Record<Severity, number> = { Blocker: 2, 'Should fix': 1, Minor: 0 };
type Category = 'revision' | 'omission' | 'units' | 'agreement' | 'other';
type ComparisonInput = {
  left: FactInput;
  right: FactInput;
  relation: 'equal' | 'at-least' | 'at-most';
  tolerance: Quantity;
};
type Comparison = {
  id: string;
  input: ComparisonInput;
  status: 'passed' | 'failed';
  delta: number;
  unit: string;
  left: number;
  right: number;
};
type FindingInput = {
  severity: Severity;
  category: Category;
  ruleId?: string;
  omittedRequirement?: string;
  explanation: string;
  sources: FactInput[];
  outputs: FactInput[];
  calculationId?: string;
};
type Finding = FindingInput & { id: string; comparison?: Comparison; resolved?: boolean };
type Attempt = {
  id: string;
  model: string;
  effort: string;
  status: 'running' | 'completed' | 'incomplete' | 'invalid' | 'failed' | 'interrupted';
  consecutiveBlockerFree: number;
  findings: string[];
  invalid?: unknown[];
  coverage?: Awaited<ReturnType<RunEvidence['coverage']>>;
  unreadDeliverables?: string[];
  comparisons?: Comparison[];
  diagnostic?: string;
  snapshot?: string;
};
type Repair = { id: string; findingId: string; status: 'running' | 'rejected' | 'accepted' | 'interrupted'; candidate?: string; diagnostic?: string };
type ReviewState = {
  root: string;
  attempts: Attempt[];
  findings: Finding[];
  repairs: Repair[];
  consecutiveBlockerFree: number;
  stopReason?: 'two-blocker-free' | 'deadline' | 'cancelled' | 'pass-limit' | 'repair-cap';
  repairCap?: number;
};
export interface ReviewOptions extends EngineerSessionOptions {
  profile?: 'contest' | 'lab';
  declaredModel?: string;
  maxPasses?: number;
  repairCap?: number;
  deadline?: number;
  now?: () => number;
}

class ReviewExpiration extends Error {
  constructor(readonly reason: 'deadline' | 'cancelled') { super(reason); }
}

function timebox(options: ReviewOptions) {
  const now = options.now ?? (() => performance.now());
  const controller = new AbortController();
  const abort = (reason: 'deadline' | 'cancelled') => controller.abort(new ReviewExpiration(reason));
  const cancel = () => abort('cancelled');
  options.signal?.addEventListener('abort', cancel, { once: true });
  if (options.signal?.aborted) cancel();
  const until = options.deadline;
  const timer = until === undefined ? undefined : setTimeout(() => abort('deadline'),
    Math.max(0, Math.min(2_147_483_647, until - now())));
  const gate = () => {
    if (until !== undefined && now() >= until) abort('deadline');
    controller.signal.throwIfAborted();
  };
  return { signal: controller.signal, gate, close: () => {
    if (timer) clearTimeout(timer);
    options.signal?.removeEventListener('abort', cancel);
  } };
}

async function within<T>(signal: AbortSignal, run: () => Promise<T>) {
  signal.throwIfAborted();
  let abort!: () => void;
  const interrupted = new Promise<never>((_, reject) => {
    abort = () => reject(signal.reason);
    signal.addEventListener('abort', abort, { once: true });
  });
  try { return await Promise.race([run(), interrupted]); }
  finally { signal.removeEventListener('abort', abort); }
}

const object = { type: 'object', additionalProperties: true };
const cursor = { budget: { type: 'integer', minimum: 16 }, continuation: { type: 'string' } };
function tool(name: string, description: string, properties: Record<string, unknown>, required: string[],
  run: (input: Record<string, unknown>) => Promise<string> | string): ToolDefinition {
  return { name, description, inputSchema: { type: 'object', properties, required, additionalProperties: false },
    activityKind: 'read', isReadOnly: () => true, isConcurrencySafe: () => false,
    execute: async input => {
      try {
        const output = await run(input);
        return { output, activityTitle: name, isError: output.startsWith('{"error":') || undefined, skipOutputTruncation: true };
      } catch (error) { return { output: JSON.stringify({ error: String(error) }), activityTitle: name, isError: true }; }
    } };
}

function page(kind: string, values: unknown[], input: Record<string, unknown>, identity: string) {
  return paginate(values.map((value, recordIndex) => {
    const text = JSON.stringify(value);
    return { fileId: kind, recordIndex, record: { kind: 'text', text }, start: 0, end: text.length };
  }), sha256(JSON.stringify([identity, kind, values])).slice(0, 24), input.continuation, input.budget);
}

function coverageHas(coverage: Attempt['coverage'], cite: FactInput) {
  return coverage?.find(item => item.fileId === cite.fileId)?.covered.some(item =>
    item.record === cite.record && item.ranges.some(([start, end]) => start <= (cite.offset ?? -1) && end >= (cite.offset ?? -1) + cite.quote.length));
}

export class EngineerReview {
  private readonly directory: string;
  private readonly stateFile: string;
  constructor(runDir: string, private readonly index: EngineerIndex, private readonly draft: EngineerDraft, private readonly parse: ParseOutput) {
    this.directory = path.join(runDir, 'review');
    this.stateFile = path.join(this.directory, 'state.json');
  }

  private state(): ReviewState | undefined {
    return fs.existsSync(this.stateFile) ? JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) : undefined;
  }

  private save(state: ReviewState) { writeFileAtomicSync(this.stateFile, JSON.stringify(state)); }

  status(root: string) {
    const state = this.state();
    if (state && state.root !== fs.realpathSync(root)) throw new Error('Review is bound to a different output root.');
    return state ?? { attempts: [], findings: [], repairs: [], consecutiveBlockerFree: 0 };
  }

  records(kind: ReviewEvidenceKind) {
    const state = this.state();
    return kind === 'findings' ? state?.findings ?? [] : kind === 'review-attempts' ? state?.attempts ?? [] : state?.repairs ?? [];
  }

  handIn(root: string) {
    const state = this.state();
    if (!state || state.root !== fs.realpathSync(root)) return undefined;
    const openFindings = state.findings.filter(item => !item.resolved);
    return {
      stopReason: state.stopReason,
      consecutiveBlockerFree: state.consecutiveBlockerFree,
      openFindings,
      openBlockers: openFindings.filter(item => item.severity === 'Blocker'),
      lastAttempt: state.attempts.at(-1)?.status,
    };
  }

  private async scoped(root: string, id: string, gate: () => void) {
    const base = path.join(this.directory, id);
    const sources = this.index.scopedEvidence(path.join(base, 'sources'));
    const solverCoverage = await this.index.evidenceRecords('coverage');
    const rules = await this.index.evidenceRecords('rules');
    const facts = await this.index.evidenceRecords('facts');
    const references = new Set(rules.flatMap(rule => rule.evidence));
    const cited = facts.filter(fact => references.has(fact.id));
    const governing = new Set([...solverCoverage.map(item => item.fileId), ...cited.map(fact => fact.fileId)]);
    for (const fileId of governing) sources.governing(fileId, 'Governing or cited source');
    const ruleView = rules.map(({ id, revision, requirement, classification, factIds, checkMethod, precedence, status }) => ({
      id, revision, requirement, classification, factIds, checkMethod, status,
      precedence: precedence && { status: precedence.status, factIds: precedence.factIds },
    }));
    const files = this.draft.files(root);
    const records: Record<string, Awaited<ReturnType<ParseOutput>>['records']> = Object.create(null);
    const entries = new Map<string, Awaited<ReturnType<ParseOutput>>['entry']>();
    const opened = new Set<string>();
    const outputEvidence = () => new RunEvidence(path.join(base, 'outputs'), id, [...entries.values()],
      key => records[key] ?? [], async () => { throw new Error('No reviewed output visual evidence.'); });
    const load = async (name: string) => {
      const relative = name?.replace(/^\//, '');
      const file = files.find(item => item.path === relative);
      if (!file) throw new Error('Path is outside the current deliverables.');
      const bytes = fs.readFileSync(await exactPath(root, file.path));
      if (sha256(bytes) !== file.sha256) throw new Error('Deliverable changed during review.');
      if (!entries.has(file.path)) {
        const parsed = await this.parse(file.path, bytes);
        gate();
        if (parsed.entry.status !== 'extracted') throw new Error('Deliverable did not parse.');
        entries.set(file.path, { ...parsed.entry, id: file.path });
        records[file.path] = parsed.records;
        outputEvidence().governing(file.path, 'Current deliverable');
      }
      return file;
    };
    const verify = async (cite: FactInput, kind: 'source' | 'output') => {
      if (!cite || typeof cite.quote !== 'string' || cite.visualId) throw new Error('An exact text or cell citation is required.');
      if (kind === 'source' && !governing.has(cite.fileId)) throw new Error('Source has not been marked for independent review.');
      if (kind === 'output') await load(cite.fileId);
      const ledger = kind === 'source' ? sources : outputEvidence();
      const fact = await ledger.verify(cite);
      if (fact.status !== 'verified' || !coverageHas(await ledger.coverage(), cite)) throw new Error('Citation does not match bytes read in this review.');
      if (cite.unitCitation && !coverageHas(await ledger.coverage(), { ...cite, ...cite.unitCitation }))
        throw new Error('The cited unit was not read in this review.');
      return fact;
    };
    const comparisons = new Map<string, Comparison>();
    const compare = async (input: ComparisonInput) => {
      const left = await verify(input.left, files.some(file => file.path === input.left.fileId) ? 'output' : 'source');
      const right = await verify(input.right, files.some(file => file.path === input.right.fileId) ? 'output' : 'source');
      const tolerance = normalizeQuantity(input.tolerance);
      if (!left.normalized || !right.normalized || !tolerance || tolerance.value < 0 ||
        left.normalized.dimension !== tolerance.dimension || right.normalized.dimension !== tolerance.dimension)
        throw new Error('Comparison requires compatible cited quantities and tolerance.');
      if (!['equal', 'at-least', 'at-most'].includes(input.relation)) throw new Error('Invalid comparison relation.');
      const delta = left.normalized.value - right.normalized.value;
      const limit = tolerance.value + Number.EPSILON * Math.max(Math.abs(left.normalized.value), Math.abs(right.normalized.value), tolerance.value) * 4;
      const passes = input.relation === 'equal' ? Math.abs(delta) <= limit : input.relation === 'at-least' ? delta >= -limit : delta <= limit;
      const id = sha256(JSON.stringify(input)).slice(0, 24);
      const result: Comparison = { id, input, status: passes ? 'passed' : 'failed', delta, unit: tolerance.unit,
        left: left.normalized.value, right: right.normalized.value };
      comparisons.set(id, result);
      return JSON.stringify({ id, status: result.status, delta, unit: tolerance.unit });
    };
    const sourceTools = this.index.reviewReadTools(sources);
    const tools = [
      ...sourceTools,
      tool('engineer_review_governing', 'Add a deciding source to this review and read every record.', { fileId: { type: 'string' } }, ['fileId'], input => {
        const fileId = input.fileId as string;
        sources.governing(fileId, 'Marked governing by reviewer');
        governing.add(fileId);
        return JSON.stringify({ fileId });
      }),
      tool('engineer_review_output', 'Read records of a current deliverable by exact path. Cite file ID as the returned relative path.', {
        path: { type: 'string' }, first: { type: 'integer', minimum: 0 }, last: { type: 'integer', minimum: 0 }, ...cursor,
      }, ['path'], async input => {
        const file = await load(input.path as string);
        const first = input.first as number | undefined ?? 0;
        const last = input.last as number | undefined ?? records[file.path].length - 1;
        if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 0 || last < first) throw new Error('Invalid output record range.');
        const result = paginate(records[file.path].slice(first, last + 1).map((record, i) =>
          ({ fileId: file.path, recordIndex: first + i, record, start: 0, end: record.text.length })),
        sha256(JSON.stringify([id, file, first, last])).slice(0, 24), input.continuation, input.budget);
        outputEvidence().recordRead(file.path, result);
        if (JSON.parse(result).items?.length) opened.add(file.path);
        return result;
      }),
      tool('engineer_review_evidence', 'Read this session’s sourced rules, facts, source coverage or current deliverable paths and digests.', {
        kind: { type: 'string', enum: ['rules', 'facts', 'coverage', 'deliverables'] }, ...cursor,
      }, ['kind'], async input => {
        const kind = input.kind as string;
        const list = kind === 'rules' ? ruleView : kind === 'facts' ? cited : kind === 'coverage' ? await sources.coverage() : kind === 'deliverables' ? files : undefined;
        if (!list) throw new Error('Unknown review collection.');
        return page(kind, list, input, id);
      }),
      tool('engineer_review_compare', 'Independently compare two exact quantity citations using equal, at-least or at-most and a unit-tagged tolerance. Include quantity {value,unit} in each citation.', {
        left: object, right: object, relation: { type: 'string', enum: ['equal', 'at-least', 'at-most'] }, tolerance: object,
      }, ['left', 'right', 'relation', 'tolerance'], input => compare(input as unknown as ComparisonInput)),
    ].map(item => ({ ...item, execute: async (input: Record<string, unknown>, context: Parameters<ToolDefinition['execute']>[1]) => {
      gate();
      const result = await item.execute(input, context);
      gate();
      return result;
    } }));
    const finding = async (item: FindingInput) => {
      if (!item || !['Blocker', 'Should fix', 'Minor'].includes(item.severity) ||
        !['revision', 'omission', 'units', 'agreement', 'other'].includes(item.category) ||
        typeof item.explanation !== 'string' || !item.explanation.trim() ||
        (item.ruleId ? !rules.some(rule => rule.id === item.ruleId) : typeof item.omittedRequirement !== 'string' || !item.omittedRequirement.trim()) ||
        !Array.isArray(item.sources) || !item.sources.length || !Array.isArray(item.outputs) || !item.outputs.length)
        throw new Error('Incomplete or unsupported finding.');
      await Promise.all(item.sources.map(cite => verify(cite, 'source')));
      await Promise.all(item.outputs.map(cite => verify(cite, 'output')));
      const comparison = item.calculationId ? comparisons.get(item.calculationId) : undefined;
      if (item.category === 'units' || item.category === 'agreement') {
        const operands = [comparison?.input.left, comparison?.input.right];
        if (comparison?.status !== 'failed' || !operands.every(operand =>
          [...item.sources, ...item.outputs].some(cite => isDeepStrictEqual(cite, operand))))
          throw new Error('Numeric finding needs a failing independent comparison tied to these citations.');
      }
      const anchors = (citations: FactInput[]) => [...new Set(citations.map(cite => JSON.stringify([cite.fileId, cite.record])))].sort();
      const key = sha256(JSON.stringify([item.category, item.ruleId ?? null, anchors(item.sources), anchors(item.outputs)])).slice(0, 24);
      return { ...item, id: key, comparison } satisfies Finding;
    };
    return { tools, sources, rules, finding, comparisons, unreadDeliverables: () => files.filter(file => !opened.has(file.path)).map(file => file.path) };
  }

  async run(root: string, options: ReviewOptions) {
    if (options.profile === 'contest' && options.declaredModel !== options.binding.modelRef.modelId)
      throw new Error('Contest review requires the single declared model.');
    const limit = options.maxPasses ?? 8;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid review pass limit.');
    fs.mkdirSync(this.directory, { recursive: true });
    return withRunLease(this.directory, async () => {
      const actual = fs.realpathSync(root);
      const state = this.state() ?? { root: actual, attempts: [], findings: [], repairs: [], consecutiveBlockerFree: 0 };
      if (state.root !== actual) throw new Error('Review is bound to a different output root.');
      for (const attempt of state.attempts.filter(item => item.status === 'running')) {
        attempt.status = 'interrupted';
        state.consecutiveBlockerFree = 0;
      }
      const time = timebox(options);
      const { gate } = time;
      const effort = getSupportedEfforts(options.binding.provider.kind, options.binding.modelRef.modelId).at(-1) ?? 'auto';
      let current: Attempt | undefined;
      try {
        gate();
        for (let count = 0; count < limit; count++) {
          gate();
          const files = this.draft.files(actual);
          const snapshot = sha256(JSON.stringify([files, (await this.index.evidenceRecords('rules')).map(rule => rule.revision)]));
          if (state.attempts.at(-1)?.snapshot !== snapshot) state.consecutiveBlockerFree = 0;
          if (state.consecutiveBlockerFree >= 2) break;
          current = { id: randomUUID(), model: options.binding.modelRef.modelId, effort, status: 'running',
            consecutiveBlockerFree: state.consecutiveBlockerFree, findings: [], snapshot };
          state.attempts.push(current);
          delete state.stopReason;
          this.save(state);
          try {
            const scope = await this.scoped(actual, current.id, gate);
            gate();
            const result = await within(time.signal, () =>
              runEngineerSession(this.index, actual, FRESH_EYES_PROMPT, scope.tools, 'verifier', effort, { ...options, signal: time.signal }));
            gate();
            if (result.aborted) throw new Error('Reviewer session interrupted.');
            current.coverage = await scope.sources.coverage();
            current.unreadDeliverables = scope.unreadDeliverables();
            current.comparisons = [...scope.comparisons.values()];
            let response: { findings?: unknown } | undefined;
            try { response = JSON.parse(result.finalText); } catch { /* Recorded below. */ }
            if (!Array.isArray(response?.findings)) {
              current.status = 'invalid';
              current.diagnostic = 'Reviewer did not return a JSON findings array.';
              current.invalid = [result.finalText];
            } else {
              const invalid: unknown[] = [];
              for (const raw of response.findings) {
                gate();
                try {
                  const finding = await scope.finding(raw);
                  const existing = state.findings.findIndex(item => item.id === finding.id);
                  if (existing < 0) state.findings.push(finding);
                  else {
                    const prior = state.findings[existing];
                    state.findings[existing] = { ...finding, severity: severityRank[prior.severity] > severityRank[finding.severity] ? prior.severity : finding.severity };
                  }
                  if (!current.findings.includes(finding.id)) current.findings.push(finding.id);
                } catch (error) { invalid.push({ value: raw, diagnostic: String(error) }); }
              }
              if (invalid.length) current.invalid = invalid;
              const covered = current.coverage.every(item => item.status === 'complete') && !current.unreadDeliverables.length;
              current.status = invalid.length ? 'invalid' : covered ? 'completed' : 'incomplete';
            }
            gate();
            if (!isDeepStrictEqual(files, this.draft.files(actual)) ||
              !isDeepStrictEqual(scope.rules.map(rule => rule.revision), (await this.index.evidenceRecords('rules')).map(rule => rule.revision))) {
              current.status = 'incomplete';
              current.diagnostic = 'Rules or deliverables changed during review.';
            }
          } catch (error) {
            gate();
            current.status = 'failed';
            current.diagnostic = String(error);
          }
          const blockers = state.findings.some(item => item.severity === 'Blocker' && !item.resolved);
          state.consecutiveBlockerFree = current.status === 'completed' && !blockers ? state.consecutiveBlockerFree + 1 : 0;
          current.consecutiveBlockerFree = state.consecutiveBlockerFree;
          this.save(state);
          current = undefined;
        }
        state.stopReason = state.consecutiveBlockerFree >= 2 ? 'two-blocker-free' : 'pass-limit';
      } catch (error) {
        if (!(error instanceof ReviewExpiration)) throw error;
        state.stopReason = error.reason;
        if (current) {
          current.status = 'interrupted';
          current.consecutiveBlockerFree = 0;
          current.diagnostic = error.reason;
          state.consecutiveBlockerFree = 0;
        }
      } finally {
        time.close();
      }
      this.save(state);
      return state;
    });
  }

  async fix(root: string, findingId: string, options: ReviewOptions) {
    if (options.profile === 'contest' && options.declaredModel !== options.binding.modelRef.modelId)
      throw new Error('Contest repair requires the single declared model.');
    if (!this.state()) throw new Error('No review exists to fix.');
    return withRunLease(this.directory, () => this.fixLocked(root, findingId, options));
  }

  async loop(root: string, options: ReviewOptions) {
    const limit = options.maxPasses ?? 8;
    if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Invalid review pass limit.');
    let state = await this.run(root, { ...options, maxPasses: 1 });
    for (let pass = 1; pass < limit && state.stopReason === 'pass-limit'; pass++) {
      const finding = state.findings.find(item => item.severity === 'Blocker' && !item.resolved);
      if (finding) {
        const repair = await this.fix(root, finding.id, options);
        if (repair.status === 'cap-exhausted' || repair.status === 'interrupted') return this.state()!;
      }
      state = await this.run(root, { ...options, maxPasses: 1 });
    }
    return state;
  }

  private async fixLocked(root: string, findingId: string, options: ReviewOptions) {
    const state = this.state();
    if (!state) throw new Error('No review exists to fix.');
    if (state.root !== fs.realpathSync(root)) throw new Error('Review is bound to a different output root.');
    const finding = state.findings.find(item => item.id === findingId);
    if (!finding) throw new Error('Unknown finding.');
    for (const item of state.repairs.filter(item => item.status === 'running')) {
      const committed = this.draft.records('improvements').some(record => {
        const attempt = record as { repair?: string; status: string };
        return attempt.repair === item.id && attempt.status === 'promoted';
      });
      item.status = committed ? 'accepted' : 'interrupted';
      if (committed) {
        const resolved = state.findings.find(entry => entry.id === item.findingId);
        if (resolved) resolved.resolved = true;
      } else if (item.candidate) await this.draft.run(root, { action: 'recover' });
    }
    if (finding.resolved) {
      this.save(state);
      return { status: 'accepted', findingId };
    }
    const prior = state.repairs.filter(item => item.findingId === findingId);
    const cap = state.repairCap ?? options.repairCap ?? 2;
    if (!Number.isSafeInteger(cap) || cap < 1) throw new Error('Invalid repair cap.');
    state.repairCap = cap;
    if (prior.length >= cap) {
      state.stopReason = 'repair-cap';
      this.save(state);
      return { status: 'cap-exhausted', diagnostic: 'Repair cap exhausted.', findingId };
    }
    const time = timebox(options);
    const repair: Repair = { id: randomUUID(), findingId, status: 'running' };
    let requiredRule: string | undefined;
    const validation = { id: repair.id, gate: time.gate,
      verify: (staging: string, snapshot: DeliverableSnapshot) =>
        requiredRule ? Promise.resolve(undefined) : this.verifyRepair(staging, finding, time.gate, snapshot) };
    try {
      time.gate();
      state.repairs.push(repair);
      this.save(state);
      const begun = await this.draft.run(root, { action: 'begin' }, time.signal, validation) as { candidate: string };
      repair.candidate = begun.candidate;
      this.save(state);
      const scope = await this.scoped(root, repair.id, time.gate);
      const tools = [...scope.tools, ...createFixTools(this.index, root, begun.candidate, time)];
      if (finding.category === 'omission') tools.push(tool('engineer_fix_rule',
        'Add the omitted must-pass rule from an exact source citation in this finding. Supply the output path and locator where the governing quote will appear verbatim.',
        { id: { type: 'string' }, requirement: { type: 'string' }, source: { type: 'integer', minimum: 0 },
          path: { type: 'string' }, locator: object }, ['id', 'requirement', 'source', 'path', 'locator'], async input => {
          time.gate();
          const citation = finding.sources[input.source as number];
          const output = (input.path as string).replace(/^\//, '');
          if (!citation || !finding.outputs.some(item => item.fileId === output)) throw new Error('Use the exact source and affected output of this finding.');
          const id = input.id as string;
          const existing = (await this.index.evidenceRecords('rules')).find(rule => rule.id === id);
          const fact = await this.index.saveFact(citation);
          if (fact.status !== 'verified') throw new Error('Finding source is no longer verified.');
          if (existing && (existing.history.length !== 1 || existing.factIds.length !== 1 || existing.factIds[0] !== fact.id ||
            existing.reason !== 'Discovered during review ' + finding.id)) throw new Error('Select a new rule ID for the omission.');
          time.gate();
          if (!existing) await this.index.saveRule({ id, requirement: input.requirement as string, classification: 'must-pass',
            factIds: [fact.id], checkMethod: 'lookup', reason: 'Discovered during review ' + finding.id });
          const check: CheckInput = { id: 'review-' + finding.id, ruleId: id, kind: 'quote',
            path: output, locator: input.locator as Partial<Locator>, factId: fact.id };
          const result = await this.index.check(root, check);
          time.gate();
          requiredRule = id;
          return JSON.stringify({ rule: id, status: result.status, diagnostic: result.diagnostic });
        }));
      const result = await within(time.signal, () => runEngineerSession(this.index, root, FIX_PROMPT, tools, 'executor', 'medium',
        { ...options, signal: time.signal }, this.index.handIn.task + '\n\nSelected finding:\n' + JSON.stringify(finding)));
      time.gate();
      if (result.aborted) throw new Error('Repair session interrupted.');
      const finished = await this.draft.run(root, { action: 'finish', candidate: begun.candidate }, time.signal, validation);
      if ('status' in finished && finished.status === 'promoted') {
        repair.status = 'accepted';
        finding.resolved = true;
      } else {
        repair.status = 'rejected';
        repair.diagnostic = 'reason' in finished ? finished.reason : undefined;
      }
      this.save(state);
      return { status: repair.status, diagnostic: repair.diagnostic };
    } catch (error) {
      if (error instanceof ReviewExpiration) state.stopReason = error.reason;
      repair.status = 'interrupted';
      repair.diagnostic = String(error);
      this.save(state);
      if (repair.candidate) await this.draft.run(root, { action: 'recover' });
      return { status: 'interrupted', diagnostic: repair.diagnostic };
    } finally {
      time.close();
    }
  }

  private async verifyRepair(root: string, finding: Finding, gate: () => void, snapshot: DeliverableSnapshot) {
    if (finding.category === 'revision') {
      const matchingCheck = snapshot.checks.some(check => {
        if (check.ruleId !== finding.ruleId || check.status !== 'passed') return false;
        const evidence = check.evidence as { expected?: FactInput; path?: string; sha256?: string; locator?: Locator } | undefined;
        if (!evidence?.expected || !evidence.locator) return false;
        const expected = evidence.expected;
        const located = evidence.locator;
        return finding.sources.some(source => source.fileId === expected.fileId && source.sha256 === expected.sha256 &&
          source.quote === expected.quote && isDeepStrictEqual(source.locator, expected.locator)) &&
          finding.outputs.some(output => output.fileId === evidence.path?.replace(/^\//, '') && output.sha256 !== evidence.sha256 &&
            Object.entries(located).every(([key, value]) => ['startColumn', 'endColumn'].includes(key)
              || isDeepStrictEqual(value, (output.locator as unknown as Record<string, unknown>)[key])));
      });
      return matchingCheck ? undefined : 'No passing governing quote check matches the revised deliverable.';
    }
    if (!finding.comparison) return 'A deterministic finding check is required before automatic publication.';
    let changed = false;
    const resolve = async (cite: FactInput, original: number) => {
      if (!finding.outputs.some(output => isDeepStrictEqual(output, cite))) return original;
      if (!cite.quantity) throw new Error('Compared output is missing its quantity.');
      const location = (value: FactInput['locator']) => {
        if ('line' in value) return { line: value.line };
        return value;
      };
      const result = await this.index.reviewOperand(root, { kind: 'file', path: cite.fileId, unit: cite.quantity.unit,
        locator: location(cite.locator), unitLocator: cite.unitCitation && location(cite.unitCitation.locator) });
      gate();
      changed ||= (result.evidence as { sha256: string }).sha256 !== cite.sha256;
      return result.normalized.value;
    };
    const { input, left: oldLeft, right: oldRight } = finding.comparison;
    const [left, right] = await Promise.all([resolve(input.left, oldLeft), resolve(input.right, oldRight)]);
    const tolerance = normalizeQuantity(input.tolerance)!;
    const delta = left - right;
    const limit = tolerance.value + Number.EPSILON * Math.max(Math.abs(left), Math.abs(right), tolerance.value) * 4;
    const passes = input.relation === 'equal' ? Math.abs(delta) <= limit : input.relation === 'at-least' ? delta >= -limit : delta <= limit;
    if (!changed || !passes) return 'Independent comparison still fails after repair.';
  }
}

function createFixTools(index: EngineerIndex, root: string, candidate: string, time: ReturnType<typeof timebox>): ToolDefinition[] {
  return [tool('engineer_fix_write', 'Write a replacement file into the repair candidate.', {
    path: { type: 'string' }, text: { type: 'string' }, data: { type: 'string', description: 'Base64 binary file bytes.' },
  }, ['path'], async input => {
    time.gate();
    if ((typeof input.text === 'string') === (typeof input.data === 'string')) throw new Error('Supply either text or base64 data.');
    const result = await index.draftAction(root, { action: 'write', path: input.path as string,
      data: typeof input.data === 'string' ? input.data : Buffer.from(input.text as string).toString('base64'), completion: 'complete', candidate }, time.signal);
    return JSON.stringify(result);
  })];
}
