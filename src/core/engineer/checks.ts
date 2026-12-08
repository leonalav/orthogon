import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { EngineerIndex } from './index.js';
import { outputContract } from './handIn.js';
import { checkOutput, exactPath, type ParseOutput, type OutputResult } from './outputs.js';
import { sha256 } from './pagination.js';
import { normalizeQuantity, type NormalizedQuantity, type Quantity } from './units.js';
import { runEngineerHelper } from './pdf.js';
import type { Locator, SourceRecord } from './types.js';

type Operand = { kind: 'fact'; factId: string }
  | { kind: 'file'; path: string; locator: Partial<Locator>; unit: string; unitLocator?: Partial<Locator> }
  | { kind: 'geometry'; fileId: string; entity: string; query: 'length' | 'volume' };
type NumericCheck = { kind: 'calculation' | 'agreement'; operation?: 'identity' | 'add' | 'subtract'; relation?: 'at-least' | 'at-most' | 'equal';
  operands: Operand[]; target?: Operand; tolerance: Quantity };
type FormulaCheck = { kind: 'formula'; path: string; sheet: string; cell: string; tolerance: number };
type QuoteCheck = { kind: 'quote'; path: string; locator: Partial<Locator>; factId: string };
type ScheduleCheck = { kind: 'schedule'; path: string; countFact?: string; durationFact?: string;
  earliestFact?: string; latestFact?: string; staffingFact?: string };
export type CheckInput = { id: string; ruleId: string } & (NumericCheck | FormulaCheck | QuoteCheck | ScheduleCheck);
type ResolvedOperand = { original: Quantity; normalized: NormalizedQuantity; evidence: unknown };
type CheckResult = { id: string; ruleId: string; revision: string; status: 'passed' | 'failed' | 'unresolved' | 'unchecked'; evidence?: unknown; diagnostic?: string };
type SavedCheck = { definition: CheckInput; revision: string; result: CheckResult };
class UnresolvedMeasurement extends Error {
  constructor(message: string, readonly evidence: unknown) { super(message); }
}

function atomic(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const temporary = file + '.' + randomUUID() + '.tmp';
  try {
    fs.writeFileSync(temporary, JSON.stringify(value, null, 2), { flag: 'wx', mode: 0o600 });
    fs.renameSync(temporary, file);
  } finally { fs.rmSync(temporary, { force: true }); }
}

function locate(records: SourceRecord[], locator: Partial<Locator>, field?: SourceRecord['field']) {
  if (!locator || !Object.keys(locator).length) throw new Error('Exact source locator required.');
  const matches = records.filter(rec => rec.locator && Object.entries(locator).every(([key, value]) =>
    isDeepStrictEqual((rec.locator as Record<string, unknown>)[key], value)) && ['text', 'cell'].includes(rec.kind)
    && (field ? rec.field === field : !rec.field || rec.field === 'value') && rec.source !== 'ocr' && !['missing-cache', 'cached-error', 'blank'].includes(rec.state ?? ''));
  if (matches.length !== 1) throw new Error('Value missing or ambiguous at the exact locator.');
  return matches[0];
}

function cell(records: SourceRecord[], sheet: string, address: string, field: 'value' | 'formula') {
  return records.filter(record => record.locator && 'sheet' in record.locator && record.locator.sheet === sheet
    && record.locator.address === address && record.field === field);
}

export class EngineerChecks {
  private readonly directory: string;
  constructor(private readonly runDir: string, private readonly index: EngineerIndex, private readonly parse: ParseOutput) {
    this.directory = path.join(runDir, 'evidence', 'checks');
  }

  private file(id: string) { return path.join(this.directory, sha256(id) + '.json'); }

  private saved(): SavedCheck[] {
    if (!fs.existsSync(this.directory)) return [];
    return fs.readdirSync(this.directory).filter(name => name.endsWith('.json')).sort()
      .map(name => JSON.parse(fs.readFileSync(path.join(this.directory, name), 'utf8')));
  }

  records() { return this.saved(); }
  manifest() {
    const file = path.join(this.runDir, 'hand-in-manifest.json');
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : { status: 'unchecked', diagnostic: 'Run the hand-in guard first.' };
  }

