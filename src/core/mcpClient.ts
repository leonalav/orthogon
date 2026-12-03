import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process';
import type { McpHttpConfig, McpServerConfig, McpStdioConfig } from './customize.js';
import type { ToolDefinition } from './tools/types.js';

export type McpServerHealth = 'connected' | 'auth-error' | 'error' | 'disabled';

export interface McpServerStatus {
  name: string;
  transport: 'stdio' | 'streamable-http';
  state: McpServerHealth;
  toolCount: number;
  errorTitle?: string;
  errorHint?: string;
}

interface McpRemoteToolSpec {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
  };
}

interface McpConnection {
  name: string;
  callTool: (toolName: string, args: Record<string, unknown>, signal: AbortSignal) => Promise<string>;
  close: () => Promise<void>;
}

const CONNECT_TIMEOUT_MS = 12000;
const CALL_TIMEOUT_MS = 45000;

/** Expand `${ENV_VAR}` placeholders cleanly and report any unset variable names. */
export function expandEnvTemplate(
  value: string,
  env: NodeJS.ProcessEnv = process.env,
): { expanded: string; missingVars: string[] } {
  const missingVars: string[] = [];
  const expanded = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_m, varName: string) => {
    const val = env[varName];
    if (val === undefined || val === '') {
      if (!missingVars.includes(varName)) missingVars.push(varName);
      return '';
    }
    return val;
  });
  return { expanded, missingVars };
}

/** Classify raw MCP transport/HTTP/protocol failures into neat user-facing diagnostics. */
export function classifyMcpError(
  serverName: string,
  rawMessage: string,
  httpStatus?: number,
  missingVars?: string[],
): { state: 'auth-error' | 'error'; errorTitle: string; errorHint: string } {
  if (missingVars && missingVars.length > 0) {
    return {
      state: 'auth-error',
      errorTitle: `Missing credentials for "${serverName}" (${missingVars.join(', ')})`,
      errorHint: `Export ${missingVars.join(', ')} or set a token in /customize -> [e] mcp.json.`,
    };
  }

  const lower = rawMessage.toLowerCase();
  const isAuth =
    httpStatus === 401 ||
    httpStatus === 403 ||
    /401|403|unauthoriz|forbidden|invalid[_ ]token|expired|oauth|api[_ ]?key|authentication|bearer/.test(
      lower,
    );

  if (isAuth) {
    const codeLabel = httpStatus ? `HTTP ${httpStatus}` : 'Authentication required';
    return {
      state: 'auth-error',
      errorTitle: `${codeLabel} on "${serverName}"`,
      errorHint:
        'Check your Bearer token / API key or OAuth credentials in /customize -> [e] mcp.json, then press [r] to reconnect.',
    };
  }

  return {
    state: 'error',
    errorTitle: `MCP "${serverName}" unavailable: ${rawMessage.slice(0, 72)}`,
    errorHint: 'Check server command/URL in /customize -> [e] mcp.json and press [r] to retry.',
  };
}

function sanitizeToolPart(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, '_').replace(/^_+|_+$/g, '') || 'tool';
}

function formatToolCallContent(result: unknown): { text: string; isError: boolean } {
  if (!result || typeof result !== 'object') {
    return { text: String(result ?? ''), isError: false };
  }
  const obj = result as { isError?: boolean; content?: Array<Record<string, unknown>> };
  const isError = obj.isError === true;
  if (!Array.isArray(obj.content)) {
    return { text: JSON.stringify(result, null, 2), isError };
  }

  const chunks: string[] = [];
  for (const part of obj.content) {
    if (!part || typeof part !== 'object') continue;
    if (part.type === 'text' && typeof part.text === 'string') {
      chunks.push(part.text);
    } else if (part.type === 'resource' && part.resource && typeof part.resource === 'object') {
      const r = part.resource as { text?: string; uri?: string };
      chunks.push(r.text ?? r.uri ?? JSON.stringify(part));
    } else {
      chunks.push(JSON.stringify(part));
    }
  }
  return { text: chunks.join('\n\n') || '(empty MCP tool response)', isError };
}

