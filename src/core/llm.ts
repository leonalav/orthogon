import type { ConfiguredProvider } from './config.js';
import type { EffortLevel } from './effort.js';
import type { MediaAttachment } from './media.js';
import { normalizeOpenAIBaseUrl } from './models.js';
import { deriveFallbackTitle } from './sessions.js';
import type { FileReadEvidence } from './tools/fileState.js';
import { estimateTextTokens, type TurnTokenUsage } from './usage.js';

export interface LlmToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  rawArguments: string;
  /** Preserved verbatim for Gemini thinking models that require thoughtSignature on functionCall parts. */
  thoughtSignature?: string;
}

export interface LlmToolDefinition {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

export type LlmStopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'stop' | 'unknown';

export type LlmMessage =
  | { role: 'system'; content: string }
  | { role: 'user'; content: string; attachments?: MediaAttachment[] }
  | {
      role: 'assistant';
      content: string;
      thinking?: string;
      toolCalls?: LlmToolCall[];
    }
  | {
      role: 'tool';
      toolCallId: string;
      toolName: string;
      content: string;
      isError?: boolean;
      attachments?: MediaAttachment[];
      /** Internal only; provider serializers do not send this metadata. */
      readEvidence?: FileReadEvidence;
    };

/** Synchronously admit one provider attempt. `settle(undefined)` retains its reservation unless rate-limited before execution. */
export type ProviderAttemptBudget = (request: { inputTokens: number; maxOutputTokens: number }) => {
  maxOutputTokens: number;
  settle(usage?: TurnTokenUsage, meta?: { rateLimited?: boolean }): void;
};

export class ProviderBudgetExceededError extends Error {
  readonly retryable = false;

  constructor(readonly reason: 'max_total_steps_exceeded' | 'max_token_budget_exceeded', message: string) {
    super(message);
    this.name = 'ProviderBudgetExceededError';
  }
}

export interface StreamChatParams {
  provider: ConfiguredProvider;
  modelId: string;
  messages: LlmMessage[];
  effort: EffortLevel;
  tools?: LlmToolDefinition[];
  maxTokens?: number;
  attemptBudget?: ProviderAttemptBudget;
  pleInference?: boolean;
  /** Hard output cap. Without attemptBudget this describes one already-admitted attempt (no internal resends). */
  maxOutputTokens?: number;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  maxRetryWaitMs?: number;
  signal?: AbortSignal;
  onThinkingDelta?: (delta: string) => void;
  onTextDelta?: (delta: string) => void;
  onToolCallStart?: (info: { id: string; name: string }) => void;
  onRetry?: (info: { attempt: number; maxRetries: number; waitMs: number; error: string }) => void;
}

export interface StreamChatResult {
  text: string;
  thinking: string;
  toolCalls: LlmToolCall[];
  stopReason: LlmStopReason;
  usage: TurnTokenUsage;
}

function estimateMessagesTokens(messages: LlmMessage[]): number {
  let imageTokens = 0;
  const serialized = messages
    .map((m) => {
      if (m.role === 'user' && m.attachments?.length) {
        imageTokens += m.attachments.length * 258;
      }
      if (m.role === 'assistant') {
        const tcText = m.toolCalls?.length
          ? m.toolCalls.map((tc) => `${tc.name}(${tc.rawArguments || JSON.stringify(tc.arguments)})`).join('\n')
          : '';
        return [m.content, tcText].filter(Boolean).join('\n');
      }
      if (m.role === 'tool') {
        return `${m.toolName}: ${m.content}`;
      }
      return m.content;
    })
    .join('\n');
  return estimateTextTokens(serialized) + imageTokens;
}

function parseJsonObjectSafe(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Keep empty object; rawArguments stays preserved for repair/validation
  }
  return {};
}

function mapStopReason(raw: string | undefined | null): LlmStopReason {
  switch (raw) {
    case 'tool_calls':
    case 'tool_use':
      return 'tool_use';
    case 'length':
    case 'max_tokens':
    case 'MAX_TOKENS':
      return 'max_tokens';
    case 'stop':
    case 'end_turn':
    case 'STOP':
      return 'end_turn';
    default:
      return 'unknown';
  }
}

export class ProviderStreamError extends Error {
  readonly retryable: boolean;
  readonly status?: number;
  readonly retryAfterMs?: number;

  constructor(
    message: string,
    opts?: { retryable?: boolean; status?: number; retryAfterMs?: number },
  ) {
    super(message);
    this.name = 'ProviderStreamError';
    this.retryable = Boolean(opts?.retryable);
    this.status = opts?.status;
    this.retryAfterMs = opts?.retryAfterMs;
  }
}

const TRANSIENT_NETWORK_ERROR_RE =
  /terminated|fetch failed|econnreset|etimedout|econnrefused|epipe|socket|premature close|other side closed|und_err_socket|und_err_connect_timeout|und_err_body_timeout|und_err_headers_timeout/i;

/** Detect transient transport / stream drop errors (e.g. Node fetch `TypeError: terminated`). */
export function isTransientNetworkError(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  if (TRANSIENT_NETWORK_ERROR_RE.test(msg)) return true;
  if (typeof err === 'object' && err !== null && 'cause' in err) {
    const cause = (err as { cause?: unknown }).cause;
    if (cause && typeof cause === 'object') {
      const cObj = cause as { code?: unknown; message?: unknown };
      const combined = `${cObj.code ?? ''} ${cObj.message ?? ''}`;
      if (TRANSIENT_NETWORK_ERROR_RE.test(combined)) return true;
    } else if (typeof cause === 'string' && TRANSIENT_NETWORK_ERROR_RE.test(cause)) {
      return true;
    }
  }
  return false;
}

function isTransientErrorSignal(text: string): boolean {
  return /upstream_error|overloaded_error|rate_limit|server_error|internal_error|service_unavailable|temporarily unavailable|try again|timed?\s*out|bad gateway|gateway timeout|\b(429|500|502|503|504|529)\b/i.test(
    text,
  );
}

function extractStreamErrorInfo(rawError: unknown): {
  message: string;
  retryable: boolean;
} {
  if (typeof rawError === 'string') {
    return {
      message: rawError.trim() || 'Provider stream error',
      retryable: isTransientErrorSignal(rawError),
    };
  }
  if (rawError && typeof rawError === 'object') {
    const obj = rawError as { message?: unknown; type?: unknown; code?: unknown };
    const msg =
      typeof obj.message === 'string' && obj.message.trim()
        ? obj.message.trim()
        : typeof obj.type === 'string' && obj.type.trim()
          ? obj.type.trim()
          : 'Provider stream error';
    const combined = [msg, obj.type, obj.code]
      .filter((v) => v !== undefined && v !== null)
      .map((v) => String(v))
      .join(' ');
    return {
      message: msg,
      retryable: isTransientErrorSignal(combined),
    };
  }
  return { message: 'Provider stream error', retryable: false };
}

