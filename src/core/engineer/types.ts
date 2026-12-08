export type Box = [left: number, top: number, right: number, bottom: number];

export type PageLocator = { page: number; label?: string; box?: Box; table?: number; row?: number; column?: number };
export type SheetVisibility = 'visible' | 'hidden' | 'veryHidden';
export interface CellLocator {
  sheet: string;
  address: string;
  row: number;
  column: number;
  visibility: SheetVisibility;
  rowHidden?: boolean;
  sourceLine?: number;
  sourceEndLine?: number;
}

export interface WordLocator {
  part: string;
  paragraph?: number;
  table?: number;
  row?: number;
  cell?: number;
  textBox?: number;
  comment?: string;
  startColumn?: number;
  endColumn?: number;
}

export interface MailLocator {
  mimePart: string;
  line?: number;
  partLine?: number;
  header?: string;
  region?: 'body' | 'quote' | 'html';
  startColumn?: number;
  endColumn?: number;
}

export type XYZ = [number, number, number];
export interface Bounds3 { min: XYZ; max: XYZ }
export interface DxfLocator {
  selector: string;
  entity: string;
  type: string;
  layout: string;
  layer: string;
  insertPath: string[];
  attribute?: string;
}
export interface GeometryUnits {
  status: 'resolved' | 'missing' | 'unitless' | 'conflicting' | 'unsupported';
  symbol?: string;
  metresPerUnit?: number;
  evidence: Record<string, unknown>[];
}
export type GeometryQuery = 'position' | 'bounds' | 'length' | 'volume';
export interface GeometryRecord {
  units: GeometryUnits;
  frame: string;
  values: Partial<{ position: XYZ; bounds: Bounds3; length: number; volume: number }>;
  method?: string;
  diagnostic?: string;
}
export interface CadInfo {
  units: GeometryUnits;
  layers: { name: string; count: number }[];
  blocks: { name: string; handle: string; units: number; base: XYZ }[];
  supportedModelspaceShapes: number;
  supportedModelspaceBounds?: Bounds3;
}
export interface IfcLocator {
  selector: string;
  stepId: number;
  globalId: string | null;
  type: string;
  field?: 'property' | 'quantity' | 'material';
  name?: string;
  sourceStepId?: number;
  sourceType?: string;
  relationshipStepId?: number;
  setStepId?: number;
  setName?: string;
  unitStepId?: number;
}
export interface PlyLocator {
  selector: string;
  section: 'mesh' | 'vertex' | 'face';
  first?: number;
  last?: number;
}
export interface BimInfo {
  schema: string;
  units: GeometryUnits;
  counts: Record<string, number>;
  spatial: { stepId: number; name: string | null; type: string; parent: number | null }[];
}
export interface MeshInfo {
  encoding: 'ascii' | 'binary_little_endian';
  vertexCount: number;
  faceCount: number;
  units: GeometryUnits;
  bounds: Bounds3;
}

export type Locator = { line: number; startColumn?: number; endColumn?: number }
  | PageLocator | CellLocator | { box: Box } | WordLocator | MailLocator | DxfLocator | IfcLocator | PlyLocator | { section: string };

export interface WordEvidence {
  version?: 'original' | 'revised';
  edits?: { id?: string; author?: string; date?: string; state: 'inserted' | 'deleted'; start: number; end: number }[];
  comment?: { author?: string; date?: string; anchors?: WordLocator[]; anchorRecords?: Range };
}

export interface SourceRecord {
  kind: 'text' | 'cell' | 'page' | 'diagnostic' | 'anchor';
  locator?: Locator;
  text: string;
  source?: 'vector' | 'ocr';
  field?: 'formula' | 'value' | 'comment' | 'source' | 'name';
  state?: 'literal' | 'cached' | 'cached-error' | 'missing-cache' | 'blank';
  valueType?: 'number' | 'boolean' | 'string' | 'error' | 'date' | 'blank';
  word?: WordEvidence;
  geometry?: GeometryRecord;
  /** Positioned PDF text spans. Offsets use UTF-16 code units. */
  spans?: { start: number; end: number; box: Box }[];
}