async function connectStdioMcp(
  serverName: string,
  cfg: McpStdioConfig,
): Promise<{ conn: McpConnection; tools: McpRemoteToolSpec[] }> {
  const missingVars: string[] = [];
  const args = (cfg.args ?? []).map((a) => {
    const exp = expandEnvTemplate(a);
    missingVars.push(...exp.missingVars);
    return exp.expanded;
  });

  const mergedEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') mergedEnv[k] = v;
  }
  if (cfg.env) {
    for (const [k, rawVal] of Object.entries(cfg.env)) {
      if (rawVal === '') {
        // Blank env placeholder defined explicitly for secret injection
        if (!process.env[k]) missingVars.push(k);
        continue;
      }
      const exp = expandEnvTemplate(rawVal);
      missingVars.push(...exp.missingVars);
      mergedEnv[k] = exp.expanded;
    }
  }
  if (missingVars.length > 0) {
    const err = new Error(`Missing env vars: ${missingVars.join(', ')}`) as Error & {
      missingVars?: string[];
    };
    err.missingVars = missingVars;
    throw err;
  }

  const child: ChildProcessWithoutNullStreams = spawn(cfg.command, args, {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: mergedEnv,
    windowsHide: true,
    shell: process.platform === 'win32' && /\.(cmd|bat)$/i.test(cfg.command) ? true : false,
  });

  let nextId = 1;
  let closed = false;
  let stderrTail = '';
  let rxBuf = Buffer.alloc(0);
  const pending = new Map<
    number,
    { resolve: (res: unknown) => void; reject: (err: Error) => void; timer: NodeJS.Timeout }
  >();

  child.stderr.on('data', (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString('utf8')).slice(-800);
  });

  const rejectAll = (reason: Error) => {
    for (const [id, entry] of pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(reason);
      pending.delete(id);
    }
  };

  const handleParsedMessage = (msg: Record<string, unknown>) => {
    const id = msg.id;
    if (typeof id !== 'number') return;
    const entry = pending.get(id);
    if (!entry) return;
    clearTimeout(entry.timer);
    pending.delete(id);
    if (msg.error && typeof msg.error === 'object') {
      const eObj = msg.error as { message?: string; code?: number };
      entry.reject(new Error(eObj.message || `JSON-RPC error ${eObj.code ?? ''}`));
    } else {
      entry.resolve(msg.result);
    }
  };

  child.stdout.on('data', (chunk: Buffer) => {
    rxBuf = Buffer.concat([rxBuf, chunk]);
    while (rxBuf.length > 0) {
      // Support both LSP/MCP Content-Length headers and newline-delimited JSON-RPC.
      const headerEnd = rxBuf.indexOf('\r\n\r\n');
      if (headerEnd >= 0 && rxBuf.slice(0, Math.min(32, headerEnd)).toString('utf8').toLowerCase().includes('content-length:')) {
        const headerText = rxBuf.slice(0, headerEnd).toString('utf8');
        const match = /Content-Length:\s*(\d+)/i.exec(headerText);
        if (!match) break;
        const bodyLen = Number(match[1]);
        if (rxBuf.length < headerEnd + 4 + bodyLen) break;
        const bodyRaw = rxBuf.slice(headerEnd + 4, headerEnd + 4 + bodyLen).toString('utf8');
        rxBuf = rxBuf.slice(headerEnd + 4 + bodyLen);
        try {
          handleParsedMessage(JSON.parse(bodyRaw) as Record<string, unknown>);
        } catch {
          // ignore malformed frame
        }
        continue;
      }

      const nlIdx = rxBuf.indexOf('\n');
      if (nlIdx < 0) break;
      const line = rxBuf.slice(0, nlIdx).toString('utf8').trim();
      rxBuf = rxBuf.slice(nlIdx + 1);
      if (!line.startsWith('{')) continue;
      try {
        handleParsedMessage(JSON.parse(line) as Record<string, unknown>);
      } catch {
        // wait/ignore partial non-JSON line
      }
    }
  });

  child.on('error', (err) => {
    rejectAll(err instanceof Error ? err : new Error(String(err)));
  });
  child.on('close', (code) => {
    closed = true;
    const msg = stderrTail.trim()
      ? `Process exited (${code ?? 0}): ${stderrTail.trim()}`
      : `Process exited with code ${code ?? 0}`;
    rejectAll(new Error(msg));
  });

  const sendFramed = (payload: Record<string, unknown>) => {
    const body = Buffer.from(JSON.stringify(payload), 'utf8');
    const header = Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'ascii');
    child.stdin.write(Buffer.concat([header, body]));
  };

  const rpc = (
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<unknown> => {
    if (closed) return Promise.reject(new Error(`MCP "${serverName}" closed.`));
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`Timed out waiting for ${method} on "${serverName}"`));
      }, timeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        pending.delete(id);
        reject(new Error(`Aborted ${method} on "${serverName}"`));
      };
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      pending.set(id, {
        resolve: (val) => {
          signal?.removeEventListener('abort', onAbort);
          resolve(val);
        },
        reject: (err) => {
          signal?.removeEventListener('abort', onAbort);
          reject(err);
        },
        timer,
      });
      sendFramed({ jsonrpc: '2.0', id, method, params });
    });
  };

  try {
    await rpc(
      'initialize',
      {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'orthogonalis', version: '0.1.0' },
      },
      CONNECT_TIMEOUT_MS,
    );
    sendFramed({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} });

    const listRes = (await rpc('tools/list', {}, CONNECT_TIMEOUT_MS)) as {
      tools?: McpRemoteToolSpec[];
    };
    const tools = Array.isArray(listRes?.tools) ? listRes.tools : [];

    const conn: McpConnection = {
      name: serverName,
      callTool: async (toolName, toolArgs, signal) => {
        const res = await rpc(
          'tools/call',
          { name: toolName, arguments: toolArgs },
          CALL_TIMEOUT_MS,
          signal,
        );
        const formatted = formatToolCallContent(res);
        if (formatted.isError) throw new Error(formatted.text);
        return formatted.text;
      },
      close: async () => {
        closed = true;
        try {
          child.kill();
        } catch {
          // ignore
        }
      },
    };
    return { conn, tools };
  } catch (err) {
    try {
      child.kill();
    } catch {
      // ignore
    }
    throw err;
  }
}