function parseRetryAfterMs(res: Response): number | undefined {
  const header = res.headers.get('retry-after')?.trim();
  if (!header) return undefined;
  const secs = Number.parseFloat(header);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(15_000, Math.round(secs * 1000));
  }
  return undefined;
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function readErrorBody(res: Response): Promise<string> {
  try {
    const raw = (await res.text()).trim();
    if (!raw) return `HTTP ${res.status} ${res.statusText}`;
    try {
      const parsed = JSON.parse(raw) as {
        error?: { message?: string } | string;
        message?: string;
      };
      if (typeof parsed.error === 'string') return `HTTP ${res.status}: ${parsed.error}`;
      if (parsed.error && typeof parsed.error === 'object' && parsed.error.message) {
        return `HTTP ${res.status}: ${parsed.error.message}`;
      }
      if (parsed.message) return `HTTP ${res.status}: ${parsed.message}`;
    } catch {
      // plain text error
    }
    return `HTTP ${res.status}: ${raw.slice(0, 180)}`;
  } catch {
    return `HTTP ${res.status} ${res.statusText}`;
  }
}

async function iterateSseEvents(
  body: ReadableStream<Uint8Array>,
  onEvent: (eventName: string | null, data: string) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder('utf8');
  let buffer = '';
  let currentEvent: string | null = null;
  let dataLines: string[] = [];

  const flushEvent = () => {
    if (dataLines.length > 0) {
      onEvent(currentEvent, dataLines.join('\n'));
      dataLines = [];
    }
    currentEvent = null;
  };

  while (true) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let nlIdx: number;
    while ((nlIdx = buffer.indexOf('\n')) >= 0) {
      let line = buffer.slice(0, nlIdx);
      buffer = buffer.slice(nlIdx + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);

      if (line === '') {
        flushEvent();
        continue;
      }
      if (line.startsWith(':')) continue;
      if (line.startsWith('event:')) {
        currentEvent = line.slice(6).trim();
      } else if (line.startsWith('data:')) {
        dataLines.push(line.slice(5).trimStart());
      }
    }
  }

  buffer += decoder.decode();
  if (buffer.trim()) {
    let sawDataLine = false;
    for (const rawLine of buffer.split(/\r?\n/)) {
      if (rawLine.startsWith('data:')) {
        sawDataLine = true;
        dataLines.push(rawLine.slice(5).trimStart());
      }
    }
    if (!sawDataLine) {
      const trimmed = buffer.trim();
      if (trimmed.startsWith('{') && trimmed.includes('"error"')) {
        onEvent('error', trimmed);
        return;
      }
    }
  }
  flushEvent();
}

function mapEffortToOpenAI(effort: EffortLevel, modelId = ''): string | undefined {
  switch (effort) {
    case 'low':
      return 'low';
    case 'medium':
      return 'medium';
    case 'high':
      return 'high';
    case 'xhigh':
    case 'max':
    case 'ultra':
      return /^gpt-[6-9]/i.test(modelId) ? 'xhigh' : 'high';
    default:
      return undefined;
  }
}

function mapEffortToAnthropicBudget(effort: EffortLevel): number | null {
  switch (effort) {
    case 'low':
      return 1024;
    case 'medium':
      return 4096;
    case 'high':
      return 8192;
    case 'xhigh':
      return 12288;
    case 'max':
    case 'ultra':
      return 16384;
    default:
      return null;
  }
}

const DEFAULT_BUDGETED_OUTPUT_TOKENS = 8192;

function hasHardOutputCap(params: StreamChatParams): boolean {
  return params.attemptBudget !== undefined || params.maxOutputTokens !== undefined;
}

function isPreauthorizedAttempt(params: StreamChatParams): boolean {
  return params.maxOutputTokens !== undefined && params.attemptBudget === undefined;
}

function outputCap(value: number): number {
  const cap = Math.floor(value);
  if (!Number.isSafeInteger(cap) || cap < 1) {
    throw new ProviderBudgetExceededError('max_token_budget_exceeded', 'No valid output token allowance remains for the provider attempt.');
  }
  return cap;
}

function isTokenCount(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function getAnthropicThinkingBudget(effort: EffortLevel, modelId: string): number | null {
  return /claude-(3-7|sonnet-4|opus-4|4)/i.test(modelId) ? mapEffortToAnthropicBudget(effort) : null;
}

function requestedOutputCap(params: StreamChatParams): number {
  const { maxOutputTokens, maxTokens, provider, modelId, effort } = params;
  const legacyCap = maxTokens !== undefined && maxTokens > 0 ? outputCap(maxTokens) : undefined;
  if (maxOutputTokens !== undefined) {
    return Math.min(outputCap(maxOutputTokens), legacyCap ?? Infinity);
  }
  if (legacyCap !== undefined) return legacyCap;
  const thinking = provider.kind === 'anthropic' ? getAnthropicThinkingBudget(effort, modelId) : null;
  return Math.max(DEFAULT_BUDGETED_OUTPUT_TOKENS, thinking ? thinking + 4096 : 0);
}

function estimatePromptTokens(prompt: unknown): number {
  let imageCount = 0;
  const serialized = JSON.stringify(prompt, function (this: unknown, key: string, value: unknown) {
    if (typeof value === 'string') {
      if (/^data:image\/[^;]+;base64,/i.test(value)) {
        imageCount++;
        return '[image]';
      }
      if ((key === 'base64' || key === 'data') && value.length > 256 && this && typeof this === 'object') {
        const parent = this as Record<string, unknown>;
        const media = typeof parent.mediaType === 'string' ? parent.mediaType
          : typeof parent.media_type === 'string' ? parent.media_type
            : typeof parent.mimeType === 'string' ? parent.mimeType : '';
        if (parent.kind === 'image' || parent.type === 'base64' || /^image\//i.test(media)) {
          imageCount++;
          return '[image]';
        }
      }
    }
    return value;
  }) ?? '';
  return estimateTextTokens(serialized) + imageCount * 2048;
}

async function withOutputReservation<T extends StreamChatResult | undefined>(
  params: StreamChatParams,
  prompt: unknown,
  run: (maxOutputTokens?: number) => Promise<T>,
): Promise<T> {
  if (!hasHardOutputCap(params)) return run();
  params.signal?.throwIfAborted();
  const requested = requestedOutputCap(params);
  // Estimate the serialized prompt and tools, including media and protocol framing.
  // This is a heuristic, not a provider tokenizer. Estimated usage never refunds the reservation.
  const inputTokens = params.attemptBudget ? estimatePromptTokens(prompt) : 0;
  const reservation = params.attemptBudget?.({ inputTokens, maxOutputTokens: requested });
  let reportedUsage: TurnTokenUsage | undefined;
  let rateLimited = false;
  try {
    const cap = reservation ? Math.min(requested, outputCap(reservation.maxOutputTokens)) : requested;
    const result = await run(cap);
    if (reservation && result) {
      const usage = result.usage;
      if (!params.signal?.aborted && !usage.isEstimated &&
          [usage.inputTokens, usage.cacheReadTokens, usage.cacheWriteTokens, usage.outputTokens, usage.reasoningTokens].every(isTokenCount)) {
        reportedUsage = usage;
      } else if (usage.isEstimated && usage.inputTokens < inputTokens) {
        // Keep even the display estimate from dropping schemas/other admitted prompt data.
        return { ...result, usage: { ...usage, inputTokens } };
      }
    }
    return result;
  } catch (error) {
    if (error instanceof ProviderStreamError && error.status !== undefined && (error.status === 429 || error.status >= 500)) {
      rateLimited = true;
    }
    throw error;
  } finally {
    reservation?.settle(reportedUsage, rateLimited ? { rateLimited: true } : undefined);
  }
}

/** An injected runner is responsible for at most one send and for honoring its explicit cap. */
export function runInjectedProviderAttempt(
  runner: (params: StreamChatParams) => Promise<StreamChatResult>,
  params: StreamChatParams,
): Promise<StreamChatResult> {
  const { attemptBudget, ...request } = params;
  if (!attemptBudget) return runner(params);
  return withOutputReservation(params, { messages: request.messages, tools: request.tools },
    (maxOutputTokens) => runner({ ...request, maxOutputTokens }));
}

function fetchProviderAttempt<T extends StreamChatResult | undefined>(
  params: StreamChatParams,
  payload: Record<string, unknown>,
  url: string,
  headers: Record<string, string>,
  applyCap: (cap: number) => void,
  readResponse: (response: Response) => Promise<T>,
): Promise<T> {
  const { messages, system, contents, systemInstruction, tools } = payload;
  return withOutputReservation(params, { messages, system, contents, systemInstruction, tools }, async (cap) => {
    if (cap !== undefined) applyCap(cap);
    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
      signal: params.signal,
      // A 307/308 must not silently resend a POST outside admission control.
      ...(cap !== undefined ? { redirect: 'manual' } : {}),
    });
    return readResponse(res);
  });
}