  private async fileRecords(root: string, name: string) {
    const file = await exactPath(root, name);
    if (!(await fsp.stat(file)).isFile()) throw new Error('Operand must be a regular deliverable file.');
    const bytes = await fsp.readFile(file);
    const parsed = await this.parse(name, bytes);
    if (parsed.entry.status !== 'extracted') throw new Error('Cannot resolve operand in failed or partial deliverable.');
    return { bytes, records: parsed.records, digest: sha256(bytes) };
  }

  async operand(root: string, operand: Operand): Promise<ResolvedOperand> {
    if (operand.kind === 'fact') {
      const fact = (await this.index.evidenceRecords('facts')).find(item => item.id === operand.factId);
      if (!fact || fact.status !== 'verified' || !fact.quantity || !fact.normalized) throw new Error('Fact quantity is unresolved.');
      return { original: fact.quantity, normalized: fact.normalized, evidence: fact };
    }
    if (operand.kind === 'geometry') {
      const result = JSON.parse(this.index.geometry({ fileId: operand.fileId, entity: operand.entity, query: operand.query }));
      if (result.error || result.continuation || result.items?.length !== 1) throw new Error('Geometry query is unresolved.');
      const measurement = JSON.parse(result.items[0].text);
      const original = { value: String(measurement.raw), unit: String(measurement.units?.symbol ?? '') };
      const normalized = normalizeQuantity({ value: String(measurement.normalized), unit: measurement.normalizedUnit });
      const evidence = { fileId: operand.fileId, locator: result.items[0].locator, measurement };
      if (measurement.status !== 'resolved' || !normalized) throw new UnresolvedMeasurement('Geometry units or measurement unresolved.', evidence);
      return { original, normalized, evidence };
    }
    if (operand.kind !== 'file') throw new Error('Invalid operand kind.');
    const { records, digest } = await this.fileRecords(root, operand.path);
    const record = locate(records, operand.locator);
    const unitRecord = operand.unitLocator ? locate(records, operand.unitLocator) : undefined;
    let value: string;
    if (unitRecord) {
      if (unitRecord.text.trim() !== operand.unit) throw new Error('Units absent or different at the cited location.');
      if (record.locator && 'sheet' in record.locator && (!unitRecord.locator || !('sheet' in unitRecord.locator)
        || record.locator.sheet !== unitRecord.locator.sheet || (record.locator.row !== unitRecord.locator.row && record.locator.column !== unitRecord.locator.column))) {
        throw new Error('Unit cell is unrelated to the cited value cell.');
      }
      value = record.text.trim();
    } else {
      const unit = operand.unit.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const quantities = [...record.text.matchAll(new RegExp('(?:^|[^\\w.+-])([+-]?(?:\\d+\\.?\\d*|\\.\\d+)(?:[eE][+-]?\\d+)?)\\s*' + unit + '(?=$|[^\\w²³/])', 'g'))];
      if (quantities.length !== 1 || !operand.unit) throw new Error('Quantity missing or ambiguous, or units unresolved at the exact locator.');
      value = quantities[0][1];
    }
    const original = { value, unit: operand.unit };
    const normalized = normalizeQuantity(original);
    if (!normalized) throw new Error('Invalid quantity or unit.');
    return { original, normalized, evidence: { path: operand.path, sha256: digest, locator: record.locator, quote: record.text,
      unitLocator: unitRecord?.locator, unitQuote: unitRecord?.text } };
  }