async function postHttpJsonRpc(
  url: string,
  headers: Record<string, string>,
  sessionId: string | null,
  body: Record<string, unknown>,
  timeoutMs: number,
  signal?: AbortSignal,
): Promise<{ result: unknown; sessionId: string | null }> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const res = await fetch(url, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json, text/event-stream',
        ...headers,
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      },
      body: JSON.stringify(body),
      signal: controller.signal,
    });

    const nextSessionId = res.headers.get('mcp-session-id') ?? sessionId;
    if (!res.ok) {
      const errText = (await res.text().catch(() => '')).slice(0, 300);
      const err = new Error(errText || `HTTP ${res.status} ${res.statusText}`) as Error & {
        httpStatus?: number;
      };
      err.httpStatus = res.status;
      throw err;
    }

    const contentType = res.headers.get('content-type') ?? '';
    const rawText = await res.text();
    let rpcObj: Record<string, unknown> | null = null;

    if (contentType.includes('text/event-stream')) {
      for (const line of rawText.split(/\r?\n/)) {
        if (!line.startsWith('data:')) continue;
        const data = line.slice(5).trim();
        if (!data || data === '[DONE]') continue;
        try {
          const parsed = JSON.parse(data) as Record<string, unknown>;
          if ('result' in parsed || 'error' in parsed) rpcObj = parsed;
        } catch {
          // skip non-JSON SSE line
        }
      }
    } else if (rawText.trim()) {
      rpcObj = JSON.parse(rawText) as Record<string, unknown>;
    }

    if (rpcObj?.error && typeof rpcObj.error === 'object') {
      const eObj = rpcObj.error as { message?: string; code?: number };
      throw new Error(eObj.message || `JSON-RPC error ${eObj.code ?? ''}`);
    }

    return { result: rpcObj?.result, sessionId: nextSessionId };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

async function connectHttpMcp(
  serverName: string,
  cfg: McpHttpConfig,
): Promise<{ conn: McpConnection; tools: McpRemoteToolSpec[] }> {
  const missingVars: string[] = [];
  const urlExp = expandEnvTemplate(cfg.url);
  missingVars.push(...urlExp.missingVars);

  const headers: Record<string, string> = {};
  if (cfg.headers) {
    for (const [k, v] of Object.entries(cfg.headers)) {
      const exp = expandEnvTemplate(v);
      missingVars.push(...exp.missingVars);
      headers[k] = exp.expanded;
    }
  }
  if (missingVars.length > 0) {
    const err = new Error(`Missing env vars: ${missingVars.join(', ')}`) as Error & {
      missingVars?: string[];
    };
    err.missingVars = missingVars;
    throw err;
  }

  let nextId = 1;
  let sessionId: string | null = null;

  const initRes = await postHttpJsonRpc(
    urlExp.expanded,
    headers,
    sessionId,
    {
      jsonrpc: '2.0',
      id: nextId++,
      method: 'initialize',
      params: {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'orthogonalis', version: '0.1.0' },
      },
    },
    CONNECT_TIMEOUT_MS,
  );
  sessionId = initRes.sessionId;

  const listRes = await postHttpJsonRpc(
    urlExp.expanded,
    headers,
    sessionId,
    { jsonrpc: '2.0', id: nextId++, method: 'tools/list', params: {} },
    CONNECT_TIMEOUT_MS,
  );
  sessionId = listRes.sessionId;

  const tools = Array.isArray((listRes.result as { tools?: McpRemoteToolSpec[] } | undefined)?.tools)
    ? ((listRes.result as { tools: McpRemoteToolSpec[] }).tools)
    : [];

  const conn: McpConnection = {
    name: serverName,
    callTool: async (toolName, toolArgs, signal) => {
      const callRes = await postHttpJsonRpc(
        urlExp.expanded,
        headers,
        sessionId,
        {
          jsonrpc: '2.0',
          id: nextId++,
          method: 'tools/call',
          params: { name: toolName, arguments: toolArgs },
        },
        CALL_TIMEOUT_MS,
        signal,
      );
      sessionId = callRes.sessionId;
      const formatted = formatToolCallContent(callRes.result);
      if (formatted.isError) throw new Error(formatted.text);
      return formatted.text;
    },
    close: async () => {},
  };
  return { conn, tools };
}