interface OpenAIUsageShape {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number; cache_write_tokens?: number };
  prompt_cache_hit_tokens?: number;
  cache_creation_input_tokens?: number;
  completion_tokens_details?: { reasoning_tokens?: number };
  cost?: number;
}

function estimateTurnUsage(
  messages: LlmMessage[], text: string, thinking: string, toolCalls: LlmToolCall[],
): TurnTokenUsage {
  const toolText = toolCalls.map((tc) => `${tc.name}${tc.rawArguments || JSON.stringify(tc.arguments)}`).join('\n');
  return {
    inputTokens: estimateMessagesTokens(messages),
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: estimateTextTokens([text, toolText].filter(Boolean).join('\n')),
    reasoningTokens: estimateTextTokens(thinking),
    isEstimated: true,
  };
}

function parseOpenAIUsage(
  raw: OpenAIUsageShape | undefined,
  messages: LlmMessage[],
  text: string,
  thinking: string,
  toolCalls: LlmToolCall[],
  completed?: boolean,
): TurnTokenUsage {
  // An omitted completed flag preserves legacy usage reporting outside capped runs.
  if (!raw || (completed === undefined
    ? typeof raw.prompt_tokens !== 'number' && typeof raw.completion_tokens !== 'number'
    : !completed || !isTokenCount(raw.prompt_tokens) || !isTokenCount(raw.completion_tokens))) {
    return estimateTurnUsage(messages, text, thinking, toolCalls);
  }

  const promptTotal = raw.prompt_tokens ?? 0;
  const cacheRead =
    raw.prompt_tokens_details?.cached_tokens ?? raw.prompt_cache_hit_tokens ?? 0;
  const cacheWrite = (completed ? raw.prompt_tokens_details?.cache_write_tokens : undefined) ?? raw.cache_creation_input_tokens ?? 0;
  // The Chat Completions prompt total is inclusive of cache reads and writes.
  if (completed && (!isTokenCount(cacheRead) || !isTokenCount(cacheWrite) || cacheRead + cacheWrite > promptTotal)) {
    return estimateTurnUsage(messages, text, thinking, toolCalls);
  }
  const inputTokens = Math.max(0, promptTotal - cacheRead - (completed ? cacheWrite : 0));

  const completionTotal = raw.completion_tokens ?? 0;
  const reportedReasoning = raw.completion_tokens_details?.reasoning_tokens ?? estimateTextTokens(thinking);
  const reasoning = completed ? Math.min(completionTotal, reportedReasoning) : reportedReasoning;
  const outputTokens = Math.max(0, completionTotal - reasoning);

  return {
    inputTokens,
    cacheReadTokens: cacheRead,
    cacheWriteTokens: cacheWrite,
    outputTokens,
    reasoningTokens: reasoning,
    isEstimated: false,
    ...(typeof raw.cost === 'number' && Number.isFinite(raw.cost)
      ? { apiReportedCostUsd: raw.cost }
      : {}),
  };
}

/** Serialize internal messages into OpenAI Chat Completions wire format. */
export function serializeOpenAIMessages(messages: LlmMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  let trailingAttachments: MediaAttachment[] = [];

  const flushTrailing = () => {
    if (trailingAttachments.length === 0) return;
    const parts: Array<Record<string, unknown>> = [
      { type: 'text', text: '[Tool media attachment(s)]' },
    ];
    for (const att of trailingAttachments) {
      if (att.kind === 'image') {
        parts.push({
          type: 'image_url',
          image_url: { url: `data:${att.mediaType};base64,${att.base64}` },
        });
      }
    }
    if (parts.length > 1) {
      out.push({ role: 'user', content: parts });
    }
    trailingAttachments = [];
  };

  for (const m of messages) {
    if (m.role === 'tool') {
      out.push({
        role: 'tool',
        tool_call_id: m.toolCallId,
        content: m.content,
      });
      if (m.attachments?.length) {
        trailingAttachments.push(...m.attachments);
      }
      continue;
    }

    flushTrailing();

    if (m.role === 'assistant') {
      if (m.toolCalls && m.toolCalls.length > 0) {
        out.push({
          role: 'assistant',
          content: m.content ? m.content : null,
          tool_calls: m.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: tc.rawArguments || JSON.stringify(tc.arguments),
            },
          })),
        });
      } else {
        out.push({ role: 'assistant', content: m.content });
      }
      continue;
    }

    if (m.role === 'user' && m.attachments && m.attachments.length > 0) {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) {
        parts.push({ type: 'text', text: m.content });
      }
      for (const att of m.attachments) {
        if (att.kind === 'image') {
          parts.push({
            type: 'image_url',
            image_url: { url: `data:${att.mediaType};base64,${att.base64}` },
          });
        }
      }
      out.push({ role: 'user', content: parts });
      continue;
    }
    out.push({ role: m.role, content: m.content });
  }

  flushTrailing();
  return out;
}

function toAnthropicBlocks(content: unknown): Array<Record<string, unknown>> {
  if (Array.isArray(content)) {
    return content as Array<Record<string, unknown>>;
  }
  if (typeof content === 'string') {
    return content ? [{ type: 'text', text: content }] : [];
  }
  return [];
}

function pushAnthropicMessage(
  out: Array<Record<string, unknown>>,
  role: string,
  content: unknown,
): void {
  const prev = out[out.length - 1];
  if (prev && prev.role === role) {
    const prevBlocks = toAnthropicBlocks(prev.content);
    const nextBlocks = toAnthropicBlocks(content);
    const merged = [...prevBlocks, ...nextBlocks];
    if (role === 'user') {
      const toolResults = merged.filter((b) => b.type === 'tool_result');
      const otherBlocks = merged.filter((b) => b.type !== 'tool_result');
      prev.content = [...toolResults, ...otherBlocks];
    } else {
      prev.content = merged;
    }
    return;
  }
  out.push({ role, content });
}

