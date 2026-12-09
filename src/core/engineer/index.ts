import fs from 'node:fs';
import { draftEvidenceKinds, EngineerDraft, IMPROVE_PROMPT, SAFE_DRAFT_PROMPT, type DraftAction, type DraftEvidenceKind } from './draft.js';
import { bindOutputRoot, runEngineerSession, type EngineerSessionOptions } from './session.js';
import { getSupportedEfforts, reconcileEffort, type EffortLevel } from '../effort.js';
import { EngineerReview, reviewEvidenceKinds, type ReviewEvidenceKind, type ReviewOptions } from './review.js';
import { withRunLease } from '../orchestrator/runLease.js';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { captureHandIn, type HandIn } from './handIn.js';
import { geometryAdapter, geometryQueries, geometryResult } from './geometry.js';
import { selectLog } from './log.js';
import { failure, paginate, sha256, type Slice } from './pagination.js';
import { createPdfAdapter, runEngineerHelper } from './pdf.js';
import { findRevisionHints, linkMailThreads } from './revisions.js';
import { imageAdapter, VisualReader, visualFormat, type RenderRequest, type VisionBinding } from './visual.js';
import { csvAdapter, recalculateWorkbook, selectCells, workbookAdapter } from './spreadsheet.js';
import { analyzeSource, isSourceExtension } from './source.js';
import { physicalLines } from './text.js';
import { RunEvidence, READ_FILES_PROMPT, OMISSIONS_PROMPT, type EvidenceKind, type FactInput, type RuleInput } from './evidence.js';
import { createEngineerTools } from './tools.js';
import { EngineerChecks, type CheckInput } from './checks.js';
import type { Adapter, AdapterResult, FileEntry, FileMap, GeometryQuery, GeometryRequest, Range, ReadRequest, SearchRequest, SourceRecord } from './types.js';

const mediaTypes: Record<string, string> = {
  '.txt': 'text/plain', '.md': 'text/markdown', '.csv': 'text/csv', '.tsv': 'text/tab-separated-values',
  '.log': 'text/plain', '.json': 'application/json', '.yaml': 'application/yaml', '.yml': 'application/yaml',
  '.py': 'text/x-python', '.js': 'text/javascript', '.jsx': 'text/javascript', '.cjs': 'text/javascript', '.mjs': 'text/javascript',
  '.ts': 'text/typescript', '.tsx': 'text/typescript', '.cts': 'text/typescript', '.mts': 'text/typescript',
  '.pdf': 'application/pdf', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.webp': 'image/webp', '.gif': 'image/gif', '.tif': 'image/tiff', '.tiff': 'image/tiff',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xlsm': 'application/vnd.ms-excel.sheet.macroEnabled.12', '.xls': 'application/vnd.ms-excel',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.eml': 'message/rfc822', '.dxf': 'application/dxf', '.dwg': 'image/vnd.dwg', '.ifc': 'application/x-step', '.zip': 'application/zip',
  '.ply': 'application/ply', '.fcstd': 'application/x-freecad', '.step': 'application/step', '.stp': 'application/step',
};

const textExtensions = new Set(['.txt', '.md', '.csv', '.tsv', '.log', '.json', '.yaml', '.yml']);
const unsupportedSolid: Adapter = ({ relativePath }) => ({
  status: 'unsupported', records: [],
  diagnostics: [{ message: `${path.extname(relativePath).toUpperCase()} geometry is unavailable. Export an IFC, or use a supplied PDF or image view for visual evidence.` }],
});
const defaultAdapters: Readonly<Record<string, Adapter>> = {
  '.pdf': createPdfAdapter({ visual: true }), '.csv': csvAdapter, '.xlsx': workbookAdapter,
  '.xlsm': workbookAdapter, '.xls': workbookAdapter,
  '.dxf': geometryAdapter('dxf'), '.ifc': geometryAdapter('ifc'), '.ply': geometryAdapter('ply'),
  '.fcstd': unsupportedSolid, '.step': unsupportedSolid, '.stp': unsupportedSolid,
  '.dwg': () => ({ status: 'unsupported', records: [],
    diagnostics: [{ message: 'DWG conversion is unavailable. Index a supplied PDF or image view for drawing evidence.' }] }),
  '.docx': async ({ bytes }) => JSON.parse((await runEngineerHelper('word.py', bytes, [])).toString('utf8')),
  '.eml': async ({ bytes }) => JSON.parse((await runEngineerHelper('mail.py', bytes, [])).toString('utf8')),
};

