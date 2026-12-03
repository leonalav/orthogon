import { type ChildProcessWithoutNullStreams, execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export interface LspDiagnostic {
  line: number;
  character: number;
  severity: 'error' | 'warning' | 'info' | 'hint';
  message: string;
  source?: string;
}

export interface LspServerSpec {
  id: string;
  command: string;
  args: string[];
  extensions: string[];
  languageId: string;
}

export interface LspServerStatus {
  id: string;
  command: string;
  extensions: string[];
  state: 'running' | 'available' | 'missing' | 'error';
  error?: string;
}

export type LspOperation = 'definition' | 'references' | 'hover' | 'symbols' | 'diagnostics';

const DEFAULT_LSP_SPECS: readonly LspServerSpec[] = [
  {
    id: 'typescript',
    command: 'typescript-language-server',
    args: ['--stdio'],
    extensions: ['.ts', '.tsx', '.js', '.jsx', '.mts', '.cts'],
    languageId: 'typescript',
  },
  {
    id: 'python',
    command: 'pyright-langserver',
    args: ['--stdio'],
    extensions: ['.py'],
    languageId: 'python',
  },
  {
    id: 'rust',
    command: 'rust-analyzer',
    args: [],
    extensions: ['.rs'],
    languageId: 'rust',
  },
  {
    id: 'go',
    command: 'gopls',
    args: [],
    extensions: ['.go'],
    languageId: 'go',
  },
  {
    id: 'clangd',
    command: 'clangd',
    args: [],
    extensions: ['.c', '.cpp', '.cc', '.h', '.hpp'],
    languageId: 'cpp',
  },
];

const RPC_TIMEOUT_MS = 8000;

function commandExistsOnPath(cmd: string): boolean {
  if (path.isAbsolute(cmd)) return fs.existsSync(cmd);
  try {
    const checker = process.platform === 'win32' ? 'where' : 'which';
    execFileSync(checker, [cmd], {
      stdio: ['ignore', 'ignore', 'ignore'],
      timeout: 1500,
      windowsHide: true,
    });
    return true;
  } catch {
    return false;
  }
}

function mapSeverity(num?: number): LspDiagnostic['severity'] {
  if (num === 1) return 'error';
  if (num === 2) return 'warning';
  if (num === 3) return 'info';
  return 'hint';
}

function inferLanguageId(absPath: string, fallback: string): string {
  const ext = path.extname(absPath).toLowerCase();
  if (ext === '.tsx') return 'typescriptreact';
  if (ext === '.jsx') return 'javascriptreact';
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return 'javascript';
  if (ext === '.ts' || ext === '.mts' || ext === '.cts') return 'typescript';
  if (ext === '.py') return 'python';
  if (ext === '.rs') return 'rust';
  if (ext === '.go') return 'go';
  if (ext === '.c') return 'c';
  if (ext === '.cpp' || ext === '.cc' || ext === '.hpp') return 'cpp';
  return fallback;
}

class LspClientConnection {
  readonly spec: LspServerSpec;
  private readonly rootUri: string;
  private child: ChildProcessWithoutNullStreams;
  private nextId = 1;
  private rxBuf = Buffer.alloc(0);
  private closed = false;
  private readonly docVersions = new Map<string, number>();
  private readonly diagnosticsByUri = new Map<string, LspDiagnostic[]>();
  private readonly diagWaiters = new Map<string, Array<(diags: LspDiagnostic[]) => void>>();
  private readonly pending = new Map<
    number,
    { resolve: (val: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();
  private readyPromise: Promise<void>;

  constructor(spec: LspServerSpec, workspaceCwd: string) {
    this.spec = spec;
    this.rootUri = pathToFileURL(path.resolve(workspaceCwd)).href;
    this.child = spawn(spec.command, spec.args, {
      cwd: workspaceCwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(spec.command),
    });

    this.child.stdout.on('data', (chunk: Buffer) => this.onStdout(chunk));
    this.child.on('error', (err) => {
      this.closed = true;
      this.rejectAll(err instanceof Error ? err : new Error(String(err)));
    });
    this.child.on('close', (code) => {
      this.closed = true;
      this.rejectAll(new Error(`LSP ${spec.id} exited with code ${code ?? 0}`));
    });

    this.readyPromise = this.initialize();
  }

  private rejectAll(err: Error): void {
    for (const [id, p] of this.pending.entries()) {
      clearTimeout(p.timer);
      p.reject(err);
      this.pending.delete(id);
    }
  }

  private sendFrame(payload: Record<string, unknown>): void {
    if (this.closed) return;
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
    try {
      this.child.stdin.write(Buffer.concat([header, body]));
    } catch {
      // ignore closed pipe
    }
  }

  private onStdout(chunk: Buffer): void {
    this.rxBuf = Buffer.concat([this.rxBuf, chunk]);
    while (this.rxBuf.length > 0) {
      const headerEnd = this.rxBuf.indexOf('\r\n\r\n');
      if (headerEnd < 0) break;
      const headerText = this.rxBuf.slice(0, headerEnd).toString('utf8');
      const match = /Content-Length:\s*(\d+)/i.exec(headerText);
      if (!match) {
        this.rxBuf = this.rxBuf.slice(headerEnd + 4);
        continue;
      }
      const len = Number(match[1]);
      if (this.rxBuf.length < headerEnd + 4 + len) break;
      const bodyRaw = this.rxBuf.slice(headerEnd + 4, headerEnd + 4 + len).toString('utf8');
      this.rxBuf = this.rxBuf.slice(headerEnd + 4 + len);
      try {
        const msg = JSON.parse(bodyRaw) as Record<string, unknown>;
        this.handleMessage(msg);
      } catch {
        // ignore malformed JSON frame
      }
    }
  }

  private handleMessage(msg: Record<string, unknown>): void {
    if (typeof msg.id === 'number' && !msg.method) {
      const entry = this.pending.get(msg.id);
      if (!entry) return;
      clearTimeout(entry.timer);
      this.pending.delete(msg.id);
      if (msg.error && typeof msg.error === 'object') {
        const errObj = msg.error as { message?: string; code?: number };
        entry.reject(new Error(errObj.message || `LSP error ${errObj.code ?? ''}`));
      } else {
        entry.resolve(msg.result);
      }
      return;
    }

    if (msg.method === 'textDocument/publishDiagnostics' && msg.params && typeof msg.params === 'object') {
      const params = msg.params as {
        uri?: string;
        diagnostics?: Array<{
          range?: { start?: { line?: number; character?: number } };
          severity?: number;
          message?: string;
          source?: string;
        }>;
      };
      if (typeof params.uri === 'string') {
        const diags: LspDiagnostic[] = (Array.isArray(params.diagnostics) ? params.diagnostics : []).map(
          (d) => ({
            line: (d.range?.start?.line ?? 0) + 1,
            character: (d.range?.start?.character ?? 0) + 1,
            severity: mapSeverity(d.severity),
            message: String(d.message ?? '').trim(),
            ...(typeof d.source === 'string' && d.source ? { source: d.source } : {}),
          }),
        );
        this.diagnosticsByUri.set(params.uri, diags);
        const waiters = this.diagWaiters.get(params.uri);
        if (waiters && waiters.length > 0) {
          this.diagWaiters.delete(params.uri);
          for (const w of waiters) w(diags);
        }
      }
    }
  }

  private request(method: string, params: Record<string, unknown>, timeoutMs = RPC_TIMEOUT_MS): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error(`LSP ${this.spec.id} is closed.`));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`LSP request ${method} timed out`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.sendFrame({ jsonrpc: '2.0', id, method, params });
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    this.sendFrame({ jsonrpc: '2.0', method, params });
  }

  private async initialize(): Promise<void> {
    await this.request('initialize', {
      processId: process.pid,
      rootUri: this.rootUri,
      capabilities: {
        textDocument: {
          publishDiagnostics: {},
          hover: { contentFormat: ['markdown', 'plaintext'] },
          definition: { linkSupport: false },
          references: {},
          documentSymbol: {},
        },
      },
      clientInfo: { name: 'orthogonalis', version: '0.1.0' },
    });
    this.notify('initialized', {});
  }

  async ensureDocumentSynced(absPath: string): Promise<string> {
    await this.readyPromise;
    const uri = pathToFileURL(path.resolve(absPath)).href;
    const text = fs.readFileSync(absPath, 'utf8');
    const prevVersion = this.docVersions.get(uri);
    if (prevVersion === undefined) {
      this.docVersions.set(uri, 1);
      this.notify('textDocument/didOpen', {
        textDocument: {
          uri,
          languageId: inferLanguageId(absPath, this.spec.languageId),
          version: 1,
          text,
        },
      });
    } else {
      const nextVersion = prevVersion + 1;
      this.docVersions.set(uri, nextVersion);
      this.notify('textDocument/didChange', {
        textDocument: { uri, version: nextVersion },
        contentChanges: [{ text }],
      });
    }
    return uri;
  }

  async syncAndWaitForDiagnostics(absPath: string, waitMs = 600): Promise<LspDiagnostic[]> {
    const uri = pathToFileURL(path.resolve(absPath)).href;
    const waitPromise = new Promise<LspDiagnostic[]>((resolve) => {
      const list = this.diagWaiters.get(uri) ?? [];
      const timer = setTimeout(() => {
        const cur = this.diagWaiters.get(uri);
        if (cur) {
          this.diagWaiters.set(
            uri,
            cur.filter((fn) => fn !== wrapped),
          );
        }
        resolve(this.diagnosticsByUri.get(uri) ?? []);
      }, waitMs);
      const wrapped = (diags: LspDiagnostic[]) => {
        clearTimeout(timer);
        resolve(diags);
      };
      list.push(wrapped);
      this.diagWaiters.set(uri, list);
    });

    await this.ensureDocumentSynced(absPath);
    return waitPromise;
  }

  async query(
    operation: LspOperation,
    absPath: string,
    line = 1,
    character = 1,
  ): Promise<unknown> {
    if (operation === 'diagnostics') {
      return this.syncAndWaitForDiagnostics(absPath, 600);
    }
    const uri = await this.ensureDocumentSynced(absPath);
    const pos = { line: Math.max(0, line - 1), character: Math.max(0, character - 1) };

    if (operation === 'definition') {
      return this.request('textDocument/definition', { textDocument: { uri }, position: pos });
    }
    if (operation === 'references') {
      return this.request('textDocument/references', {
        textDocument: { uri },
        position: pos,
        context: { includeDeclaration: true },
      });
    }
    if (operation === 'hover') {
      return this.request('textDocument/hover', { textDocument: { uri }, position: pos });
    }
    return this.request('textDocument/documentSymbol', { textDocument: { uri } });
  }

  isClosed(): boolean {
    return this.closed;
  }

  dispose(): void {
    this.closed = true;
    try {
      this.notify('shutdown', {});
      this.notify('exit', {});
    } catch {
      // ignore
    }
    try {
      this.child.kill();
    } catch {
      // ignore
    }
  }
}

export function loadWorkspaceLspSpecs(workspaceCwd: string): LspServerSpec[] {
  const customPath = path.join(workspaceCwd, '.orthogonalis', 'lsp.json');
  const specs: LspServerSpec[] = [...DEFAULT_LSP_SPECS];
  if (!fs.existsSync(customPath)) return specs;

  try {
    const parsed = JSON.parse(fs.readFileSync(customPath, 'utf8')) as {
      servers?: Record<
        string,
        { command?: string; args?: string[]; extensions?: string[]; languageId?: string }
      >;
    };
    const rawServers = parsed?.servers;
    if (!rawServers || typeof rawServers !== 'object') return specs;

    for (const [id, cfg] of Object.entries(rawServers)) {
      if (!cfg || typeof cfg.command !== 'string' || !cfg.command.trim()) continue;
      const exts = Array.isArray(cfg.extensions)
        ? cfg.extensions.map((e) => (e.startsWith('.') ? e.toLowerCase() : `.${e.toLowerCase()}`))
        : [];
      if (exts.length === 0) continue;
      const idx = specs.findIndex((s) => s.id === id);
      const spec: LspServerSpec = {
        id,
        command: cfg.command.trim(),
        args: Array.isArray(cfg.args) ? cfg.args.map(String) : [],
        extensions: exts,
        languageId: typeof cfg.languageId === 'string' && cfg.languageId ? cfg.languageId : id,
      };
      if (idx >= 0) specs[idx] = spec;
      else specs.unshift(spec);
    }
  } catch {
    // ignore malformed lsp.json
  }
  return specs;
}

/** Manages lazy LSP server processes per language extension and passive diagnostics. */
export class LspManager {
  private readonly clients = new Map<string, LspClientConnection>();
  private readonly errors = new Map<string, string>();
  private workspaceCwd: string;

  constructor(workspaceCwd: string) {
    this.workspaceCwd = path.resolve(workspaceCwd);
  }

  setWorkspace(workspaceCwd: string): void {
    const next = path.resolve(workspaceCwd);
    if (next !== this.workspaceCwd) {
      this.dispose();
      this.workspaceCwd = next;
    }
  }

  private findSpecForFile(absPath: string): LspServerSpec | null {
    const ext = path.extname(absPath).toLowerCase();
    if (!ext) return null;
    const specs = loadWorkspaceLspSpecs(this.workspaceCwd);
    return specs.find((s) => s.extensions.includes(ext)) ?? null;
  }

  private getOrStartClient(spec: LspServerSpec): LspClientConnection | null {
    const existing = this.clients.get(spec.id);
    if (existing && !existing.isClosed()) {
      return existing;
    }
    if (!commandExistsOnPath(spec.command)) {
      return null;
    }
    try {
      const conn = new LspClientConnection(spec, this.workspaceCwd);
      this.clients.set(spec.id, conn);
      this.errors.delete(spec.id);
      return conn;
    } catch (err) {
      this.errors.set(spec.id, err instanceof Error ? err.message : String(err));
      return null;
    }
  }

  hasServerForFile(absPath: string): boolean {
    const spec = this.findSpecForFile(absPath);
    if (!spec) return false;
    const existing = this.clients.get(spec.id);
    if (existing && !existing.isClosed()) return true;
    return commandExistsOnPath(spec.command);
  }

  async syncFileAndGetDiagnostics(absPath: string, waitMs = 500): Promise<LspDiagnostic[]> {
    const spec = this.findSpecForFile(absPath);
    if (!spec) return [];
    const client = this.getOrStartClient(spec);
    if (!client) return [];
    try {
      return await client.syncAndWaitForDiagnostics(absPath, waitMs);
    } catch (err) {
      this.errors.set(spec.id, err instanceof Error ? err.message : String(err));
      return [];
    }
  }

  async query(
    operation: LspOperation,
    absPath: string,
    line = 1,
    character = 1,
  ): Promise<{ ok: true; result: unknown; serverId: string } | { ok: false; error: string }> {
    const spec = this.findSpecForFile(absPath);
    if (!spec) {
      return { ok: false, error: `No LSP server configured for extension "${path.extname(absPath)}".` };
    }
    const client = this.getOrStartClient(spec);
    if (!client) {
      return {
        ok: false,
        error: `Language server "${spec.command}" is not installed on PATH.`,
      };
    }
    try {
      const result = await client.query(operation, absPath, line, character);
      return { ok: true, result, serverId: spec.id };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.errors.set(spec.id, msg);
      return { ok: false, error: msg };
    }
  }

  getStatuses(): LspServerStatus[] {
    const specs = loadWorkspaceLspSpecs(this.workspaceCwd);
    return specs.map((spec) => {
      const client = this.clients.get(spec.id);
      const err = this.errors.get(spec.id);
      if (client && !client.isClosed()) {
        return { id: spec.id, command: spec.command, extensions: spec.extensions, state: 'running' };
      }
      if (err) {
        return {
          id: spec.id,
          command: spec.command,
          extensions: spec.extensions,
          state: 'error',
          error: err,
        };
      }
      return {
        id: spec.id,
        command: spec.command,
        extensions: spec.extensions,
        state: commandExistsOnPath(spec.command) ? 'available' : 'missing',
      };
    });
  }

  dispose(): void {
    for (const client of this.clients.values()) {
      client.dispose();
    }
    this.clients.clear();
    this.errors.clear();
  }
}
