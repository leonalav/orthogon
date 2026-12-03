import type { LlmToolCall } from '../llm.js';
import type { ToolRegistry } from './registry.js';
import type { ToolDefinition } from './types.js';

export const TOOL_NAME_ALIASES: Record<string, string> = {
  bash: 'shell',
  sh: 'shell',
  powershell: 'shell',
  run_command: 'shell',
  read_file: 'read',
  view_file: 'read',
  write_file: 'write',
  create_file: 'write',
  edit_file: 'edit',
  str_replace: 'edit',
  search_files: 'grep',
  find_files: 'glob',
  web_search: 'websearch',
  web_fetch: 'webfetch',
};

export type RepairToolCallResult =
  | {
      ok: true;
      tool: ToolDefinition;
      repairedName: string;
      input: Record<string, unknown>;
    }
  | {
      ok: false;
      error: string;
    };

function tryLenientParse(raw: string): Record<string, unknown> | null {
  let cleaned = raw.trim();
  if (!cleaned) return {};
  cleaned = cleaned
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    const parsed = JSON.parse(cleaned) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Give up on invalid JSON
  }
  return null;
}

function coerceValue(
  val: unknown,
  propSchema: Record<string, unknown> | undefined,
): unknown {
  if (!propSchema) return val;
  const expected = propSchema.type;

  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (expected === 'integer' || expected === 'number') {
      if (/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
        const n = Number(trimmed);
        if (Number.isFinite(n)) {
          return expected === 'integer' ? Math.trunc(n) : n;
        }
      }
    } else if (expected === 'boolean') {
      if (trimmed.toLowerCase() === 'true') return true;
      if (trimmed.toLowerCase() === 'false') return false;
    } else if (expected === 'array' || expected === 'object') {
      if (
        (trimmed.startsWith('[') && trimmed.endsWith(']')) ||
        (trimmed.startsWith('{') && trimmed.endsWith('}'))
      ) {
        try {
          return JSON.parse(trimmed);
        } catch {
          return val;
        }
      }
    }
  }

  return val;
}

function matchesExpectedType(val: unknown, expected: unknown): boolean {
  if (expected === 'string') return typeof val === 'string';
  if (expected === 'number') return typeof val === 'number' && Number.isFinite(val);
  if (expected === 'integer') return typeof val === 'number' && Number.isInteger(val);
  if (expected === 'boolean') return typeof val === 'boolean';
  if (expected === 'array') return Array.isArray(val);
  if (expected === 'object') return Boolean(val && typeof val === 'object' && !Array.isArray(val));
  return true;
}

/** Resolve tool name aliases, recover minor JSON issues, coerce obvious types, and validate schema. */
export function repairAndValidateToolCall(
  call: LlmToolCall,
  registry: ToolRegistry,
): RepairToolCallResult {
  const direct = registry.get(call.name);
  const aliasedName = TOOL_NAME_ALIASES[call.name.toLowerCase()];
  const tool = direct ?? (aliasedName ? registry.get(aliasedName) : undefined);

  if (!tool) {
    return {
      ok: false,
      error: `Unknown tool "${call.name}". Available tools: ${registry
        .listAll()
        .map((t) => t.name)
        .join(', ')}.`,
    };
  }

  let input: Record<string, unknown> = { ...call.arguments };
  if (
    Object.keys(input).length === 0 &&
    call.rawArguments &&
    call.rawArguments.trim().length > 0 &&
    call.rawArguments.trim() !== '{}'
  ) {
    const recovered = tryLenientParse(call.rawArguments);
    if (!recovered) {
      return {
        ok: false,
        error: `Malformed JSON arguments for tool "${tool.name}". Provide a valid JSON object matching the schema.`,
      };
    }
    input = recovered;
  }

  const schema = tool.inputSchema;
  const props = (schema.properties ?? {}) as Record<string, Record<string, unknown>>;
  const required = Array.isArray(schema.required) ? (schema.required as string[]) : [];

  const repaired: Record<string, unknown> = {};
  for (const [key, rawVal] of Object.entries(input)) {
    if (schema.additionalProperties === false && !(key in props)) {
      continue;
    }
    if (rawVal === undefined) continue;
    repaired[key] = coerceValue(rawVal, props[key]);
  }

  for (const reqKey of required) {
    const val = repaired[reqKey];
    if (val === undefined || val === null) {
      return {
        ok: false,
        error: `Missing required parameter "${reqKey}" for tool "${tool.name}".`,
      };
    }
  }

  for (const [key, val] of Object.entries(repaired)) {
    const propSchema = props[key];
    if (!propSchema) continue;
    if (propSchema.type && !matchesExpectedType(val, propSchema.type)) {
      return {
        ok: false,
        error: `Invalid type for parameter "${key}" in tool "${tool.name}": expected ${String(propSchema.type)}.`,
      };
    }
    if (
      Array.isArray(propSchema.enum) &&
      !propSchema.enum.includes(val)
    ) {
      return {
        ok: false,
        error: `Invalid value for parameter "${key}" in tool "${tool.name}": expected one of ${propSchema.enum.join(', ')}.`,
      };
    }
    if (
      typeof val === 'number' &&
      typeof propSchema.minimum === 'number' &&
      val < propSchema.minimum
    ) {
      return {
        ok: false,
        error: `Parameter "${key}" in tool "${tool.name}" must be >= ${propSchema.minimum}.`,
      };
    }
  }

  return {
    ok: true,
    tool,
    repairedName: tool.name,
    input: repaired,
  };
}