const extractText: Adapter = async ({ bytes, relativePath }) => {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return { status: 'failed', diagnostics: [{ message: 'Invalid UTF-8. Re-export this text file as UTF-8 and scan again.' }], records: [] };
  }
  const extension = path.extname(relativePath).toLowerCase();
  const lines = physicalLines(text);
  const analysis = isSourceExtension(extension) || extension === '.json'
    ? await analyzeSource(relativePath, bytes, text, lines) : { diagnostics: [] };
  const headings = ['.md', '.txt'].includes(extension)
    ? lines.flatMap((line, index) => {
      const match = /^(#{1,6})[ \t]+([^\r\n]+)/.exec(line);
      return match ? [{ title: match[2].replace(/[ \t]+#+[ \t]*$/, '').trim(), level: match[1].length, start: index + 1 }] : [];
    }) : [];
  const sections = headings.map(({ start, ...heading }, index) => ({
    ...heading, lines: [start, (headings[index + 1]?.start ?? lines.length + 1) - 1] as Range,
  }));
  return {
    status: analysis.diagnostics.length ? 'partial' : 'extracted', lineCount: lines.length,
    headings: headings.length ? headings.map(heading => heading.title) : undefined,
    sections: sections.length ? sections : undefined, ...analysis,
    records: lines.map((line, index) => ({ kind: 'text', locator: { line: index + 1 }, text: line })),
  };
};

interface InputFile {
  relativePath: string;
  load?: () => Buffer | Promise<Buffer>;
  attachment?: FileEntry['attachment'];
  adapterName?: string;
  depth?: number;
}

async function* scan(directory: string, relative: string, runDir: string, inputAllowed?: (file: string) => boolean): AsyncGenerator<InputFile> {
  for (const child of await fsp.readdir(directory, { withFileTypes: true })) {
    const absolutePath = path.join(directory, child.name);
    if (absolutePath === runDir || (inputAllowed && !inputAllowed(absolutePath))) continue;
    const relativePath = relative + child.name;
    if (child.isDirectory()) yield* scan(absolutePath, relativePath + '/', runDir, inputAllowed);
    else yield { relativePath, load: child.isFile() ? () => fsp.readFile(absolutePath) : undefined };
  }
}

async function convert(file: InputFile, adapters: Readonly<Record<string, Adapter>>): Promise<{
  entry: FileEntry; records: SourceRecord[]; original?: Buffer; attachments?: AdapterResult['attachments'];
}> {
  const { relativePath } = file;
  const extension = path.extname(file.adapterName ?? relativePath).toLowerCase();
  const attachment = file.attachment;
  const id = sha256(attachment ? JSON.stringify(['attachment', attachment.parentFileId, attachment.mimePart]) : relativePath).slice(0, 24);
  const sourceFile = isSourceExtension(extension);
  const mediaType = Object.hasOwn(mediaTypes, extension) ? mediaTypes[extension]
    : attachment?.mediaType ?? (sourceFile ? 'text/plain' : 'application/octet-stream');
  let bytes: Buffer | undefined;
  let result: AdapterResult;
  try {
    if (!file.load) {
      result = { status: 'unsupported', diagnostics: [{ message: 'Scan a regular file. Symbolic links and special files are not followed.' }], records: [] };
    } else {
      bytes = await file.load();
      const adapter = Object.hasOwn(adapters, extension) ? adapters[extension]
        : Object.hasOwn(defaultAdapters, extension) ? defaultAdapters[extension]
          : visualFormat(mediaType) ? imageAdapter : textExtensions.has(extension) || sourceFile ? extractText : undefined;
      result = adapter ? await adapter({ relativePath: file.adapterName ?? relativePath, bytes }) : {
        status: 'unsupported', diagnostics: [{ message: 'No adapter for this format. Provide a supported export or inspect the original.' }], records: [],
      };
    }
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    const message = bytes
      ? error instanceof Error ? error.message : 'Adapter failed. Check the original file and parser installation.'
      : 'Unable to read file' + (code ? ' (' + code + ')' : '') + '. Check permissions and scan again.';
    result = { status: 'failed', diagnostics: [{ message }], records: [] };
  }
  const { records, attachments, symbols, ...metadata } = result;
  if (attachments?.length && (file.depth ?? 0) >= 8) {
    metadata.status = 'partial';
    metadata.diagnostics.push({ message: 'Nested email attachments exceed the supported depth.' });
  }
  const allRecords = [...records, ...metadata.diagnostics.map(({ message, locator }): SourceRecord => ({
    kind: 'diagnostic', text: message, locator,
  }))];
  if (metadata.pageCount !== undefined) {
    const pageNumber = ({ locator }: SourceRecord) => locator && 'page' in locator ? locator.page : 0;
    allRecords.sort((a, b) => pageNumber(a) - pageNumber(b));
  }
  return {
    entry: { id, relativePath, sha256: bytes ? sha256(bytes) : null, mediaType, byteSize: bytes?.length ?? null,
      ...metadata, attachment, symbols: symbols?.map(symbol => ({ ...symbol, fileId: id,
        id: sha256(JSON.stringify([id, symbol.kind, symbol.lines, symbol.startColumn, symbol.endColumn])).slice(0, 24),
      })) },
    records: allRecords,
    original: attachment || visualFormat(mediaType) || ['.xlsx', '.log'].includes(extension) ? bytes : undefined,
    attachments: (file.depth ?? 0) < 8 ? attachments : undefined,
  };
}

export interface SetupOptions {
  root?: string;
  runDir: string;
  task: string;
  adapters?: Readonly<Record<string, Adapter>>;
  additionalFiles?: { relativePath: string; bytes: Buffer }[];
  signal?: AbortSignal;
  inputAllowed?: (file: string) => boolean;
}

export async function setupEngineer({ root, runDir, task, adapters = {}, additionalFiles = [], signal, inputAllowed }: SetupOptions): Promise<EngineerIndex> {
  signal?.throwIfAborted();
  const inputRoot = root === undefined ? undefined : await fsp.realpath(root);
  // The run directory is write-once. The map is published last and serves as the completion marker.
  await fsp.mkdir(runDir, { mode: 0o700 });
  runDir = await fsp.realpath(runDir);
  const files: InputFile[] = [];
  if (inputRoot !== undefined) {
    for await (const entry of scan(inputRoot, '', runDir, inputAllowed)) {
      signal?.throwIfAborted();
      files.push(entry);
    }
  }
  const existing = new Set(files.map(file => file.relativePath));
  for (const { relativePath, bytes } of additionalFiles) {
    if (existing.has(relativePath)) throw new Error('Duplicate engineering input: ' + relativePath);
    existing.add(relativePath);
    files.push({ relativePath, load: () => bytes });
  }
  files.sort((a, b) => a.relativePath < b.relativePath ? -1 : a.relativePath > b.relativePath ? 1 : 0);
  const entries: FileEntry[] = [];
  const digests: string[] = [];
  async function save(file: InputFile) {
    signal?.throwIfAborted();
    const { entry, records, original, attachments } = await convert(file, adapters);
    signal?.throwIfAborted();
    entries.push(entry);
    const serialized = JSON.stringify(records);
    digests.push(sha256(serialized));
    await fsp.writeFile(path.join(runDir, entry.id + '.json'), serialized, { flag: 'wx' });
    if (original) await fsp.writeFile(path.join(runDir, entry.id + '.source'), original, { flag: 'wx', mode: 0o600 });
    for (const { encoded, ...attachment } of attachments ?? []) {
      const basename = attachment.name.split(/[\\/]/).at(-1) || 'attachment';
      const extension = path.extname(basename) || ({ 'text/plain': '.txt', 'text/csv': '.csv',
        'application/pdf': '.pdf', 'message/rfc822': '.eml' } as Record<string, string>)[attachment.mediaType] || '';
      await save({
        relativePath: entry.relativePath + '::' + attachment.mimePart + '/' + encodeURIComponent(basename),
        adapterName: path.extname(basename) ? basename : basename + extension,
        attachment: { ...attachment, parentFileId: entry.id },
        depth: (file.depth ?? 0) + 1,
        load: () => Buffer.from(encoded, 'base64'),
      });
    }
  }
  for (const file of files) await save(file);
  signal?.throwIfAborted();
  const mailRevisions = linkMailThreads(entries);
  const map: FileMap = { version: 1, files: entries, revisions: [...findRevisionHints(entries), ...mailRevisions] };
  const prefix = JSON.stringify(map);
  const handIn = captureHandIn(task);
  const snapshot = sha256(JSON.stringify([prefix, digests]));
  await fsp.writeFile(path.join(runDir, 'run.json'), JSON.stringify({ snapshot, handIn, digests }), { flag: 'wx' });
  const temporaryMap = path.join(runDir, 'file-map.tmp');
  await fsp.writeFile(temporaryMap, prefix, { flag: 'wx' });
  await fsp.rename(temporaryMap, path.join(runDir, 'file-map.json'));
  return openEngineer(runDir);
}

function freeze<T>(value: T): T {
  if (value && typeof value === 'object') {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

function readRange(range: unknown, count: number | undefined): range is Range {
  return count !== undefined && Array.isArray(range) && range.length === 2
    && range.every(Number.isSafeInteger) && range[0] >= 1 && range[0] <= range[1] && range[1] <= count;
}

// Keep offsets in the original extraction, including characters whose full lowercase expands.
function foldForSearch(value: string): string {
  return value.replace(/[\p{Lu}\p{Lt}ς]/gu, character => {
    if (character === 'ς') return 'σ';
    const lower = character.toLowerCase();
    return lower.length === character.length ? lower : character;
  });
}

export function openEngineer(runDir: string): EngineerIndex {
  return new EngineerIndex(path.resolve(runDir));
}

export class EngineerIndex {
  readonly promptPrefix: string;
  readonly fileMap: FileMap;
  readonly handIn: HandIn;
  private readonly snapshot: string;
  private readonly digests: ReadonlyMap<string, string>;
  private readonly visual: VisualReader;
  private readonly evidence: RunEvidence;
  private readonly checks: EngineerChecks;
  private readonly draft: EngineerDraft;
  private readonly review: EngineerReview;

  constructor(private readonly runDir: string) {
    this.visual = new VisualReader(runDir);
    this.promptPrefix = fs.readFileSync(path.join(runDir, 'file-map.json'), 'utf8');
    this.fileMap = freeze(JSON.parse(this.promptPrefix) as FileMap);
    const { snapshot, handIn, digests } = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
    const recordDigests: string[] = digests ?? this.fileMap.files.map(file => sha256(fs.readFileSync(path.join(runDir, file.id + '.json'))));
    if (sha256(JSON.stringify([this.promptPrefix, recordDigests])) !== snapshot) throw new Error('Engineering source snapshot mismatch.');
    this.digests = new Map(this.fileMap.files.map((file, i) => [file.id, recordDigests[i]]));
    this.snapshot = snapshot;
    this.handIn = freeze(handIn);
    this.evidence = new RunEvidence(runDir, snapshot, this.fileMap.files, id => this.records(id), id => this.visual.evidence(id));
    const parse: import('./outputs.js').ParseOutput = (relativePath, bytes) => convert({ relativePath, load: () => bytes }, {});
    this.checks = new EngineerChecks(runDir, this, parse);
    this.draft = new EngineerDraft(runDir, this, this.checks, parse);
    this.review = new EngineerReview(runDir, this, this.draft, parse);
  }

  governing(fileId: string, reason: string) { return this.evidence.governing(fileId, reason); }
  saveFact(input: FactInput, signal?: AbortSignal) { return this.evidence.saveFact(input, signal); }
  saveRule(input: RuleInput, signal?: AbortSignal) { return withRunLease(this.runDir, () => this.evidence.saveRule(input, signal)); }
  evidenceRecords(kind: 'facts'): ReturnType<RunEvidence['facts']>;
  evidenceRecords(kind: 'rules'): ReturnType<RunEvidence['rules']>;
  evidenceRecords(kind: 'coverage'): ReturnType<RunEvidence['coverage']>;
  evidenceRecords(kind: 'checks'): Promise<ReturnType<EngineerChecks['records']>>;
  evidenceRecords(kind: EvidenceKind | 'checks') { return kind === 'checks' ? Promise.resolve(this.checks.records()) : this.evidence.listRecords(kind); }
  readEvidence(kind: EvidenceKind | 'checks' | 'manifest' | DraftEvidenceKind | ReviewEvidenceKind, options: Pick<ReadRequest, 'budget' | 'continuation'> = {}) {
    const isReview = (reviewEvidenceKinds as readonly string[]).includes(kind);
    if (kind === 'checks' || kind === 'manifest' || isReview || (draftEvidenceKinds as readonly string[]).includes(kind)) {
      const values = kind === 'checks' ? this.checks.records() : kind === 'manifest' ? [this.checks.manifest()]
        : isReview ? this.review.records(kind as ReviewEvidenceKind) : this.draft.records(kind as DraftEvidenceKind);
      const slices = values.map((value, recordIndex) => {
        const text = JSON.stringify(value);
        return { fileId: kind, recordIndex, record: { kind: 'text' as const, text }, start: 0, end: text.length };
      });
      return Promise.resolve(paginate(slices, this.key([kind, values]), options.continuation, options.budget));
    }
    return this.evidence.read(kind as EvidenceKind, options);
  }
  check(root: string, definition: CheckInput, signal?: AbortSignal) {
    return withRunLease(this.runDir, () => this.checks.check(root, definition, signal));
  }
  guard(root: string, options: { signal?: AbortSignal; issues?: string[] } = {}) {
    return withRunLease(this.runDir, () => {
      const review = this.review.handIn(root);
      const issues = [...(options.issues ?? []), ...this.draft.issues(root), ...(review?.openBlockers.map(item => 'Open review blocker: ' + item.id) ?? [])];
      return this.checks.guard(root, { issues, review, signal: options.signal });
    });
  }
  draftAction(root: string, action: DraftAction, signal?: AbortSignal) { return this.draft.run(root, action, signal); }
  draftStatus(root: string) { return this.draft.status(root); }
  compareAlternative(root: string, signal?: AbortSignal) { return this.checks.guard(root, { publish: false, signal }); }
  promoteAlternative(root: string, candidate: string, signal?: AbortSignal) { return this.draft.promoteAlternative(root, candidate, signal); }
  deliverableFiles(root: string) { return this.draft.files(root); }
  runReview(root: string, options: ReviewOptions) { return this.review.run(root, options); }
  runReviewLoop(root: string, options: ReviewOptions) { return this.review.loop(root, options); }
  runFix(root: string, findingId: string, options: ReviewOptions) { return this.review.fix(root, findingId, options); }
  reviewStatus(root: string) { return this.review.status(root); }
  reviewOperand(root: string, operand: Parameters<EngineerChecks['operand']>[1]) { return this.checks.operand(root, operand); }
  scopedEvidence(directory: string) {
    return new RunEvidence(directory, this.snapshot, this.fileMap.files, id => this.records(id), id => this.visual.evidence(id));
  }
  reviewReadTools(evidence: RunEvidence) {
    return createEngineerTools(this, { readEvidence: evidence }).filter(tool =>
      ['engineer_map', 'engineer_search', 'engineer_geometry', 'engineer_read'].includes(tool.name));
  }
  runDeliveryModel(root: string, options: EngineerSessionOptions, hasRules: boolean, alternative?: string, requestedEffort: EffortLevel = 'medium') {
    const tools = createEngineerTools(this, { vision: options.vision }).filter(tool =>
      !['engineer_governing', 'engineer_rule', 'engineer_fact', 'engineer_draft', 'engineer_check', 'engineer_guard'].includes(tool.name) &&
      (hasRules || tool.name !== 'engineer_evidence'));
    tools.push({
      name: 'engineer_write_output',
      description: 'Write the completed deliverable at its exact required path using UTF-8 text (for text/code files) or base64 data (for binaries).',
      inputSchema: { type: 'object', properties: {
        path: { type: 'string' },
        text: { type: 'string', description: 'UTF-8 text content for text/source deliverables (use instead of base64 data).' },
        data: { type: 'string', description: 'Base64 file bytes for binary deliverables.' },
      }, required: ['path'], additionalProperties: false },
      activityKind: 'edit', isReadOnly: () => false, isConcurrencySafe: () => false,
      execute: async (input, context) => {
        try {
          const sha256 = await this.draft.writeDeliverable(root, input.path as string, {
            data: input.data as string | undefined,
            text: input.text as string | undefined,
          }, context.signal);
          return { output: JSON.stringify({ sha256 }), activityTitle: 'Write deliverable' };
        } catch (error) {
          return { output: JSON.stringify({ error: (error as Error).message }), isError: true, activityTitle: 'Write deliverable' };
        }
      },
    });
    const effort = reconcileEffort(requestedEffort, getSupportedEfforts(options.binding.provider.kind, options.binding.modelRef.modelId));
    const prompt = alternative ? 'Try alternatives. Independently produce a complete deliverable using this approach: ' + alternative +
      '\nUse the same current rules and exact grader paths. Read engineer_evidence with kind checks before writing. Preserve the format required by those check definitions. For schedule checks write JOB | CREW | HH:MM | HH:MM rows with no pipe-delimited header and a line Staffing assumption: N crews. Write each completed output. Preserve any remaining uncertainty.'
      : 'Complete the deliverables. Inspect the deciding sources (for PNG drawings, use engineer_sweep or engineer_render + engineer_inspect), write each required file early using UTF-8 text for code/text deliverables (or base64 data for binaries), and when engineer_task_exec is available, inspect existing stubs/packages and run/validate generated scripts in the task working directory before finalizing.';
    return runEngineerSession(this, root, prompt + (hasRules ? ' Read the recorded Rules list before producing outputs.' : ''),
      bindOutputRoot(tools, root), 'executor', effort, options);
  }
  runDraftModel(root: string, stage: 'safe-draft' | 'improve', options: EngineerSessionOptions, requestedEffort: EffortLevel = 'medium') {
    const tools = createEngineerTools(this, { vision: options.vision }).filter(tool => stage === 'safe-draft'
      ? !['engineer_governing', 'engineer_rule', 'engineer_fact'].includes(tool.name)
      : !['engineer_governing', 'engineer_rule', 'engineer_fact', 'engineer_check', 'engineer_guard'].includes(tool.name));
    const effort = reconcileEffort(requestedEffort, getSupportedEfforts(options.binding.provider.kind, options.binding.modelRef.modelId));
    return runEngineerSession(this, root, stage === 'safe-draft' ? SAFE_DRAFT_PROMPT : IMPROVE_PROMPT,
      bindOutputRoot(tools, root), 'executor', effort, options);
  }
  runSourceModel(root: string, stage: 'read' | 'rules', options: EngineerSessionOptions, alternatives = false) {
    const tools = createEngineerTools(this, { vision: options.vision }).filter(tool =>
      !['engineer_draft', 'engineer_check', 'engineer_guard'].includes(tool.name));
    const supported = getSupportedEfforts(options.binding.provider.kind, options.binding.modelRef.modelId);
    const effort = stage === 'read' ? supported.at(-1) ?? 'auto' : reconcileEffort('medium', supported);
    const prompt = (stage === 'read' ? READ_FILES_PROMPT : OMISSIONS_PROMPT) + (alternatives
      ? ' If the governing sources support two materially different designs and lack a decisive check, record alternatives on the relevant rule with two distinct interpretations, the reason no check resolves the choice, and cited verified fact IDs. Do not propose alternatives for ordinary verified decisions.' : '');
    return runEngineerSession(this, root, prompt,
      tools, 'executor', effort, options);
  }
  async readAndReview(model: (request: { stage: 'read' | 'omissions'; prompt: string; effort: 'deep' | 'normal'; prefix: string;
    task: string; tools: ReturnType<typeof createEngineerTools> }) => Promise<void>, vision?: VisionBinding) {
    const tools = createEngineerTools(this, { vision });
    const shared = { prefix: this.promptPrefix, task: this.handIn.task, tools };
    await model({ ...shared, stage: 'read', effort: 'deep', prompt: READ_FILES_PROMPT });
    await model({ ...shared, stage: 'omissions', effort: 'normal', prompt: OMISSIONS_PROMPT });
  }

  private records(fileId: string): SourceRecord[] {
    const bytes = fs.readFileSync(path.join(this.runDir, fileId + '.json'));
    if (sha256(bytes) !== this.digests.get(fileId)) throw new Error('Extracted source digest mismatch.');
    return JSON.parse(bytes.toString('utf8'));
  }

  private requireFile(fileId: string): FileEntry {
    const file = this.fileMap.files.find(entry => entry.id === fileId);
    if (!file) throw new Error('Unknown file ID. Consult the engineering file map.');
    return file;
  }

  render(request: RenderRequest) {
    return this.visual.render(this.requireFile(request.fileId), request);
  }

  inspect(cropId: string, question: string, vision?: VisionBinding, confirm?: string, signal?: AbortSignal) {
    return this.visual.inspect(cropId, question, vision, confirm, signal);
  }

  visualEvidence(id: string) {
    return this.visual.evidence(id);
  }

  async sweep(fileId: string, vision?: VisionBinding, signal?: AbortSignal) {
    const result = await this.visual.sweep(this.requireFile(fileId), this.records(fileId), vision, signal);
    this.evidence.recordSweep(result);
    return result;
  }

  sweepEvidence(id: string) {
    return this.visual.sweepEvidence(id);
  }

  recalculate(fileId: string, output: string) {
    return recalculateWorkbook(this.runDir, this.requireFile(fileId), output);
  }

  map({ budget, continuation }: Pick<ReadRequest, 'budget' | 'continuation'> = {}): string {
    return paginate([{ fileId: 'map', recordIndex: 0, record: { kind: 'text', text: this.promptPrefix },
      start: 0, end: this.promptPrefix.length }], this.key(['map']), continuation, budget);
  }

  geometry({ fileId, entity, query, continuation, budget }: GeometryRequest): string {
    if (!this.fileMap.files.some(file => file.id === fileId)) return failure('UNKNOWN_FILE');
    if (!geometryQueries.includes(query as GeometryQuery)) return failure('UNSUPPORTED_QUERY');
    const records = this.records(fileId);
    const recordIndex = records.findIndex(({ locator }) => locator && 'selector' in locator && locator.selector === entity);
    if (recordIndex < 0) return failure('UNKNOWN_ENTITY');
    const { locator, geometry } = records[recordIndex];
    const result = geometry && geometryResult(geometry, query as GeometryQuery);
    if (!result) return failure('UNSUPPORTED_QUERY');
    const text = JSON.stringify(result);
    return paginate([{ fileId, recordIndex, record: { kind: 'text', locator, text }, start: 0, end: text.length }],
      this.key(['geometry', fileId, entity, query]), continuation, budget);
  }

  search({ query, continuation, budget }: SearchRequest): string {
    if (typeof query !== 'string' || !query.length) return failure('INVALID_QUERY');
    const needle = foldForSearch(query);
    const slices: Slice[] = [];
    for (const { id: fileId } of this.fileMap.files) {
      for (const [recordIndex, record] of this.records(fileId).entries()) {
        if (record.kind !== 'text' && record.kind !== 'cell') continue;
        if (record.field === 'source') continue;
        const text = foldForSearch(record.text);
        let start = text.indexOf(needle);
        while (start !== -1) {
          const end = start + needle.length;
          slices.push({ fileId, recordIndex, record, start, end });
          start = text.indexOf(needle, end);
        }
      }
    }
    return paginate(slices, this.key(['search', query]), continuation, budget);
  }

  read({ fileId, lines, pages, range: cells, record: recordNumber, records: recordRange, section, entity, view, count, context,
    continuation, budget }: ReadRequest, evidence = this.evidence): string {
    const tracked = (slices: Slice[], selection: unknown[]) =>
      evidence.recordRead(fileId, paginate(slices, this.key(selection), continuation, budget));
    const file = this.fileMap.files.find(entry => entry.id === fileId);
    if (!file) return failure('UNKNOWN_FILE');
    if ([cells, lines, pages, recordNumber, recordRange, section, entity, view].filter(value => value !== undefined).length > 1
      || (lines !== undefined && !readRange(lines, file.lineCount))
      || (pages !== undefined && !readRange(pages, file.pageCount))
      || (view === undefined && (count !== undefined || context !== undefined))) return failure('INVALID_RANGE');
    const sectionLines = section === undefined ? undefined : file.sections?.find(item => item.lines[0] === section)?.lines;
    if (section !== undefined && !sectionLines) return failure('INVALID_RANGE');
    const records = this.records(fileId);
    if (entity !== undefined) {
      const slices: Slice[] = [];
      for (const [recordIndex, record] of records.entries()) {
        const { locator } = record;
        if (locator && 'selector' in locator && locator.selector === entity) {
          slices.push({ fileId, recordIndex, record, start: 0, end: record.text.length });
        }
      }
      return slices.length ? tracked(slices, ['entity', fileId, entity]) : failure('UNKNOWN_ENTITY');
    }
    if (view !== undefined) {
      const name = file.attachment?.name ?? file.relativePath;
      if (path.extname(name).toLowerCase() !== '.log' || file.lineCount === undefined) return failure('INVALID_RANGE');
      const selected = selectLog(records, { view, count, context });
      if (!selected) return failure('INVALID_RANGE');
      const slices = selected.map(recordIndex => ({
        fileId, recordIndex, record: records[recordIndex], start: 0, end: records[recordIndex].text.length,
      }));
      return tracked(slices, ['read-log', fileId, view, count, context]);
    }
    if (recordNumber !== undefined && (!Number.isSafeInteger(recordNumber) || recordNumber < 0 || recordNumber >= records.length)) {
      return failure('INVALID_RANGE');
    }
    if (recordRange !== undefined && (!Array.isArray(recordRange) || recordRange.length !== 2
      || !recordRange.every(Number.isSafeInteger) || recordRange[0] < 0 || recordRange[0] > recordRange[1]
      || recordRange[1] >= records.length)) return failure('INVALID_RANGE');
    if (cells !== undefined) {
      const selection = selectCells(records, cells, file.spreadsheet);
      if ('error' in selection) return failure(selection.error);
      const slices = selection.entries.map(([recordIndex, record]) =>
        ({ fileId, recordIndex, record, start: 0, end: record.text.length }));
      return tracked(slices, ['read', fileId, cells]);
    }
    const lineRange = lines ?? sectionLines;
    const range = lineRange ?? pages;
    const slices: Slice[] = [];
    for (const [recordIndex, record] of records.entries()) {
      if (recordNumber !== undefined && recordIndex !== recordNumber) continue;
      if (recordRange && (recordIndex < recordRange[0] || recordIndex > recordRange[1])) continue;
      if (recordNumber === undefined && !recordRange && !lineRange && file.spreadsheet?.format === 'csv'
        && record.locator && 'line' in record.locator) continue;
      if (range) {
        const locator = record.locator;
        const position = locator && (lineRange && 'line' in locator ? locator.line : pages && 'page' in locator ? locator.page : undefined);
        if (position === undefined || position < range[0] || position > range[1]) continue;
      }
      slices.push({ fileId, recordIndex, record, start: 0, end: record.text.length });
    }
    const selection = recordNumber !== undefined ? ['record', recordNumber] : recordRange ? ['records', recordRange]
      : section !== undefined ? ['section', section] : [];
    return tracked(slices, ['read', fileId, lines, pages, ...selection]);
  }

  private key(selection: unknown[]): string {
    return sha256(JSON.stringify([this.snapshot, ...selection])).slice(0, 24);
  }
}
