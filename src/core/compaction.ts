import type { ConfiguredProvider } from './config.js';
import type { EffortLevel } from './effort.js';
import {
  type LlmMessage,
  streamChatCompletion,
  type StreamChatParams,
  type StreamChatResult,
} from './llm.js';
import { estimateTextTokens } from './usage.js';

export const MICROCOMPACT_KEEP_RECENT = 6;
export const AUTO_COMPACT_RATIO = 0.8;
export const COMPACT_RESERVE_TOKENS = 16_000;
export const MAX_COMPACT_FAILURES = 3;

export type CompactionLlmRunner = (params: StreamChatParams) => Promise<StreamChatResult>;

export function estimateLlmMessageListTokens(messages: readonly LlmMessage[]): number {
  let total = 0;
  for (const m of messages) {
    if (m.role === 'tool') {
      total += estimateTextTokens(`${m.toolName}: ${m.content}`);
    } else if (m.role === 'assistant') {
      const tcText = m.toolCalls?.length
        ? m.toolCalls.map((tc) => `${tc.name}(${tc.rawArguments || JSON.stringify(tc.arguments)})`).join('\n')
        : '';
      total += estimateTextTokens([m.content, tcText].filter(Boolean).join('\n'));
    } else {
      total += estimateTextTokens(m.content);
      if (m.role === 'user' && m.attachments?.length) {
        total += m.attachments.length * 258;
      }
    }
  }
  return total;
}

/**
 * Purely clear older bulky tool outputs while preserving 1-to-1 toolCall <-> tool pairings.
 */
export function microCompactMessages(
  messages: readonly LlmMessage[],
  opts?: { keepRecentToolResults?: number; minCharsToClear?: number },
): { messages: LlmMessage[]; clearedCount: number; savedChars: number } {
  const keepRecent = Math.max(0, opts?.keepRecentToolResults ?? MICROCOMPACT_KEEP_RECENT);
  const minChars = Math.max(80, opts?.minCharsToClear ?? 600);

  const toolIndices: number[] = [];
  for (let i = 0; i < messages.length; i++) {
    if (messages[i].role === 'tool') {
      toolIndices.push(i);
    }
  }

  const cutoffCount = Math.max(0, toolIndices.length - keepRecent);
  const clearSet = new Set<number>(toolIndices.slice(0, cutoffCount));

  let clearedCount = 0;
  let savedChars = 0;

  const nextMessages = messages.map((msg, idx) => {
    if (msg.role !== 'tool' || !clearSet.has(idx)) {
      return msg;
    }
    if (msg.content.length <= minChars || msg.content.startsWith('[Earlier ')) {
      return msg;
    }
    const stub = `[Earlier ${msg.toolName} output cleared (${msg.content.length} chars)]`;
    clearedCount++;
    savedChars += Math.max(0, msg.content.length - stub.length);
    return {
      ...msg,
      content: stub,
    };
  });

  return { messages: nextMessages, clearedCount, savedChars };
}

/** Determine whether active context tokens have reached the auto-compaction threshold. */
export function shouldAutoCompact(activeTokens: number, contextWindow: number): boolean {
  if (!Number.isFinite(contextWindow) || contextWindow <= 0) return false;
  if (!Number.isFinite(activeTokens) || activeTokens <= 0) return false;
  const threshold = Math.min(
    Math.floor(contextWindow * AUTO_COMPACT_RATIO),
    Math.max(Math.floor(contextWindow * 0.5), contextWindow - COMPACT_RESERVE_TOKENS),
  );
  return activeTokens >= threshold;
}

/** Cheap role-loop pruning at 75%, preserving the static prefix and complete tool batches. */
export function compactRoleMessages(messages: readonly LlmMessage[], contextWindow: number): LlmMessage[] {
  if (estimateLlmMessageListTokens(messages) < contextWindow * 0.75) return [...messages];
  const pruned = microCompactMessages(messages, { keepRecentToolResults: 2 }).messages;
  if (estimateLlmMessageListTokens(pruned) < contextWindow * 0.75) return pruned;
  let tailStart = Math.max(2, pruned.length - 6);
  while (tailStart < pruned.length && pruned[tailStart].role === 'tool') tailStart++;
  if (tailStart <= 2) return pruned;
  const summary = buildFallbackCompactionSummary(pruned.slice(2, tailStart));
  return [...pruned.slice(0, 2), { role: 'user', content: `## Compacted role progress\n${summary}` }, ...pruned.slice(tailStart)];
}

