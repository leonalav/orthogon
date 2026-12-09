import type { LlmRunner } from '../agent.js';
import type { OrthogonalisConfig } from '../config.js';
import type { EffortLevel } from '../effort.js';
import type { ResolvedModelBinding } from '../orchestrator/configGate.js';
import { runRoleSession } from '../orchestrator/roleRunner.js';
import { FileStateCache } from '../tools/fileState.js';
import { ToolRegistry } from '../tools/registry.js';
import type { ToolDefinition } from '../tools/types.js';
import type { EngineerIndex } from './index.js';
import { countEngineerTokens } from './pagination.js';
import type { VisionBinding } from './visual.js';

export interface EngineerSessionOptions {
  config: OrthogonalisConfig;
  binding: ResolvedModelBinding;
  signal?: AbortSignal;
  llmRunner?: LlmRunner;
  maxSteps?: number;
  attemptBudget?: Parameters<typeof runRoleSession>[0]['attemptBudget'];
  gate?: () => void;
  evidenceTokens?: number;
  pleInference?: boolean;
  maxRetries?: number;
  retryBaseDelayMs?: number;
  maxRetryWaitMs?: number;
  onModelError?: (info: { attempt?: number; maxRetries?: number; waitMs?: number; error: string; retryable?: boolean }) => void;
  vision?: VisionBinding;
  afterTool?: (name: string, input: Record<string, unknown>) => Promise<void>;
  beforeTool?: (name: string, input: Record<string, unknown>) => void;
  onToolError?: (toolName: string, output: string) => void;
  taskTool?: ToolDefinition;
  taskTools?: ToolDefinition[];
}

export function runEngineerSession(index: EngineerIndex, root: string, prompt: string, tools: ToolDefinition[],
  role: 'executor' | 'verifier', effort: EffortLevel, options: EngineerSessionOptions, task = index.handIn.task) {
  const registry = new ToolRegistry();
  const extraTools = [...(options.taskTool ? [options.taskTool] : []), ...(options.taskTools ?? [])];
  for (const tool of [...tools, ...extraTools]) registry.register(options.gate ? { ...tool, execute: async (input, context) => {
    options.gate!();
    options.beforeTool?.(tool.name, input);
    const cap = options.evidenceTokens ?? 3000;
    const budget = typeof input.budget === 'number' ? Math.min(cap, input.budget) : cap;
    const result = await tool.execute(Object.hasOwn(tool.inputSchema.properties ?? {}, 'budget') ? { ...input, budget } : input, context);
    options.gate!();
    if (result.isError) {
      options.onToolError?.(tool.name, result.output);
    } else {
      if (tool.name === 'engineer_inspect' && /"capability"\s*:\s*"(?:rejected|invalid-response)"/.test(result.output)) {
        options.onToolError?.(tool.name, result.output);
      }
      await options.afterTool?.(tool.name, input);
    }
    if (countEngineerTokens(result.output) <= cap) return result;
    return { ...result, output: '{"error":"Tool response exceeds the evidence limit."}', isError: true };
  } } : tool);
  return runRoleSession({
    config: options.config, binding: options.binding, llmRunner: options.llmRunner,
    attemptBudget: options.attemptBudget, maxSteps: options.maxSteps, pleInference: options.pleInference,
    maxRetries: options.maxRetries, retryBaseDelayMs: options.retryBaseDelayMs, maxRetryWaitMs: options.maxRetryWaitMs,
    onModelError: options.onModelError,
    role, effort, registry, workspaceCwd: root, fileState: new FileStateCache(),
    systemPrompt: prompt + '\n\n' + index.promptPrefix, userPrompt: task,
    signal: options.signal ?? new AbortController().signal,
  });
}

export function bindOutputRoot(tools: ToolDefinition[], root: string) {
  return tools.map(tool => {
    const properties = tool.inputSchema.properties as Record<string, unknown> | undefined;
    if (!properties || !Object.hasOwn(properties, 'root')) return tool;
    const { root: _root, ...scoped } = properties;
    const required = (tool.inputSchema.required as string[] | undefined)?.filter(name => name !== 'root');
    return { ...tool, inputSchema: { ...tool.inputSchema, properties: scoped, required },
      execute: (input, context) => tool.execute({ ...input, root }, context) } satisfies ToolDefinition;
  });
}
