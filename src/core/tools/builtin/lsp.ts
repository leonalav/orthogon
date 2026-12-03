import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { LspDiagnostic, LspOperation } from '../../lsp.js';
import { resolveToolPath, toDisplayRelPath } from '../paths.js';
import type { ToolDefinition } from '../types.js';

function formatLocations(raw: unknown, workspaceCwd: string): string {
  const arr = Array.isArray(raw) ? raw : raw ? [raw] : [];
  if (arr.length === 0) return 'No locations found.';
  const lines: string[] = [];
  for (const item of arr.slice(0, 30)) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as {
      uri?: string;
      targetUri?: string;
      range?: { start?: { line?: number; character?: number } };
      targetSelectionRange?: { start?: { line?: number; character?: number } };
    };
    const uri = obj.uri ?? obj.targetUri;
    const start = obj.range?.start ?? obj.targetSelectionRange?.start;
    if (!uri) continue;
    let fileLabel = uri;
    try {
      fileLabel = toDisplayRelPath(fileURLToPath(uri), workspaceCwd);
    } catch {
      // keep raw URI
    }
    lines.push(`${fileLabel}:${(start?.line ?? 0) + 1}:${(start?.character ?? 0) + 1}`);
  }
  return lines.join('\n') || 'No locations found.';
}

function formatHover(raw: unknown): string {
  if (!raw || typeof raw !== 'object') return 'No hover information available.';
  const contents = (raw as { contents?: unknown }).contents;
  if (typeof contents === 'string') return contents;
  if (contents && typeof contents === 'object' && 'value' in contents) {
    return String((contents as { value: unknown }).value);
  }
  if (Array.isArray(contents)) {
    return contents
      .map((c) => (typeof c === 'string' ? c : (c as { value?: string })?.value ?? JSON.stringify(c)))
      .join('\n\n');
  }
  return JSON.stringify(contents, null, 2);
}

function formatSymbols(raw: unknown): string {
  if (!Array.isArray(raw) || raw.length === 0) return 'No symbols found.';
  const lines: string[] = [];
  const visit = (items: unknown[], depth: number) => {
    for (const it of items) {
      if (!it || typeof it !== 'object' || lines.length >= 80) continue;
      const sym = it as {
        name?: string;
        detail?: string;
        range?: { start?: { line?: number } };
        location?: { range?: { start?: { line?: number } } };
        children?: unknown[];
      };
      const line = (sym.range?.start?.line ?? sym.location?.range?.start?.line ?? 0) + 1;
      lines.push(`${'  '.repeat(depth)}- ${sym.name ?? '(anon)'}${sym.detail ? ` (${sym.detail})` : ''} [line ${line}]`);
      if (Array.isArray(sym.children)) {
        visit(sym.children, depth + 1);
      }
    }
  };
  visit(raw, 0);
  return lines.join('\n') || 'No symbols found.';
}

function formatDiagnostics(diags: LspDiagnostic[], relPath: string): string {
  if (diags.length === 0) return `No LSP diagnostics for ${relPath}.`;
  return diags
    .slice(0, 30)
    .map(
      (d) =>
        `${relPath}:${d.line}:${d.character} [${d.severity}] ${d.message}${d.source ? ` (${d.source})` : ''}`,
    )
    .join('\n');
}

export const lspTool: ToolDefinition = {
  name: 'lsp',
  description:
    'Query Language Server Protocol (LSP) code intelligence: go-to definition, find references, hover docs, document symbols, or live diagnostics.',
  activityKind: 'lsp',
  inputSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['operation', 'path'],
    properties: {
      operation: {
        type: 'string',
        enum: ['definition', 'references', 'hover', 'symbols', 'diagnostics'],
        description: 'LSP query operation.',
      },
      path: { type: 'string', description: 'Relative or absolute path to source file.' },
      line: { type: 'integer', minimum: 1, description: '1-based line number (for definition/references/hover).' },
      character: {
        type: 'integer',
        minimum: 1,
        description: '1-based column number (for definition/references/hover).',
      },
    },
  },
  isReadOnly: () => true,
  isConcurrencySafe: () => true,
  formatApprovalPreview: (input, ctx) => {
    const absPath = resolveToolPath(String(input.path ?? ''), ctx.workspaceCwd);
    return {
      target: `lsp ${String(input.operation ?? '')} ${toDisplayRelPath(absPath, ctx.workspaceCwd)}`,
    };
  },
  toClassifierInput: () => '',
  validateInput: (input, ctx) => {
    const op = String(input.operation ?? '');
    if (!['definition', 'references', 'hover', 'symbols', 'diagnostics'].includes(op)) {
      return 'Parameter "operation" must be definition, references, hover, symbols, or diagnostics.';
    }
    const rawPath = String(input.path ?? '').trim();
    if (!rawPath) return 'Parameter "path" must be non-empty.';
    const abs = resolveToolPath(rawPath, ctx.workspaceCwd);
    if (!fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      return `Source file not found: ${toDisplayRelPath(abs, ctx.workspaceCwd)}`;
    }
    return null;
  },
  execute: async (input, ctx) => {
    if (!ctx.lspManager) {
      return {
        output: 'LSP manager is not available in this context.',
        isError: true,
        activityTitle: 'lsp (unavailable)',
      };
    }
    const op = String(input.operation ?? 'diagnostics') as LspOperation;
    const absPath = resolveToolPath(String(input.path ?? ''), ctx.workspaceCwd);
    const relPath = toDisplayRelPath(absPath, ctx.workspaceCwd);
    const line = typeof input.line === 'number' ? Math.trunc(input.line) : 1;
    const character = typeof input.character === 'number' ? Math.trunc(input.character) : 1;

    const res = await ctx.lspManager.query(op, absPath, line, character);
    if (!res.ok) {
      return {
        output: res.error,
        isError: true,
        activityTitle: `lsp ${op} ${relPath} (unavailable)`,
      };
    }

    let formatted: string;
    if (op === 'diagnostics') {
      formatted = formatDiagnostics(res.result as LspDiagnostic[], relPath);
    } else if (op === 'hover') {
      formatted = formatHover(res.result);
    } else if (op === 'symbols') {
      formatted = formatSymbols(res.result);
    } else {
      formatted = formatLocations(res.result, ctx.workspaceCwd);
    }

    return {
      output: formatted,
      activityTitle: `lsp ${op} ${relPath}`,
      activityDetail: `server: ${res.serverId}`,
    };
  },
};