  private async numeric(root: string, check: NumericCheck) {
    const operands = await Promise.all(check.operands.map(operand => this.operand(root, operand)));
    const target = check.target ? await this.operand(root, check.target) : undefined;
    const tolerance = normalizeQuantity(check.tolerance);
    if (!operands.length || !tolerance || tolerance.value < 0 || [...operands, ...(target ? [target] : [])].some(operand => operand.normalized.dimension !== tolerance.dimension))
      throw new Error('Operands and tolerance require compatible resolved dimensions.');
    const values = operands.map(operand => operand.normalized.value);
    const roundoff = Number.EPSILON * Math.max(...values.map(Math.abs), Math.abs(target?.normalized.value ?? 0), tolerance.value) * 4;
    let result: number;
    let passed: boolean;
    let formula: string;
    if (check.kind === 'agreement') {
      if (values.length < 2) throw new Error('At least two cited operands required.');
      result = Math.max(...values) - Math.min(...values);
      passed = result <= tolerance.value + roundoff;
      formula = 'max(operands) - min(operands) <= tolerance';
    } else {
      if (!target || !check.operation || !check.relation) throw new Error('A calculation needs operation, target and comparison.');
      if (check.operation === 'identity' && values.length === 1) result = values[0];
      else if (check.operation === 'add' && values.length >= 2) result = values.reduce((a, b) => a + b);
      else if (check.operation === 'subtract' && values.length === 2) result = values[0] - values[1];
      else throw new Error('Invalid calculation operation or operand count.');
      const delta = result - target.normalized.value;
      if (check.relation === 'at-least') passed = delta >= -tolerance.value - roundoff;
      else if (check.relation === 'at-most') passed = delta <= tolerance.value + roundoff;
      else if (check.relation === 'equal') passed = Math.abs(delta) <= tolerance.value + roundoff;
      else throw new Error('Unknown comparison.');
      formula = `${check.operation}(operands) ${check.relation} target, tolerance ${tolerance.value} ${tolerance.unit}`;
    }
    if (!Number.isFinite(result)) throw new Error('Non-finite calculation result.');
    return { passed, evidence: { operands, target, tolerance: { original: check.tolerance, normalized: tolerance }, roundoff, formula, result, unit: tolerance.unit } };
  }

  private async formula(root: string, check: FormulaCheck, signal?: AbortSignal) {
    const { bytes, records, digest } = await this.fileRecords(root, check.path);
    const formula = cell(records, check.sheet, check.cell, 'formula');
    const values = cell(records, check.sheet, check.cell, 'value');
    const evidence = { path: check.path, sha256: digest, sheet: check.sheet, cell: check.cell,
      formula: formula[0], stored: values[0], tolerance: check.tolerance };
    if (formula.length !== 1 || values.length !== 1 || values[0].state !== 'cached' || values[0].valueType !== 'number')
      return { passed: false, evidence, diagnostic: 'Live formula and numeric cache required.' };
    if (!Number.isFinite(check.tolerance) || check.tolerance < 0 || path.extname(check.path).toLowerCase() !== '.xlsx') throw new Error('Invalid tolerance or unsupported workbook format.');
    const output = await runEngineerHelper('workbook.py', bytes, ['recalculate'], undefined, signal);
    if (output.subarray(0, 5).toString() !== 'XLSX\n') return { passed: undefined, evidence, diagnostic: 'Independent offline Calc unavailable.' };
    const recalculated = output.subarray(5);
    const parsed = await this.parse(check.path, recalculated);
    const after = cell(parsed.records, check.sheet, check.cell, 'value');
    if (parsed.entry.status !== 'extracted' || after.length !== 1 || after[0].state !== 'cached' || after[0].valueType !== 'number')
      return { passed: undefined, evidence, diagnostic: 'Recalculated stored result unavailable.' };
    const oldValue = Number(values[0].text), newValue = Number(after[0].text);
    const passed = Number.isFinite(oldValue) && Number.isFinite(newValue) && Math.abs(oldValue - newValue) <= check.tolerance;
    return { passed, evidence: { ...evidence, recalculated: after[0], recalculatedSha256: sha256(recalculated) }, diagnostic: passed ? undefined : 'Stored formula result is stale.' };
  }

  private async quote(root: string, check: QuoteCheck) {
    const fact = (await this.index.evidenceRecords('facts')).find(item => item.id === check.factId && item.status === 'verified');
    if (!fact) throw new Error('The expected output quote has no verified governing fact.');
    const { records, digest } = await this.fileRecords(root, check.path);
    const record = locate(records, check.locator);
    const withoutLineEnding = (text: string) => text.replace(/(?:\r\n|[\r\n])$/, '');
    return { passed: withoutLineEnding(record.text) === withoutLineEnding(fact.quote), evidence: {
      path: check.path, sha256: digest, locator: record.locator, quote: record.text,
      expected: { fileId: fact.fileId, sha256: fact.sha256, locator: fact.locator, quote: fact.quote },
    } };
  }

