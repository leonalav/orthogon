import type { ActivityStepKind } from '../../ui/components/ActivityBlock.js';
import type { AgentMode } from '../../ui/components/StatusBar.js';
import type { MediaAttachment } from '../media.js';
import type { LspManager } from '../lsp.js';
import type { BackgroundProcessManager } from '../processManager.js';
import type { SandboxMode } from '../sandbox.js';
import type { SshWorkspaceClient } from '../sshTransport.js';
import type { FileReadEvidence, FileStateCache, ReadEvidenceLookup } from './fileState.js';
import type { ToolRegistry } from './registry.js';

export interface AskUserRequest {
  question: string;
  options: string[];
  multiSelect: boolean;
}

export interface AskUserResponse {
  selected: string[];
  customText?: string;
  cancelled?: boolean;
}

export interface ApprovalPreview {
  target: string;
  detail?: string;
  diffPreview?: string[];
  diffStats?: {
    added: number;
    removed: number;
  };
}

export interface ToolExecutionContext {
  workspaceCwd: string;
  isSshWorkspace: boolean;
  sessionId: string;
  mode: AgentMode;
  signal: AbortSignal;
  fileState: FileStateCache;
  /** Evidence from the model request that produced this tool batch, after pruning. */
  hasReadEvidence?: ReadEvidenceLookup;
  registry?: ToolRegistry;
  processManager?: BackgroundProcessManager;
  lspManager?: LspManager;
  sandboxMode?: SandboxMode;
  sshClient?: SshWorkspaceClient;
  onAskUser?: (req: AskUserRequest) => Promise<AskUserResponse>;
  onFileReadDiscoverInstructions?: (absPath: string) => string | null;
  onProgress?: (detail: string) => void;
  onBeforeFileMutate?: (absPath: string) => Promise<void>;
}

export interface ToolExecutionResult {
  output: string;
  isError?: boolean;
  /** Short title shown in ActivityBlock (e.g. "src/App.tsx (lines 1-120)") */
  activityTitle: string;
  /** Optional 1-line detail shown under the expanded ActivityBlock step */
  activityDetail?: string;
  diffStats?: {
    added: number;
    removed: number;
  };
  attachments?: MediaAttachment[];
  skipOutputTruncation?: boolean;
  /** Carry onto a successful transcript result only if the output is delivered intact. */
  readEvidence?: FileReadEvidence;
}

export interface ToolDefinition {
  name: string;
  description: string;
  activityKind: ActivityStepKind;
  inputSchema: Record<string, unknown>;
  /** Fail-closed defaults: false if omitted */
  deferred?: boolean;
  isReadOnly?: (input: Record<string, unknown>) => boolean;
  isConcurrencySafe?: (input: Record<string, unknown>) => boolean;
  isDestructive?: (input: Record<string, unknown>) => boolean;
  maxResultChars?: number;
  truncationMode?: 'head' | 'head-tail';
  formatApprovalPreview?: (
    input: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => ApprovalPreview;
  /** Compact security-relevant string for the Automatic mode classifier ('' = skip classifier) */
  toClassifierInput?: (input: Record<string, unknown>) => string;
  /** Semantic validation before permissions (returns error message to feed back to model, or null) */
  validateInput?: (
    input: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => string | null;
  execute: (
    input: Record<string, unknown>,
    ctx: ToolExecutionContext,
  ) => Promise<ToolExecutionResult>;
}

/** Fail-closed read-only check for a tool call. */
export function isToolReadOnly(
  tool: ToolDefinition,
  input: Record<string, unknown>,
): boolean {
  try {
    return tool.isReadOnly ? tool.isReadOnly(input) === true : false;
  } catch {
    return false;
  }
}

/** Fail-closed concurrency-safety check for a tool call. */
export function isToolConcurrencySafe(
  tool: ToolDefinition,
  input: Record<string, unknown>,
): boolean {
  try {
    return tool.isConcurrencySafe ? tool.isConcurrencySafe(input) === true : false;
  } catch {
    return false;
  }
}