function serializeTranscriptForCompaction(messages: readonly LlmMessage[]): string {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === 'system') continue;
    if (m.role === 'user') {
      parts.push(`USER: ${m.content.slice(0, 3000)}`);
    } else if (m.role === 'assistant') {
      const tcPart = m.toolCalls?.length
        ? `\n[tool_calls: ${m.toolCalls.map((tc) => tc.name).join(', ')}]`
        : '';
      const textPart = m.content ? m.content.slice(0, 3000) : '';
      if (textPart || tcPart) {
        parts.push(`ASSISTANT: ${textPart}${tcPart}`);
      }
    } else if (m.role === 'tool') {
      parts.push(`TOOL(${m.toolName}${m.isError ? ', error' : ''}): ${m.content.slice(0, 600)}`);
    }
  }
  const joined = parts.join('\n\n');
  if (joined.length <= 48_000) return joined;
  return joined.slice(0, 12_000) + '\n\n... [middle omitted] ...\n\n' + joined.slice(-34_000);
}

/** Build a deterministic extractive summary if the LLM summarization call fails. */
export function buildFallbackCompactionSummary(
  messages: readonly LlmMessage[],
  focus?: string,
): string {
  const userLines: string[] = [];
  const assistantLines: string[] = [];
  const toolFiles = new Set<string>();

  for (const m of messages) {
    if (m.role === 'user' && m.content.trim()) {
      userLines.push(`- ${m.content.replace(/\s+/g, ' ').trim().slice(0, 220)}`);
    } else if (m.role === 'assistant') {
      if (m.content.trim()) {
        assistantLines.push(`- ${m.content.replace(/\s+/g, ' ').trim().slice(0, 220)}`);
      }
      if (m.toolCalls?.length) {
        for (const tc of m.toolCalls) {
          const p = tc.arguments?.path;
          if (typeof p === 'string' && p.trim()) {
            toolFiles.add(p.trim());
          }
        }
      }
    }
  }

  const sections: string[] = [];
  if (focus?.trim()) {
    sections.push(`Focus: ${focus.trim()}`);
  }
  if (userLines.length > 0) {
    sections.push(`Recent user requests:\n${userLines.slice(-6).join('\n')}`);
  }
  if (toolFiles.size > 0) {
    sections.push(`Referenced files:\n${Array.from(toolFiles).slice(0, 20).map((f) => `- ${f}`).join('\n')}`);
  }
  if (assistantLines.length > 0) {
    sections.push(`Recent progress:\n${assistantLines.slice(-4).join('\n')}`);
  }
  return sections.join('\n\n') || 'Prior session context compacted.';
}

/** Summarize a conversation transcript into a compact engineering state handoff. */
export async function compactConversation(params: {
  provider: ConfiguredProvider;
  modelId: string;
  effort: EffortLevel;
  messages: readonly LlmMessage[];
  focus?: string;
  llmRunner?: CompactionLlmRunner;
  signal?: AbortSignal;
}): Promise<{
  summary: string;
  originalTokens: number;
  compactedTokens: number;
  fallback: boolean;
}> {
  const { provider, modelId, effort, messages, focus, signal } = params;
  const llmRunner = params.llmRunner ?? streamChatCompletion;
  const nonSystem = messages.filter((m) => m.role !== 'system');
  const originalTokens = estimateLlmMessageListTokens(nonSystem);

  if (nonSystem.length === 0) {
    return {
      summary: 'No prior conversation messages to compact.',
      originalTokens: 0,
      compactedTokens: 0,
      fallback: true,
    };
  }

  const transcript = serializeTranscriptForCompaction(nonSystem);
  const focusClause = focus?.trim()
    ? `\nPay special attention to preserving details about: ${focus.trim()}\n`
    : '';

  const prompt = `Summarize this coding-agent conversation into a dense, accurate engineering handoff so work can continue seamlessly without losing critical state.${focusClause}
Include these concise sections:
1. User Goal & Constraints
2. Files Read / Modified (exact paths & key symbols)
3. Key Decisions & Implemented Changes
4. Errors, Test Results & Remaining Next Steps

Transcript:
${transcript}`;

  try {
    const res = await llmRunner({
      provider,
      modelId,
      effort: effort === 'ultra' ? 'medium' : 'low',
      tools: [],
      signal,
      messages: [
        {
          role: 'system',
          content:
            'You are a precise technical context compactor. Preserve exact file paths, symbol names, command results, and pending tasks. Never fabricate details.',
        },
        { role: 'user', content: prompt },
      ],
    });
    const summary = res.text.trim();
    if (summary) {
      return {
        summary,
        originalTokens,
        compactedTokens: estimateTextTokens(summary),
        fallback: false,
      };
    }
  } catch (err) {
    if (signal?.aborted) throw err;
  }

  const fallbackSummary = buildFallbackCompactionSummary(nonSystem, focus);
  return {
    summary: fallbackSummary,
    originalTokens,
    compactedTokens: estimateTextTokens(fallbackSummary),
    fallback: true,
  };
}