/** Serialize internal non-system messages into Anthropic Messages wire format, merging consecutive tool results and same-role turns. */
export function serializeAnthropicMessages(messages: LlmMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  let pendingToolResults: Array<Record<string, unknown>> = [];

  const flushToolResults = () => {
    if (pendingToolResults.length > 0) {
      pushAnthropicMessage(out, 'user', pendingToolResults);
      pendingToolResults = [];
    }
  };

  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      const toolContent: unknown =
        m.attachments && m.attachments.length > 0
          ? [
              { type: 'text', text: m.content },
              ...m.attachments.map((att) =>
                att.kind === 'document'
                  ? {
                      type: 'document',
                      source: {
                        type: 'base64',
                        media_type: att.mediaType,
                        data: att.base64,
                      },
                    }
                  : {
                      type: 'image',
                      source: {
                        type: 'base64',
                        media_type: att.mediaType,
                        data: att.base64,
                      },
                    },
              ),
            ]
          : m.content;
      pendingToolResults.push({
        type: 'tool_result',
        tool_use_id: m.toolCallId,
        content: toolContent,
        ...(m.isError ? { is_error: true } : {}),
      });
      continue;
    }

    flushToolResults();

    if (m.role === 'assistant' && m.toolCalls && m.toolCalls.length > 0) {
      const blocks: Array<Record<string, unknown>> = [];
      if (m.content) {
        blocks.push({ type: 'text', text: m.content });
      }
      for (const tc of m.toolCalls) {
        blocks.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.name,
          input: tc.arguments,
        });
      }
      pushAnthropicMessage(out, 'assistant', blocks);
    } else if (m.role === 'user' && m.attachments && m.attachments.length > 0) {
      const blocks: Array<Record<string, unknown>> = [];
      for (const att of m.attachments) {
        blocks.push({
          type: 'image',
          source: {
            type: 'base64',
            media_type: att.mediaType,
            data: att.base64,
          },
        });
      }
      if (m.content) {
        blocks.push({ type: 'text', text: m.content });
      }
      pushAnthropicMessage(out, 'user', blocks);
    } else {
      pushAnthropicMessage(out, m.role, m.content);
    }
  }

  flushToolResults();
  return out;
}

/**
 * Attach Anthropic `cache_control: { type: 'ephemeral' }` breakpoints to up to 2 recent user
 * turns (complementing system + tools breakpoints within Anthropic's 4-breakpoint cap).
 */
export function applyAnthropicCacheBreakpoints(
  convo: Array<Record<string, unknown>>,
): Array<Record<string, unknown>> {
  const userIndices: number[] = [];
  for (let i = 0; i < convo.length; i++) {
    if (convo[i]?.role === 'user') {
      userIndices.push(i);
    }
  }
  const targets = new Set<number>(userIndices.slice(-2));
  if (targets.size === 0) return convo;

  return convo.map((msg, idx) => {
    if (!targets.has(idx)) return msg;
    const content = msg.content;
    if (typeof content === 'string') {
      return {
        ...msg,
        content: [
          {
            type: 'text',
            text: content,
            cache_control: { type: 'ephemeral' },
          },
        ],
      };
    }
    if (Array.isArray(content) && content.length > 0) {
      const lastIdx = content.length - 1;
      const nextBlocks = content.map((block, bIdx) =>
        bIdx === lastIdx && block && typeof block === 'object'
          ? { ...(block as Record<string, unknown>), cache_control: { type: 'ephemeral' } }
          : block,
      );
      return {
        ...msg,
        content: nextBlocks,
      };
    }
    return msg;
  });
}

/** Detect provider errors caused by exceeding the model's context window or request payload limit. */
export function isContextOverflowError(err: unknown): boolean {
  const msg = err instanceof Error ? err.message : String(err ?? '');
  return /context_length_exceeded|context window|too many tokens|prompt is too long|maximum context length|exceeds the maximum number of tokens|request too large|\b413\b/i.test(
    msg,
  );
}

/** Recursively strip JSON Schema keywords rejected by Gemini functionDeclarations. */
export function sanitizeGeminiSchema(schema: Record<string, unknown>): Record<string, unknown> {
  const visit = (node: unknown): unknown => {
    if (Array.isArray(node)) {
      return node.map(visit);
    }
    if (!node || typeof node !== 'object') {
      return node;
    }
    const obj = node as Record<string, unknown>;
    const next: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(obj)) {
      if (key === '$schema' || key === 'additionalProperties' || key === 'default') {
        continue;
      }
      if (key === 'const') {
        next.enum = [val];
        continue;
      }
      next[key] = visit(val);
    }
    return next;
  };
  return visit(schema) as Record<string, unknown>;
}

function pushGeminiTurn(
  out: Array<Record<string, unknown>>,
  role: 'user' | 'model',
  parts: Array<Record<string, unknown>>,
): void {
  const prev = out[out.length - 1];
  if (prev && prev.role === role && Array.isArray(prev.parts)) {
    (prev.parts as Array<Record<string, unknown>>).push(...parts);
    return;
  }
  out.push({ role, parts });
}

/** Serialize internal non-system messages into Google Gemini contents format, merging consecutive tool responses and same-role turns. */
export function serializeGeminiContents(messages: LlmMessage[]): Array<Record<string, unknown>> {
  const out: Array<Record<string, unknown>> = [];
  let pendingResponses: Array<Record<string, unknown>> = [];

  const flushResponses = () => {
    if (pendingResponses.length > 0) {
      pushGeminiTurn(out, 'user', pendingResponses);
      pendingResponses = [];
    }
  };

  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'tool') {
      pendingResponses.push({
        functionResponse: {
          name: m.toolName,
          response: m.isError ? { error: m.content } : { output: m.content },
        },
      });
      if (m.attachments && m.attachments.length > 0) {
        for (const att of m.attachments) {
          pendingResponses.push({
            inlineData: {
              mimeType: att.mediaType,
              data: att.base64,
            },
          });
        }
      }
      continue;
    }

    flushResponses();

    if (m.role === 'assistant') {
      const parts: Array<Record<string, unknown>> = [];
      if (m.content) {
        parts.push({ text: m.content });
      }
      if (m.toolCalls && m.toolCalls.length > 0) {
        for (const tc of m.toolCalls) {
          parts.push({
            functionCall: { name: tc.name, args: tc.arguments },
            ...(tc.thoughtSignature ? { thoughtSignature: tc.thoughtSignature } : {}),
          });
        }
      }
      if (parts.length === 0) {
        parts.push({ text: '' });
      }
      pushGeminiTurn(out, 'model', parts);
    } else if (m.role === 'user' && m.attachments && m.attachments.length > 0) {
      const parts: Array<Record<string, unknown>> = [];
      for (const att of m.attachments) {
        parts.push({
          inlineData: {
            mimeType: att.mediaType,
            data: att.base64,
          },
        });
      }
      if (m.content) {
        parts.push({ text: m.content });
      }
      pushGeminiTurn(out, 'user', parts);
    } else {
      pushGeminiTurn(out, 'user', [{ text: m.content }]);
    }
  }

  flushResponses();
  return out;
}