  private async schedule(root: string, check: ScheduleCheck, ruleFacts: string[]) {
    const facts = await this.index.evidenceRecords('facts');
    const source = (id: string | undefined) => {
      const fact = facts.find(item => item.id === id && item.status === 'verified' && ruleFacts.includes(item.id));
      if (!fact) throw new Error('Schedule constraint lacks a verified fact belonging to the rule.');
      return fact;
    };
    const { bytes, digest } = await this.fileRecords(root, check.path);
    const lines = bytes.toString('utf8').split(/\r?\n/);
    const clock = (value: string) => {
      const match = /^(\d{2}):(\d{2})$/.exec(value);
      if (!match || Number(match[1]) >= 24 || Number(match[2]) >= 60) throw new Error('Invalid clock time.');
      return Number(match[1]) * 60 + Number(match[2]);
    };
    const rows = lines.filter(line => line.includes('|')).map(line => {
      const parts = line.split('|').map(part => part.trim());
      if (parts.length !== 4 || !parts[0] || !parts[1]) throw new Error('Expected job | crew | HH:MM | HH:MM.');
      return { job: parts[0].toLowerCase(), crew: parts[1].toLowerCase(), start: clock(parts[2]), end: clock(parts[3]) };
    });
    if (!rows.length || rows.some(row => row.end <= row.start)) return { passed: false, evidence: { path: check.path, sha256: digest, rows } };
    const constraints: Record<string, unknown> = {};
    const outcomes: boolean[] = [];
    if (check.countFact) {
      const quote = source(check.countFact).quote;
      const match = /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\s+(?:independent\s+)?(?:display\s+)?(?:rooms|jobs|tasks)\b/i.exec(quote);
      if (!match) throw new Error('Job count is missing from the cited source.');
      const words = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten'];
      const count = /^\d+$/.test(match[1]) ? Number(match[1]) : words.indexOf(match[1].toLowerCase());
      constraints.count = count;
      outcomes.push(rows.length === count && new Set(rows.map(row => row.job)).size === count);
    }
    if (check.durationFact) {
      const match = /\b(\d+)\s+minutes?\b/i.exec(source(check.durationFact).quote);
      if (!match) throw new Error('Duration is missing from the cited source.');
      constraints.duration = Number(match[1]);
      outcomes.push(rows.every(row => row.end - row.start === constraints.duration));
    }
    for (const [kind, id] of [['earliest', check.earliestFact], ['latest', check.latestFact]] as const) {
      if (!id) continue;
      const times = source(id).quote.match(/\b\d{2}:\d{2}\b/g);
      if (times?.length !== 1) throw new Error('Clock bound is missing or ambiguous in the cited source.');
      const value = clock(times[0]);
      constraints[kind] = value;
      outcomes.push(rows.every(row => kind === 'earliest' ? row.start >= value : row.end <= value));
    }
    const staffingEvidence = facts.filter(fact => fact.status === 'verified' && ruleFacts.includes(fact.id) &&
      /\b(?:crew|crews|staffing)\b/i.test(fact.quote));
    if (check.staffingFact || staffingEvidence.length) {
      if (check.staffingFact && !/\b(?:crew|crews|staffing)\b/i.test(source(check.staffingFact).quote))
        throw new Error('The cited staffing fact does not identify staffing.');
      const assumptions = lines.map(line => /^Staffing assumption:\s*(\d+)\s+crews?\s*$/i.exec(line.trim())).filter(Boolean);
      const assumed = assumptions.length === 1 ? Number(assumptions[0]![1]) : 0;
      constraints.assumedCrews = assumed;
      const caps = staffingEvidence.flatMap(fact => [...fact.quote.matchAll(/\b(?:at most|maximum of|only)\s+(\d+)\s+crews?\b/gi)]
        .map(match => Number(match[1])));
      if (caps.length) {
        const maximumCrews = Math.min(...caps);
        constraints.maximumCrews = maximumCrews;
        outcomes.push(assumed <= maximumCrews);
      }
      outcomes.push(assumed > 0 && new Set(rows.map(row => row.crew)).size <= assumed &&
        rows.every((row, i) => rows.slice(i + 1).every(other => row.crew !== other.crew || row.end <= other.start || other.end <= row.start)));
    }
    if (!outcomes.length) throw new Error('At least one cited schedule constraint is required.');
    return { passed: outcomes.every(Boolean), evidence: { path: check.path, sha256: digest, rows, constraints,
      sourceFacts: [check.countFact, check.durationFact, check.earliestFact, check.latestFact, check.staffingFact].filter(Boolean) } };
  }