export interface Diagnostic {
  message: string;
  locator?: Locator;
}

export interface PageInfo {
  page: number;
  label?: string;
  status: 'extracted' | 'empty' | 'failed';
  width?: number;
  height?: number;
  content: ('text' | 'table' | 'graphic' | 'image')[];
  needsVisualInspection: boolean;
  rotation?: number;
  sourceBounds?: Box;
  drawingLabels?: { kind: 'title' | 'sheet' | 'revision' | 'callout'; text: string; box: Box }[];
}

export interface OutlineItem {
  title: string;
  page?: number;
  level: number;
  locator?: WordLocator;
}

export interface AttachmentInfo {
  name: string;
  mimePart: string;
  mediaType: string;
}

export interface MailInfo {
  subject: string | null;
  from: string | null;
  messageId: string | null;
  references: string[];
  inReplyTo: string[];
  sent: { raw?: string; iso?: string; locator: MailLocator };
  threadId?: string;
  parentFileId?: string;
}

export interface SymbolLocation {
  name: string;
  kind: string;
  scope: string[];
  lines: Range;
  startColumn: number;
  endColumn: number;
}

export interface SourceSymbol extends SymbolLocation {
  id: string;
  fileId: string;
}

export interface SheetInfo {
  name: string;
  visibility: SheetVisibility;
  rows: number;
  columns: number;
  hiddenRows: number[];
  mergedRanges: string[];
  comments: string[];
  status?: 'failed';
}

export interface SpreadsheetInfo {
  format: 'xlsx' | 'xlsm' | 'xls' | 'csv';
  sheets: SheetInfo[];
  names: { name: string; expression: string; sheet?: string }[];
  encoding?: string;
  delimiter?: string;
}

export interface AdapterResult {
  status: 'extracted' | 'partial' | 'failed' | 'unsupported';
  lineCount?: number;
  pageCount?: number;
  sheetCount?: number;
  spreadsheet?: SpreadsheetInfo;
  cad?: CadInfo;
  bim?: BimInfo;
  mesh?: MeshInfo;
  headings?: string[];
  sections?: { title: string; level: number; lines: Range }[];
  symbols?: SymbolLocation[];
  email?: MailInfo;
  attachments?: (AttachmentInfo & { encoded: string })[];
  titleBlock?: Record<string, string>;
  metadata?: Record<string, string>;
  revision?: string;
  dates?: Record<string, string>;
  pages?: PageInfo[];
  image?: { format: string; width: number; height: number };
  outline?: OutlineItem[];
  diagnostics: Diagnostic[];
  records: SourceRecord[];
}

export interface AdapterInput {
  relativePath: string;
  bytes: Buffer;
}

export type Adapter = (input: AdapterInput) => AdapterResult | Promise<AdapterResult>;

export interface FileEntry extends Omit<AdapterResult, 'records' | 'attachments' | 'symbols'> {
  id: string;
  relativePath: string;
  sha256: string | null;
  mediaType: string;
  byteSize: number | null;
  attachment?: AttachmentInfo & { parentFileId: string };
  symbols?: SourceSymbol[];
}

export interface RevisionHint {
  olderFileId: string;
  newerFileId: string;
  evidence: { source: 'filename' | 'metadata' | 'title-block' | 'email-date' | 'email-reply'; fileId: string; value: string; locator?: MailLocator }[];
}

export interface FileMap {
  version: 1;
  files: FileEntry[];
  revisions: RevisionHint[];
}

export type Range = [first: number, last: number];

export interface ReadRequest {
  fileId: string;
  lines?: Range;
  pages?: Range;
  range?: string;
  record?: number;
  records?: Range;
  section?: number;
  entity?: string;
  view?: 'head' | 'tail' | 'errors';
  count?: number;
  context?: number;
  continuation?: string;
  budget?: number;
}

export interface SearchRequest {
  query: string;
  continuation?: string;
  budget?: number;
}

export interface GeometryRequest {
  fileId: string;
  entity: string;
  query: string;
  continuation?: string;
  budget?: number;
}
