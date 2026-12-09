import type { ToolDefinition } from '../tools/types.js';
import type { EngineerIndex } from './index.js';
import type { GeometryRequest, ReadRequest, SearchRequest } from './types.js';
import { geometryQueries } from './geometry.js';
import { countEngineerTokens, DEFAULT_READ_TOKENS, paginate, sha256 } from './pagination.js';
import type { RenderRequest, VisionBinding } from './visual.js';
import type { EvidenceKind, FactInput, RuleInput, RunEvidence } from './evidence.js';
import type { CheckInput } from './checks.js';
import { draftEvidenceKinds, type DraftAction, type DraftEvidenceKind } from './draft.js';
import { reviewEvidenceKinds, type ReviewEvidenceKind } from './review.js';

const cursorProperties = {
  continuation: { type: 'string', description: 'Repeat the original selection with this continuation.' },
  budget: { type: 'integer', minimum: 16, description: 'Serialized JSON token limit (default 3000).' },
};
const range = { type: 'array', items: { type: 'integer', minimum: 1 }, minItems: 2, maxItems: 2 };

function readEvidence(id: string, value: unknown, input: Record<string, unknown>) {
  const text = JSON.stringify(value);
  return paginate([{ fileId: id, recordIndex: 0, record: { kind: 'text', text }, start: 0, end: text.length }],
    sha256(JSON.stringify([id, text])).slice(0, 24), input.continuation, input.budget);
}