/** Manages live stdio & Streamable HTTP MCP server connections and generates Orthogonalis ToolDefinitions. */
export class McpRuntimeManager {
  private connections = new Map<string, McpConnection>();
  private tools: ToolDefinition[] = [];
  private statuses: McpServerStatus[] = [];

  getStatuses(): McpServerStatus[] {
    return this.statuses;
  }

  getTools(): ToolDefinition[] {
    return this.tools;
  }

  async syncServers(servers: Record<string, McpServerConfig>): Promise<McpServerStatus[]> {
    await this.dispose();

    const nextTools: ToolDefinition[] = [];
    const nextStatuses: McpServerStatus[] = [];

    const entries = Object.entries(servers);
    await Promise.all(
      entries.map(async ([serverName, cfg]) => {
        const transport: 'stdio' | 'streamable-http' =
          'url' in cfg ? 'streamable-http' : 'stdio';
        if (cfg.disabled === true) {
          nextStatuses.push({
            name: serverName,
            transport,
            state: 'disabled',
            toolCount: 0,
          });
          return;
        }

        try {
          const { conn, tools } =
            'url' in cfg
              ? await connectHttpMcp(serverName, cfg)
              : await connectStdioMcp(serverName, cfg);
          this.connections.set(serverName, conn);
          nextStatuses.push({
            name: serverName,
            transport,
            state: 'connected',
            toolCount: tools.length,
          });

          const safeSrv = sanitizeToolPart(serverName);
          for (const spec of tools) {
            const safeTool = sanitizeToolPart(spec.name);
            const fullName = `mcp__${safeSrv}__${safeTool}`;
            const readOnly = Boolean(spec.annotations?.readOnlyHint);
            nextTools.push({
              name: fullName,
              description: `[MCP:${serverName}] ${spec.description || spec.name}`,
              activityKind: 'mcp',
              inputSchema:
                spec.inputSchema && typeof spec.inputSchema === 'object'
                  ? spec.inputSchema
                  : { type: 'object', properties: {} },
              isReadOnly: () => readOnly,
              isConcurrencySafe: () => readOnly,
              toClassifierInput: (input) =>
                `${fullName} ${JSON.stringify(input).slice(0, 180)}`,
              execute: async (input, ctx) => {
                try {
                  const output = await conn.callTool(spec.name, input, ctx.signal);
                  return {
                    output,
                    activityTitle: `${serverName}.${spec.name}`,
                  };
                } catch (err) {
                  const errObj = err as Error & { httpStatus?: number };
                  const diag = classifyMcpError(
                    serverName,
                    errObj?.message ?? String(err),
                    errObj?.httpStatus,
                  );
                  return {
                    output: `${diag.errorTitle}\n${diag.errorHint}`,
                    isError: true,
                    activityTitle: `${serverName}.${spec.name} (${diag.state})`,
                  };
                }
              },
            });
          }
        } catch (err) {
          const errObj = err as Error & { httpStatus?: number; missingVars?: string[] };
          const diag = classifyMcpError(
            serverName,
            errObj?.message ?? String(err),
            errObj?.httpStatus,
            errObj?.missingVars,
          );
          nextStatuses.push({
            name: serverName,
            transport,
            state: diag.state,
            toolCount: 0,
            errorTitle: diag.errorTitle,
            errorHint: diag.errorHint,
          });
        }
      }),
    );

    nextStatuses.sort((a, b) => a.name.localeCompare(b.name));
    this.statuses = nextStatuses;
    this.tools = nextTools;
    return nextStatuses;
  }

  async dispose(): Promise<void> {
    const prev = Array.from(this.connections.values());
    this.connections.clear();
    this.tools = [];
    await Promise.all(prev.map((c) => c.close().catch(() => {})));
  }
}