async function streamOpenAICompatible(params: StreamChatParams): Promise<StreamChatResult> {
  const { provider, modelId, messages, effort, tools, maxTokens } = params;
  const root = normalizeOpenAIBaseUrl(provider.baseUrl);
  if (!root) throw new Error(`Provider "${provider.name}" has no endpoint URL configured.`);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json',
  };
  if (provider.apiKey.trim()) {
    headers.Authorization = `Bearer ${provider.apiKey.trim()}`;
  }

  const basePayload: Record<string, unknown> = {
    model: modelId,
    messages: serializeOpenAIMessages(messages),
    stream: true,
  };
  if (params.pleInference && /^claude-/i.test(modelId)) {
    const serialized = basePayload.messages as Array<Record<string, unknown>>;
    for (const index of new Set([0, serialized.length - 1])) {
      const message = serialized[index];
      if (message && typeof message.content === 'string' && message.content) {
        serialized[index] = { ...message, content: [{ type: 'text', text: message.content, cache_control: { type: 'ephemeral' } }] };
      }
    }
  }
  if (typeof maxTokens === 'number' && maxTokens > 0) {
    basePayload.max_tokens = maxTokens;
  }
  if (tools && tools.length > 0) {
    basePayload.tools = tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      },
    }));
  }
  const reasoningEffort = mapEffortToOpenAI(effort, modelId);
  if (reasoningEffort && /^(?:o[134]|gpt-[5-9])/i.test(modelId)) {
    basePayload.reasoning_effort = reasoningEffort;
  }
  if (params.pleInference && /^gemini-4-argon$/i.test(modelId)) {
    basePayload.reasoning_effort = effort === 'low' ? 'low' : effort === 'medium' ? 'medium' : 'high';
  }

  const send = <T extends StreamChatResult | undefined>(
    payload: Record<string, unknown>, readResponse: (res: Response) => Promise<T>,
  ) => fetchProviderAttempt(params, payload, `${root}/chat/completions`, headers, (cap) => {
    if (provider.kind === 'openai' && /^(?:o[134](?:-|$)|gpt-[5-9](?:[.-]|$))/i.test(modelId)) {
      // The native reasoning-model cap includes both visible and reasoning tokens.
      delete payload.max_tokens;
      payload.max_completion_tokens = cap;
    } else {
      payload.max_tokens = cap;
    }
  }, readResponse);
  // Some strict proxies reject stream_options. The fallback is a separate admitted fetch.
  const readResponse = (res: Response) => readOpenAIResponse(res, params);
  const initial = await send({ ...basePayload, stream_options: { include_usage: true } }, async (res) => {
    if (!isPreauthorizedAttempt(params) && (res.status === 400 || res.status === 422)) {
      void res.body?.cancel().catch(() => undefined);
      return undefined;
    }
    return readResponse(res);
  });
  return initial ?? send(basePayload, readResponse);
}