export function createEngineerTools(index: EngineerIndex, { vision, readEvidence: receiptStore }: { vision?: VisionBinding; readEvidence?: RunEvidence } = {}): ToolDefinition[] {
  const specifications = [
    {
      name: 'engineer_governing', description: 'Mark a deciding source and record why it governs. Read it in full, including exceptions.',
      properties: { fileId: { type: 'string' }, reason: { type: 'string' } }, required: ['fileId', 'reason'],
      run: (input: Record<string, unknown>) => JSON.stringify(index.governing(input.fileId as string, input.reason as string)),
    },
    {
      name: 'engineer_fact', description: 'Save one exact fact. Supply the source hash, record number, exact quote offset and locator from the source reader, or corroborated visual evidence and crop IDs.',
      properties: { fileId: { type: 'string' }, sha256: { type: 'string' }, record: { type: 'integer' }, offset: { type: 'integer' },
        locator: { type: 'object' }, quote: { type: 'string' }, quantity: { type: 'object', properties: { value: { type: 'string' }, unit: { type: 'string' } }, required: ['value', 'unit'] },
        unitCitation: { type: 'object', description: 'Exact separate unit citation in the same source for a numeric cell: record, offset, locator and quote.' },
        visualId: { type: 'string' }, cropId: { type: 'string' } }, required: ['fileId', 'sha256', 'locator', 'quote'],
      run: async (input: Record<string, unknown>, signal?: AbortSignal) => {
        const { id, status, diagnostic } = await index.saveFact(input as unknown as FactInput, signal);
        return JSON.stringify({ id, status, diagnostic });
      },
    },
    {
      name: 'engineer_rule', description: 'Save or amend a stable rule. Record the reason, exact fact IDs, governing clause precedence and usable check method. Start checkMethod with recalculate, cross-file, geometry, formula, look-up, schedule, schema, or read-through. Safety, code and feasibility are must-pass.',
      properties: { id: { type: 'string' }, requirement: { type: 'string' }, classification: { type: 'string', enum: ['must-pass', 'nice-to-have'] },
        factIds: { type: 'array', items: { type: 'string' } }, checkMethod: { type: 'string' }, reason: { type: 'string' },
        precedence: { type: 'object', properties: { status: { type: 'string', enum: ['resolved', 'unresolved'] }, rationale: { type: 'string' },
          factIds: { type: 'array', items: { type: 'string' } } }, required: ['status', 'rationale', 'factIds'] },
        alternatives: { type: 'object', description: 'Only for two materially different source-supported interpretations with no decisive check.',
          properties: { interpretations: { type: 'array', items: { type: 'string' }, minItems: 2, maxItems: 2 },
            reason: { type: 'string' }, factIds: { type: 'array', items: { type: 'string' } } },
          required: ['interpretations', 'reason', 'factIds'] } },
      required: ['id', 'requirement', 'classification', 'factIds', 'checkMethod', 'reason'],
      run: async (input: Record<string, unknown>, signal?: AbortSignal) => {
        const { id, status, revision } = await index.saveRule(input as unknown as RuleInput, signal);
        return JSON.stringify({ id, status, revision });
      },
    },
    {
      name: 'engineer_evidence', description: 'Read persisted facts, rules, deterministic checks or deciding-source coverage. Follow continuations until exhausted.',
      properties: { kind: { type: 'string', enum: ['facts', 'rules', 'coverage', 'checks', 'manifest', ...draftEvidenceKinds, ...reviewEvidenceKinds] }, ...cursorProperties }, required: ['kind'],
      run: (input: Record<string, unknown>) => index.readEvidence(input.kind as EvidenceKind | 'checks' | 'manifest' | DraftEvidenceKind | ReviewEvidenceKind, input),
    },
    {
      name: 'engineer_draft',
      description: 'Write early skeletons and completed deliverables. Supply UTF-8 text for text/source files or base64 data for binaries. Checkpoint with an optional nice-to-have calculation objective. Begin, write, remove and finish a staged improvement. Use bounded evidence for saved snapshots and improvement history.',
      properties: { root: { type: 'string' }, action: { type: 'string', enum: ['write', 'checkpoint', 'begin', 'remove', 'finish', 'recover'] },
        path: { type: 'string' }, text: { type: 'string', description: 'UTF-8 text content for text/source deliverables (use instead of base64 data).' },
        data: { type: 'string', description: 'Base64 file bytes for binary deliverables.' }, completion: { type: 'string', enum: ['skeleton', 'complete'] },
        candidate: { type: 'string' }, objective: { type: 'object', properties: { checkId: { type: 'string' }, direction: { type: 'string', enum: ['maximize', 'minimize'] } },
          required: ['checkId', 'direction'] } }, required: ['root', 'action'],
      run: async (input: Record<string, unknown>, signal?: AbortSignal) => {
        if (input.action === 'status') throw new Error('Use bounded engineer_evidence selections for draft state.');
        return JSON.stringify(await index.draftAction(input.root as string, input as unknown as DraftAction, signal));
      },
    },
    {
      name: 'engineer_check', description: 'Run a deterministic rule check. Check has id, ruleId, kind (calculation, agreement, formula, quote, schedule). Calculation uses operands, target, operation (identity, add, subtract), relation (at-least, at-most, equal) and tolerance {value, unit}. Agreement uses two or more operands and tolerance. Operands are {kind: fact, factId}, {kind: file, path, locator, unit, optional unitLocator}, or {kind: geometry, fileId, entity, query}. Formula uses path, sheet, cell and numeric tolerance. Quote uses path, locator, factId. Schedule uses path and any applicable countFact, durationFact, earliestFact, latestFact, staffingFact (IDs from rule facts). Write text schedule rows as JOB | CREW | HH:MM | HH:MM with no pipe-delimited header and a line Staffing assumption: N crews for staffing. Full evidence is persisted.',
      properties: { root: { type: 'string' }, check: { type: 'object' } }, required: ['root', 'check'],
      run: async (input: Record<string, unknown>, signal?: AbortSignal) => {
        const { id, ruleId, status, diagnostic } = await index.check(input.root as string, input.check as CheckInput, signal);
        return JSON.stringify({ id, ruleId, status, diagnostic });
      },
    },
    {
      name: 'engineer_guard', description: 'Run the model-free hand-in guard against current deliverables and persisted checks. The full manifest is saved to the run directory.',
      properties: { root: { type: 'string' } }, required: ['root'],
      run: async (input: Record<string, unknown>, signal?: AbortSignal) => {
        const { status, failures, outputs, rules } = await index.guard(input.root as string, { signal });
        return JSON.stringify({ status, failures: failures.length, outputs: outputs.length, rules: rules.length });
      },
    },
    {
      name: 'engineer_map', description: 'Read the stable file map as a bounded JSON text record.',
      properties: cursorProperties, required: [],
      run: (input: Record<string, unknown>) => index.map(input),
    },
    {
      name: 'engineer_geometry', description: 'Compute a geometry measurement from the indexed entity. Returns raw coordinates, units and normalized values where resolved.',
      properties: { fileId: { type: 'string' }, entity: { type: 'string', description: 'Exact selector from a source locator.' },
        query: { type: 'string', enum: [...geometryQueries] }, ...cursorProperties }, required: ['fileId', 'entity', 'query'],
      run: (input: Record<string, unknown>) => index.geometry(input as unknown as GeometryRequest),
    },
    {
      name: 'engineer_search', description: 'Find literal case-insensitive matches in the source extraction. Returns exact text and locators.',
      properties: { query: { type: 'string' }, ...cursorProperties }, required: ['query'],
      run: (input: Record<string, unknown>) => index.search(input as unknown as SearchRequest),
    },
    {
      name: 'engineer_render', description: 'Render a local drawing overview or detail crop. Returns its ID and source coordinates.',
      properties: { fileId: { type: 'string' },
        page: { type: 'integer', description: 'Physical 1-based page number for multi-page PDFs only (omit for standalone PNG/image files).' },
        scale: { type: 'number' },
        box: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4 } }, required: ['fileId'],
      run: async (input: Record<string, unknown>) => {
        const { path: _path, ...metadata } = await index.render(input as unknown as RenderRequest);
        return JSON.stringify(metadata);
      },
    },
    {
      name: 'engineer_inspect', description: 'Read one crop in a separate model call. Use confirm with the original evidence ID for a blind second read.',
      properties: { cropId: { type: 'string' }, question: { type: 'string' }, confirm: { type: 'string' } }, required: ['cropId', 'question'],
      run: async (input: Record<string, unknown>, signal?: AbortSignal) => {
        const result = await index.inspect(input.cropId as string, input.question as string, vision, input.confirm as string | undefined, signal);
        return JSON.stringify({ id: result.id, status: result.status, capability: result.capability,
          observations: result.observations, diagnostic: result.attempts.at(-1)?.diagnostic });
      },
    },
    {
      name: 'engineer_visual_evidence', description: 'Read persisted inspection evidence and corroboration status as a bounded JSON text record.',
      properties: { id: { type: 'string' }, ...cursorProperties }, required: ['id'],
      run: async (input: Record<string, unknown>) => readEvidence(input.id as string, await index.visualEvidence(input.id as string), input),
    },
    {
      name: 'engineer_sweep', description: 'Sweep a governing drawing by page. Run once, then use engineer_sweep_read with the resulting ID.',
      properties: { fileId: { type: 'string' } }, required: ['fileId'],
      run: async (input: Record<string, unknown>, signal?: AbortSignal) => {
        const result = await index.sweep(input.fileId as string, vision, signal);
        const regions = result.coverage.flatMap(page => page.regions);
        return JSON.stringify({ sweepId: result.sweepId, pages: result.coverage.length, regions: regions.length,
          unresolved: regions.filter(region => region.status === 'unresolved').length });
      },
    },
    {
      name: 'engineer_sweep_read', description: 'Read persisted sweep coverage and observations as a bounded JSON text record.',
      properties: { id: { type: 'string' }, ...cursorProperties }, required: ['id'],
      run: async (input: Record<string, unknown>) => readEvidence(input.id as string, await index.sweepEvidence(input.id as string), input),
    },
    {
      name: 'engineer_read', description: 'Read a source by file ID. Select pages, lines, cells, a cited record, a text section, or a log view.',
      properties: { fileId: { type: 'string' }, pages: range, lines: range,
        range: { type: 'string', description: "Inclusive A1 range, such as 'Hidden Sheet'!A1:D20." },
        record: { type: 'integer', minimum: 0, description: 'Zero-based record number returned in a citation.' },
        records: { ...range, items: { type: 'integer', minimum: 0 }, description: 'Inclusive zero-based record range.' },
        section: { type: 'integer', minimum: 1, description: 'Physical heading line from the file map.' },
        entity: { type: 'string', description: 'Exact entity selector from a source locator.' },
        view: { type: 'string', enum: ['head', 'tail', 'errors'], description: 'Select a log view.' },
        count: { type: 'integer', minimum: 1, description: 'Number of head or tail lines. Defaults to 20.' },
        context: { type: 'integer', minimum: 0, description: 'Lines on each side of an error match. Defaults to 2.' },
        ...cursorProperties }, required: ['fileId'],
      run: (input: Record<string, unknown>) => index.read(input as unknown as ReadRequest, receiptStore),
    },
  ];
  return specifications.map(({ run, properties, required, ...definition }): ToolDefinition => ({
    ...definition, activityKind: 'read',
    inputSchema: { type: 'object', properties, required, additionalProperties: false },
    isReadOnly: () => !['engineer_inspect', 'engineer_sweep', 'engineer_governing', 'engineer_fact', 'engineer_rule', 'engineer_check', 'engineer_guard', 'engineer_draft'].includes(definition.name),
    isConcurrencySafe: () => !['engineer_inspect', 'engineer_sweep', 'engineer_governing', 'engineer_fact', 'engineer_rule', 'engineer_check', 'engineer_guard', 'engineer_draft'].includes(definition.name),
    execute: async (input, context) => {
      let output: string;
      try {
        output = await run(input, context.signal);
        if (definition.name === 'engineer_inspect' && countEngineerTokens(output) > DEFAULT_READ_TOKENS) {
          const { id, status, capability } = JSON.parse(output);
          output = JSON.stringify({ id, status, capability, diagnostic: 'Use engineer_visual_evidence for the full observations.' });
        }
      } catch (error) {
        output = JSON.stringify({ error: error instanceof Error ? error.message : 'Engineering tool failed.' });
      }
      return {
        output, activityTitle: definition.name,
        isError: output.startsWith('{"error":') || undefined,
        skipOutputTruncation: true,
      };
    },
  }));
}