  private async evaluate(root: string, definition: CheckInput, revision: string, signal?: AbortSignal): Promise<CheckResult> {
    const base = { id: definition.id, ruleId: definition.ruleId, revision };
    try {
      const rule = (await this.index.evidenceRecords('rules')).find(item => item.id === definition.ruleId);
      if (!rule || rule.status === 'unresolved') return { ...base, status: 'unresolved', diagnostic: 'Rule or its source evidence unresolved.' };
      if (rule.revision !== revision) return { ...base, status: 'unchecked', diagnostic: 'Rule definition amended; fresh check required.' };
      if (!['formula', 'agreement', 'calculation', 'quote', 'schedule'].includes(definition.kind)) throw new Error('Unknown check kind.');
      const method = rule.checkMethod.trim().toLowerCase();
      if (!/^(formula|cross-file|geometry|recalculate|look[ -]?up|schedule)\b/.test(method)
        || (method.startsWith('schedule') !== (definition.kind === 'schedule'))
        || (method.startsWith('formula') && definition.kind !== 'formula')
        || (method.startsWith('cross-file') && definition.kind !== 'agreement')
        || (method.startsWith('geometry') && (definition.kind !== 'calculation' || !definition.operands.some(operand => operand.kind === 'geometry')))
        || (method.startsWith('recalculate') && definition.kind !== 'calculation')
        || (/^look[ -]?up\b/.test(method) && definition.kind !== 'quote')) throw new Error('Check does not match the rule method.');
      if (definition.kind === 'quote' && !rule.factIds.includes(definition.factId)) throw new Error('Quote is outside the governing rule evidence.');
      if (definition.kind === 'agreement' || definition.kind === 'calculation') {
        const references = [...definition.operands, ...(definition.target ? [definition.target] : [])].filter(operand => operand.kind === 'fact');
        if (references.some(operand => !rule.factIds.includes(operand.factId))) throw new Error('Calculation uses a fact outside the governing rule evidence.');
        if (definition.kind === 'agreement') {
          const sources = new Set(definition.operands.map(operand => operand.kind === 'file' ? 'file:' + operand.path.replace(/^\//, '') : operand.kind === 'fact' ? 'fact:' + operand.factId : 'geometry:' + operand.fileId));
          if (sources.size < 2) throw new Error('Agreement requires distinct sources.');
        }
      }
      const result = definition.kind === 'formula' ? await this.formula(root, definition, signal)
        : definition.kind === 'quote' ? await this.quote(root, definition)
          : definition.kind === 'schedule' ? await this.schedule(root, definition, rule.factIds) : await this.numeric(root, definition);
      return { ...base, status: result.passed === undefined ? 'unresolved' : result.passed ? 'passed' : 'failed', evidence: result.evidence,
        diagnostic: 'diagnostic' in result ? result.diagnostic : undefined };
    } catch (error) { signal?.throwIfAborted(); return { ...base, status: 'unresolved', diagnostic: error instanceof Error ? error.message : 'Check failed.',
      evidence: error instanceof UnresolvedMeasurement ? error.evidence : undefined }; }
  }

  async check(root: string, definition: CheckInput, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (!definition || typeof definition.id !== 'string' || !definition.id.trim() || typeof definition.ruleId !== 'string') throw new Error('Check and rule IDs required.');
    const rule = (await this.index.evidenceRecords('rules')).find(item => item.id === definition.ruleId);
    const revision = rule?.revision ?? '';
    const prior = this.saved().find(item => item.definition.id === definition.id);
    if (prior && prior.definition.ruleId !== definition.ruleId) throw new Error('A check ID belongs to its original rule.');
    const result = await this.evaluate(root, definition, revision, signal);
    signal?.throwIfAborted();
    atomic(this.file(definition.id), { definition, revision, result });
    return result;
  }

  async guard(root: string, options: { publish?: boolean; issues?: string[]; signal?: AbortSignal;
    review?: ReturnType<import('./review.js').EngineerReview['handIn']> } = {}) {
    const { publish = true, issues = [], signal } = options;
    signal?.throwIfAborted();
    const contract = outputContract(this.index.handIn);
    const outputs: OutputResult[] = [];
    for (const required of contract.paths) {
      signal?.throwIfAborted();
      outputs.push(await checkOutput(root, required, this.parse,
        contract.original.format.value, required.toLowerCase().endsWith('.zip') ? contract.members.map(member => member.value) : []));
    }
    if (contract.finalMessage.value === 'required') outputs.push(await checkOutput(root, '/final_message.md', this.parse));
    const fileDigests = new Map<string, string>();
    const collect = (output: typeof outputs[number]) => {
      if (output.path.endsWith('/')) output.members?.forEach(collect);
      else if (output.sha256) fileDigests.set(output.path.replace(/^\//, ''), output.sha256);
    };
    outputs.forEach(collect);
    const checks: CheckResult[] = [];
    for (const saved of this.saved()) {
      signal?.throwIfAborted();
      let result = await this.evaluate(root, saved.definition, saved.revision, signal);
      if (result.status === 'passed') {
        const evidence = result.evidence as { path?: string; sha256?: string; operands?: ResolvedOperand[]; target?: ResolvedOperand };
        const operands = [...(evidence.operands ?? []), ...(evidence.target ? [evidence.target] : [])];
        const files = [evidence, ...operands.map(operand => operand.evidence as { path?: string; sha256?: string })]
          .filter(item => item.path && item.sha256);
        if (files.some(item => fileDigests.get(item.path!.replace(/^\//, '')) !== item.sha256))
          result = { ...result, status: 'unresolved', diagnostic: 'Checked deliverable is outside the current output contract or its digest changed.' };
      }
      if (publish) atomic(this.file(saved.definition.id), { ...saved, result });
      checks.push(result);
    }
    const rules = (await this.index.evidenceRecords('rules')).map(rule => {
      const related = checks.filter(check => check.ruleId === rule.id);
      const status = rule.status === 'unresolved' ? 'unresolved' : !related.length ? 'unchecked' : related.some(check => check.status === 'failed') ? 'failed'
        : related.some(check => check.status === 'unresolved') ? 'unresolved' : related.some(check => check.status === 'unchecked') ? 'unchecked' : 'passed';
      return { ...rule, status, checks: related };
    });
    const coverage = await this.index.evidenceRecords('coverage');
    const changed: string[] = [];
    for (const [name, expected] of fileDigests) {
      try {
        if (sha256(await fsp.readFile(await exactPath(root, name))) !== expected) changed.push(name);
      } catch { changed.push(name); }
    }
    signal?.throwIfAborted();
    const failures = [...issues, ...contract.conflicts, ...outputs.filter(output => output.status !== 'passed').map(output => output.path),
      ...rules.filter(rule => rule.classification === 'must-pass' && rule.status !== 'passed').map(rule => rule.id),
      ...coverage.filter(file => file.status !== 'complete').map(file => file.id), ...changed.map(name => `Changed during guard: ${name}`)];
    const manifest = { contract, outputs, rules, coverage, checks, failures, status: failures.length ? 'failed' : 'passed', review: options.review };
    if (publish) atomic(path.join(this.runDir, 'hand-in-manifest.json'), manifest);
    return manifest;
  }
}