async function readOpenAIResponse(res: Response, params: StreamChatParams): Promise<StreamChatResult> {
  const { messages, onThinkingDelta, onTextDelta, onToolCallStart } = params;
  const capped = hasHardOutputCap(params);
  if (!res.ok) {
    const msg = await readErrorBody(res);
    throw new ProviderStreamError(msg, {
      retryable: res.status === 429 || res.status >= 500,
      status: res.status,
      retryAfterMs: parseRetryAfterMs(res),
    });
  }

  let text = '';
  let thinking = '';
  let lastUsage: OpenAIUsageShape | undefined;
  let stopReason: LlmStopReason = 'unknown';

  const contentType = (res.headers.get('content-type') ?? '').toLowerCase();
  if (contentType.includes('application/json') || !res.body) {
    const json = (await res.json()) as {
      error?: unknown;
      choices?: Array<{
        finish_reason?: string | null;
        message?: {
          content?: string | null;
          reasoning_content?: string | null;
          reasoning?: string | null;
          tool_calls?: Array<{
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
      usage?: OpenAIUsageShape;
    };
    if (json.error) {
      const info = extractStreamErrorInfo(json.error);
      throw new ProviderStreamError(info.message, { retryable: info.retryable });
    }
    const choice = json.choices?.[0];
    const msg = choice?.message;
    const t = msg?.reasoning_content ?? msg?.reasoning ?? '';
    const c = msg?.content ?? '';
    if (t) {
      thinking = t;
      onThinkingDelta?.(t);
    }
    if (c) {
      text = c;
      onTextDelta?.(c);
    }
    const toolCalls: LlmToolCall[] = (msg?.tool_calls ?? [])
      .filter((tc) => Boolean(tc.function?.name))
      .map((tc, idx) => {
        const id = tc.id || `call_${Date.now()}_${idx}`;
        const name = tc.function!.name!;
        const rawArguments = tc.function?.arguments ?? '';
        onToolCallStart?.({ id, name });
        return {
          id,
          name,
          rawArguments,
          arguments: parseJsonObjectSafe(rawArguments),
        };
      });
    stopReason = mapStopReason(choice?.finish_reason);
    if (stopReason === 'unknown' && toolCalls.length > 0) {
      stopReason = 'tool_use';
    }
    return {
      text,
      thinking,
      toolCalls,
      stopReason,
      usage: parseOpenAIUsage(json.usage, messages, text, thinking, toolCalls,
        capped ? choice?.finish_reason?.toLowerCase() !== 'error' : undefined),
    };
  }

  const partialCalls = new Map<
    number,
    { id: string; name: string; rawArguments: string; notified: boolean }
  >();
  let streamError: { message: string; retryable: boolean } | null = null;
  let completed = false;
  let terminalUsage = false;

  await iterateSseEvents(res.body, (eventName, data) => {
    if (data === '[DONE]') completed = true;
    if (!data || data === '[DONE]') return;
    let parsed: {
      error?: unknown;
      choices?: Array<{
        finish_reason?: string | null;
        delta?: {
          content?: string | null;
          reasoning_content?: string | null;
          reasoning?: string | null;
          tool_calls?: Array<{
            index?: number;
            id?: string;
            function?: { name?: string; arguments?: string };
          }>;
        };
      }>;
      usage?: OpenAIUsageShape;
    };
    try {
      parsed = JSON.parse(data);
    } catch {
      if (eventName === 'error') {
        streamError = extractStreamErrorInfo(data);
      }
      return;
    }

    if (parsed.error || eventName === 'error') {
      const info = extractStreamErrorInfo(parsed.error ?? parsed);
      if (!streamError || (/^[\x20-\x7E]+$/.test(info.message) && !/^[\x20-\x7E]+$/.test(streamError.message))) {
        streamError = info;
      } else if (info.retryable) {
        streamError.retryable = true;
      }
    }

    const choice = parsed.choices?.[0];
    const delta = choice?.delta;
    if (capped && delta && Object.entries(delta).some(([key, value]) =>
      key !== 'role' && value != null && value !== '' && (!Array.isArray(value) || value.length > 0))) {
      // Fresh output supersedes both earlier counts and an earlier completion marker.
      // Process this event's finish reason and usage after the reset.
      completed = false;
      terminalUsage = false;
    }
    if (choice?.finish_reason) {
      completed = true;
      if (choice.finish_reason.toLowerCase() === 'error' && !streamError) {
        streamError = {
          message: 'Upstream stream terminated with finish_reason=error',
          retryable: true,
        };
      }
      stopReason = mapStopReason(choice.finish_reason);
    }
    if (parsed.usage) {
      lastUsage = parsed.usage;
      // A usage-only trailer can precede [DONE], but regular deltas can carry provisional counts.
      terminalUsage = completed || !choice;
    }

    if (!delta) return;

    const rDelta = delta.reasoning_content ?? delta.reasoning;
    if (typeof rDelta === 'string' && rDelta.length > 0) {
      thinking += rDelta;
      onThinkingDelta?.(rDelta);
    }
    if (typeof delta.content === 'string' && delta.content.length > 0) {
      text += delta.content;
      onTextDelta?.(delta.content);
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const tcDelta of delta.tool_calls) {
        const idx = typeof tcDelta.index === 'number' ? tcDelta.index : 0;
        const existing = partialCalls.get(idx) ?? {
          id: tcDelta.id || `call_${Date.now()}_${idx}`,
          name: '',
          rawArguments: '',
          notified: false,
        };
        if (tcDelta.id) existing.id = tcDelta.id;
        if (tcDelta.function?.name) existing.name += tcDelta.function.name;
        if (typeof tcDelta.function?.arguments === 'string') {
          existing.rawArguments += tcDelta.function.arguments;
        }
        if (existing.name && !existing.notified) {
          existing.notified = true;
          onToolCallStart?.({ id: existing.id, name: existing.name });
        }
        partialCalls.set(idx, existing);
      }
    }
  });

  const toolCalls: LlmToolCall[] = Array.from(partialCalls.entries())
    .sort((a, b) => a[0] - b[0])
    .filter(([, entry]) => entry.name.length > 0)
    .map(([, entry]) => ({
      id: entry.id,
      name: entry.name,
      rawArguments: entry.rawArguments,
      arguments: parseJsonObjectSafe(entry.rawArguments),
    }));

  if (streamError) {
    const errInfo = streamError as { message: string; retryable: boolean };
    throw new ProviderStreamError(errInfo.message, {
      retryable: errInfo.retryable,
    });
  }

  if (stopReason === 'unknown') {
    stopReason = toolCalls.length > 0 ? 'tool_use' : 'end_turn';
  }

  return {
    text,
    thinking,
    toolCalls,
    stopReason,
    usage: parseOpenAIUsage(lastUsage, messages, text, thinking, toolCalls, capped ? completed && terminalUsage : undefined),
  };
}

async function streamAnthropic(params: StreamChatParams): Promise<StreamChatResult> {
  const { provider, modelId, messages, effort, tools, maxTokens } = params;
  const root = provider.baseUrl.trim().replace(/\/+$/, '');
  const systemText = messages
    .filter((m): m is Extract<LlmMessage, { role: 'system' }> => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');
  const convo = applyAnthropicCacheBreakpoints(serializeAnthropicMessages(messages));

  const defaultMax = maxTokens && maxTokens > 0 ? maxTokens : DEFAULT_BUDGETED_OUTPUT_TOKENS;
  const payload: Record<string, unknown> = {
    model: modelId,
    max_tokens: defaultMax,
    stream: true,
    messages: convo,
  };
  if (systemText) {
    payload.system = [
      {
        type: 'text',
        text: systemText,
        cache_control: { type: 'ephemeral' },
      },
    ];
  }
  if (tools && tools.length > 0) {
    payload.tools = tools.map((t, idx) => ({
      name: t.name,
      description: t.description,
      input_schema: t.inputSchema,
      ...(idx === tools.length - 1 ? { cache_control: { type: 'ephemeral' } } : {}),
    }));
  }
  const budget = getAnthropicThinkingBudget(effort, modelId);
  if (budget) {
    payload.max_tokens = Math.max(defaultMax, budget + 4096);
    payload.thinking = { type: 'enabled', budget_tokens: budget };
  }

  return fetchProviderAttempt(params, payload, `${root}/messages`, {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'x-api-key': provider.apiKey.trim(),
    'anthropic-version': '2023-06-01',
  }, (cap) => {
    payload.max_tokens = cap;
    // Enabled thinking requires at least 1024 tokens and must leave room for output.
    if (budget && cap > 1024) payload.thinking = { type: 'enabled', budget_tokens: Math.min(budget, cap - 1) };
    else delete payload.thinking;
  }, (res) => readAnthropicResponse(res, params));
}

async function readAnthropicResponse(res: Response, params: StreamChatParams): Promise<StreamChatResult> {
  const { messages, onThinkingDelta, onTextDelta, onToolCallStart } = params;
  const capped = hasHardOutputCap(params);
  if (!res.ok) {
    const msg = await readErrorBody(res);
    throw new ProviderStreamError(msg, {
      retryable: res.status === 429 || res.status === 529 || res.status >= 500,
      status: res.status,
      retryAfterMs: parseRetryAfterMs(res),
    });
  }

  let text = '';
  let thinking = '';
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let cacheWriteTokens = 0;
  let outputTokens = 0;
  let sawUsage = false;
  let sawInputUsage = false;
  let sawOutputUsage = false;
  let completed = false;
  let stopReason: LlmStopReason = 'unknown';
  let streamError: { message: string; retryable: boolean } | null = null;

  const partialToolBlocks = new Map<
    number,
    { id: string; name: string; rawArguments: string; initialInput?: Record<string, unknown> }
  >();

  if (res.body) {
    await iterateSseEvents(res.body, (eventName, data) => {
      if (!data || data === '[DONE]') return;
      let parsed: {
        type?: string;
        error?: unknown;
        index?: number;
        content_block?: {
          type?: string;
          id?: string;
          name?: string;
          input?: Record<string, unknown>;
        };
        delta?: {
          type?: string;
          text?: string;
          thinking?: string;
          partial_json?: string;
          stop_reason?: string | null;
        };
        message?: {
          usage?: {
            input_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
            output_tokens?: number;
          };
        };
        usage?: {
          input_tokens?: number;
          cache_read_input_tokens?: number;
          cache_creation_input_tokens?: number;
          output_tokens?: number;
        };
      };
      try {
        parsed = JSON.parse(data);
      } catch {
        if (eventName === 'error') {
          streamError = extractStreamErrorInfo(data);
        }
        return;
      }

      if (parsed.type === 'error' || parsed.error || eventName === 'error') {
        streamError = extractStreamErrorInfo(parsed.error ?? parsed);
      }

      if (capped && (parsed.type === 'content_block_start' || parsed.type === 'content_block_delta')) {
        completed = false;
        sawOutputUsage = false;
      }
      for (const usage of [parsed.message?.usage, parsed.usage]) {
        if (!usage) continue;
        sawUsage = true;
        if (typeof usage.input_tokens === 'number') {
          inputTokens = usage.input_tokens;
          sawInputUsage = true;
        }
        if (typeof usage.cache_read_input_tokens === 'number') cacheReadTokens = usage.cache_read_input_tokens;
        if (typeof usage.cache_creation_input_tokens === 'number') cacheWriteTokens = usage.cache_creation_input_tokens;
        if (typeof usage.output_tokens === 'number') outputTokens = usage.output_tokens;
      }
      if (parsed.type === 'message_stop') completed = true;

      if (
        parsed.type === 'content_block_start' &&
        parsed.content_block?.type === 'tool_use' &&
        typeof parsed.index === 'number'
      ) {
        const id = parsed.content_block.id || `toolu_${Date.now()}_${parsed.index}`;
        const name = parsed.content_block.name || '';
        partialToolBlocks.set(parsed.index, {
          id,
          name,
          rawArguments: '',
          ...(parsed.content_block.input && Object.keys(parsed.content_block.input).length > 0
            ? { initialInput: parsed.content_block.input }
            : {}),
        });
        if (name) {
          onToolCallStart?.({ id, name });
        }
      }

      if (parsed.type === 'content_block_delta' && parsed.delta) {
        if (parsed.delta.type === 'thinking_delta' && parsed.delta.thinking) {
          thinking += parsed.delta.thinking;
          onThinkingDelta?.(parsed.delta.thinking);
        } else if (parsed.delta.type === 'text_delta' && parsed.delta.text) {
          text += parsed.delta.text;
          onTextDelta?.(parsed.delta.text);
        } else if (
          parsed.delta.type === 'input_json_delta' &&
          typeof parsed.delta.partial_json === 'string' &&
          typeof parsed.index === 'number'
        ) {
          const entry = partialToolBlocks.get(parsed.index);
          if (entry) {
            entry.rawArguments += parsed.delta.partial_json;
          }
        }
      }

      if (parsed.type === 'message_delta' && parsed.delta?.stop_reason) {
        stopReason = mapStopReason(parsed.delta.stop_reason);
        completed = true;
      }
      if (completed && isTokenCount(parsed.usage?.output_tokens)) sawOutputUsage = true;
    });
  }

  const toolCalls: LlmToolCall[] = Array.from(partialToolBlocks.entries())
    .sort((a, b) => a[0] - b[0])
    .filter(([, entry]) => entry.name.length > 0)
    .map(([, entry]) => {
      const rawArguments =
        entry.rawArguments || (entry.initialInput ? JSON.stringify(entry.initialInput) : '');
      const parsedArgs = entry.rawArguments
        ? parseJsonObjectSafe(entry.rawArguments)
        : (entry.initialInput ?? {});
      return {
        id: entry.id,
        name: entry.name,
        rawArguments,
        arguments: parsedArgs,
      };
    });

  if (streamError) {
    const errInfo = streamError as { message: string; retryable: boolean };
    throw new ProviderStreamError(errInfo.message, {
      retryable: errInfo.retryable,
    });
  }

  if (stopReason === 'unknown') {
    stopReason = toolCalls.length > 0 ? 'tool_use' : 'end_turn';
  }

  // A start event alone only carries the initial output count. Do not refund
  // against it if a stream stops without final usage.
  const reasoningEstimate = estimateTextTokens(thinking);
  const reasoningTokens = capped ? Math.min(outputTokens, reasoningEstimate) : reasoningEstimate;
  const usage: TurnTokenUsage = (capped ? completed && sawInputUsage && sawOutputUsage : sawUsage)
    ? {
        inputTokens,
        cacheReadTokens,
        cacheWriteTokens,
        // Anthropic's output count already includes thinking.
        outputTokens: capped ? outputTokens - reasoningTokens : outputTokens,
        reasoningTokens,
        isEstimated: false,
      }
    : estimateTurnUsage(messages, text, thinking, toolCalls);

  return { text, thinking, toolCalls, stopReason, usage };
}

async function streamGoogleGemini(params: StreamChatParams): Promise<StreamChatResult> {
  const { provider, modelId, messages, effort, tools, maxTokens } = params;
  const root = provider.baseUrl.trim().replace(/\/+$/, '');
  const systemText = messages
    .filter((m): m is Extract<LlmMessage, { role: 'system' }> => m.role === 'system')
    .map((m) => m.content)
    .join('\n\n');
  const contents = serializeGeminiContents(messages);

  const payload: Record<string, unknown> = { contents };
  if (systemText) {
    payload.systemInstruction = { parts: [{ text: systemText }] };
  }
  if (tools && tools.length > 0) {
    payload.tools = [
      {
        functionDeclarations: tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: sanitizeGeminiSchema(t.inputSchema),
        })),
      },
    ];
  }

  const generationConfig: Record<string, unknown> = {};
  if (typeof maxTokens === 'number' && maxTokens > 0) {
    generationConfig.maxOutputTokens = maxTokens;
  }
  const budget = /2\.5|gemini-3|gemini-4/i.test(modelId)
    ? effort === 'low' ? 1024 : effort === 'medium' ? 4096 : effort === 'high' ? 8192 : 0
    : 0;
  if (budget) generationConfig.thinkingConfig = { thinkingBudget: budget, includeThoughts: true };
  if (Object.keys(generationConfig).length > 0) {
    payload.generationConfig = generationConfig;
  }

  const url = `${root}/models/${encodeURIComponent(modelId)}:streamGenerateContent?alt=sse&key=${encodeURIComponent(provider.apiKey.trim())}`;
  return fetchProviderAttempt(params, payload, url, {
    'Content-Type': 'application/json', Accept: 'text/event-stream',
  }, (cap) => {
    payload.generationConfig = generationConfig;
    generationConfig.maxOutputTokens = cap;
    if (budget) generationConfig.thinkingConfig = { thinkingBudget: Math.min(budget, cap - 1), includeThoughts: true };
  }, (res) => readGeminiResponse(res, params));
}

async function readGeminiResponse(res: Response, params: StreamChatParams): Promise<StreamChatResult> {
  const { messages, onThinkingDelta, onTextDelta, onToolCallStart } = params;
  const capped = hasHardOutputCap(params);
  if (!res.ok) {
    const msg = await readErrorBody(res);
    throw new ProviderStreamError(msg, {
      retryable: res.status === 429 || res.status >= 500,
      status: res.status,
      retryAfterMs: parseRetryAfterMs(res),
    });
  }

  let text = '';
  let thinking = '';
  let promptTotal = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let sawUsage = false;
  let sawInputUsage = false;
  let sawOutputUsage = false;
  let unreportedThoughts = false;
  let completed = false;
  let stopReason: LlmStopReason = 'unknown';
  let streamError: { message: string; retryable: boolean } | null = null;
  const toolCalls: LlmToolCall[] = [];
  const baseCallTs = Date.now();

  if (res.body) {
    await iterateSseEvents(res.body, (eventName, data) => {
      if (!data || data === '[DONE]') return;
      let parsed: {
        error?: unknown;
        candidates?: Array<{
          finishReason?: string;
          content?: {
            parts?: Array<{
              text?: string;
              thought?: boolean;
              thoughtSignature?: string;
              functionCall?: { name?: string; args?: Record<string, unknown> };
            }>;
          };
        }>;
        usageMetadata?: {
          promptTokenCount?: number;
          cachedContentTokenCount?: number;
          candidatesTokenCount?: number;
          thoughtsTokenCount?: number;
        };
      };
      try {
        parsed = JSON.parse(data);
      } catch {
        if (eventName === 'error') {
          streamError = extractStreamErrorInfo(data);
        }
        return;
      }

      if (parsed.error || eventName === 'error') {
        streamError = extractStreamErrorInfo(parsed.error ?? parsed);
      }

      const candidate = parsed.candidates?.[0];
      const parts = candidate?.content?.parts ?? [];
      if (capped && parts.length > 0) {
        completed = false;
        sawOutputUsage = false;
        if (parts.some((part) => part.thought && part.text)) unreportedThoughts = true;
      }
      if (candidate?.finishReason) completed = true;
      if (parsed.usageMetadata) {
        sawUsage = true;
        if (typeof parsed.usageMetadata.promptTokenCount === 'number') {
          promptTotal = parsed.usageMetadata.promptTokenCount;
          sawInputUsage = true;
        }
        if (typeof parsed.usageMetadata.cachedContentTokenCount === 'number') {
          cacheReadTokens = parsed.usageMetadata.cachedContentTokenCount;
        }
        if (typeof parsed.usageMetadata.candidatesTokenCount === 'number') {
          outputTokens = parsed.usageMetadata.candidatesTokenCount;
          sawOutputUsage = completed;
        }
        if (typeof parsed.usageMetadata.thoughtsTokenCount === 'number') {
          reasoningTokens = parsed.usageMetadata.thoughtsTokenCount;
          unreportedThoughts = false;
        }
      }

      if (candidate?.finishReason) {
        if (candidate.finishReason.toUpperCase() === 'ERROR' && !streamError) {
          streamError = {
            message: 'Upstream Gemini stream terminated with finishReason=ERROR',
            retryable: true,
          };
        }
        stopReason = mapStopReason(candidate.finishReason);
      }

      for (const part of parts) {
        if (part.functionCall?.name) {
          const id = `gemini_call_${baseCallTs}_${toolCalls.length}`;
          const args =
            part.functionCall.args &&
            typeof part.functionCall.args === 'object' &&
            !Array.isArray(part.functionCall.args)
              ? part.functionCall.args
              : {};
          const tc: LlmToolCall = {
            id,
            name: part.functionCall.name,
            arguments: args,
            rawArguments: JSON.stringify(args),
            ...(part.thoughtSignature ? { thoughtSignature: part.thoughtSignature } : {}),
          };
          toolCalls.push(tc);
          onToolCallStart?.({ id: tc.id, name: tc.name });
          continue;
        }
        if (typeof part.text !== 'string' || !part.text) continue;
        if (part.thought) {
          thinking += part.text;
          onThinkingDelta?.(part.text);
        } else {
          text += part.text;
          onTextDelta?.(part.text);
        }
      }
    });
  }

  if (streamError) {
    const errInfo = streamError as { message: string; retryable: boolean };
    throw new ProviderStreamError(errInfo.message, {
      retryable: errInfo.retryable,
    });
  }

  if (toolCalls.length > 0) {
    stopReason = 'tool_use';
  } else if (stopReason === 'unknown') {
    stopReason = 'end_turn';
  }

  const usage: TurnTokenUsage = (capped
    ? completed && sawInputUsage && sawOutputUsage && !unreportedThoughts && cacheReadTokens <= promptTotal
    : sawUsage)
    ? {
        inputTokens: Math.max(0, promptTotal - cacheReadTokens),
        cacheReadTokens,
        cacheWriteTokens: 0,
        outputTokens,
        reasoningTokens,
        isEstimated: false,
      }
    : estimateTurnUsage(messages, text, thinking, toolCalls);

  return { text, thinking, toolCalls, stopReason, usage };
}

/** Stream a chat completion across OpenAI-compatible, Anthropic, or Google AI providers. */
export async function streamChatCompletion(
  params: StreamChatParams,
): Promise<StreamChatResult> {
  const maxRetries = isPreauthorizedAttempt(params) ? 0 : Math.max(0, params.maxRetries ?? 2);
  const baseDelayMs = Math.max(0, params.retryBaseDelayMs ?? 800);

  for (let attempt = 0; ; attempt++) {
    let emittedAnyDelta = false;
    const attemptParams: StreamChatParams = {
      ...params,
      onThinkingDelta: params.onThinkingDelta
        ? (d) => {
            emittedAnyDelta = true;
            params.onThinkingDelta!(d);
          }
        : () => {
            emittedAnyDelta = true;
          },
      onTextDelta: params.onTextDelta
        ? (d) => {
            emittedAnyDelta = true;
            params.onTextDelta!(d);
          }
        : () => {
            emittedAnyDelta = true;
          },
      onToolCallStart: params.onToolCallStart
        ? (info) => {
            emittedAnyDelta = true;
            params.onToolCallStart!(info);
          }
        : () => {
            emittedAnyDelta = true;
          },
    };

    try {
      if (params.provider.kind === 'anthropic') {
        return await streamAnthropic(attemptParams);
      }
      if (params.provider.kind === 'google') {
        return await streamGoogleGemini(attemptParams);
      }
      return await streamOpenAICompatible(attemptParams);
    } catch (err) {
      if (err instanceof ProviderBudgetExceededError) throw err;
      const normalizedErr =
        !params.signal?.aborted &&
        !(err instanceof ProviderStreamError) &&
        isTransientNetworkError(err)
          ? new ProviderStreamError(err instanceof Error ? err.message : String(err), {
              retryable: true,
            })
          : err;

      const canRetry =
        attempt < maxRetries &&
        !emittedAnyDelta &&
        !params.signal?.aborted &&
        normalizedErr instanceof ProviderStreamError &&
        normalizedErr.retryable;

      if (!canRetry) {
        throw normalizedErr;
      }

      const waitMs = Math.min(
        params.maxRetryWaitMs ?? 5000,
        normalizedErr.retryAfterMs ?? baseDelayMs * Math.pow(2, Math.min(attempt, 30)),
      );
      params.onRetry?.({
        attempt: attempt + 1,
        maxRetries,
        waitMs,
        error: normalizedErr.message,
      });
      await sleepAbortable(waitMs, params.signal);
    }
  }
}

function sanitizeAiTitle(rawTitle: string, fallbackPrompt: string): string {
  const firstLine = rawTitle
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!firstLine) return deriveFallbackTitle(fallbackPrompt);

  const cleaned = firstLine
    .replace(/^title\s*:\s*/i, '')
    .replace(/^["'`*#\s]+|["'`*#.:;!\s]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  if (!cleaned) return deriveFallbackTitle(fallbackPrompt);
  if (cleaned.length <= 44) return cleaned;
  return cleaned.slice(0, 43).trimEnd() + '…';
}

/**
 * Ask the active AI model to generate a concise 2–5 word title for the chat session.
 * Falls back gracefully to a cleaned prompt excerpt if the call fails.
 */
export async function generateSessionTitle(params: {
  provider: ConfiguredProvider;
  modelId: string;
  userPrompt: string;
  assistantReply: string;
  signal?: AbortSignal;
}): Promise<string> {
  const { provider, modelId, userPrompt, assistantReply, signal } = params;
  const promptText = `Generate a concise 2 to 5 word title summarizing this coding chat session. Return ONLY the plain title with no quotes or punctuation.\n\nUser: ${userPrompt.slice(0, 350)}\nAssistant: ${assistantReply.slice(0, 350)}`;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    const mergedSignal = signal
      ? AbortSignal.any([signal, controller.signal])
      : controller.signal;

    try {
      const result = await streamChatCompletion({
        provider,
        modelId,
        effort: 'low',
        signal: mergedSignal,
        messages: [
          {
            role: 'system',
            content: 'You are a concise title generator. Output only 2-5 plain words.',
          },
          { role: 'user', content: promptText },
        ],
      });
      return sanitizeAiTitle(result.text, userPrompt);
    } finally {
      clearTimeout(timer);
    }
  } catch {
    return deriveFallbackTitle(userPrompt);
  }
}
