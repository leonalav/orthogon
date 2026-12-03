import fs from 'node:fs';
import path from 'node:path';
import { getOrthogonHome } from '../customize.js';

export const DEFAULT_MAX_LINES = 2000;
export const DEFAULT_MAX_CHARS = 30_000;

export interface FinalizeToolOutputParams {
  toolName: string;
  callId: string;
  sessionId: string;
  output: string;
  maxChars?: number;
  maxLines?: number;
  mode?: 'head' | 'head-tail';
  spillRootDir?: string;
}

export interface FinalizeToolOutputResult {
  content: string;
  truncated: boolean;
  spillPath?: string;
}

function sanitizeSegment(raw: string, fallback: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  return cleaned || fallback;
}

function writeSpillFile(
  params: FinalizeToolOutputParams,
  rawOutput: string,
): string | undefined {
  try {
    const root = params.spillRootDir ?? path.join(getOrthogonHome(), 'tool-output');
    const sessionDir = path.join(root, sanitizeSegment(params.sessionId, 'session'));
    fs.mkdirSync(sessionDir, { recursive: true });
    const fileName = `${sanitizeSegment(params.callId, 'call')}.txt`;
    const fullPath = path.join(sessionDir, fileName);
    fs.writeFileSync(fullPath, rawOutput, 'utf8');
    return fullPath;
  } catch {
    return undefined;
  }
}

/**
 * Enforce empty-result guard, line/char caps, head or head+tail truncation,
 * and spill full oversized tool outputs to disk.
 */
export function finalizeToolOutput(
  params: FinalizeToolOutputParams,
): FinalizeToolOutputResult {
  const { toolName, output } = params;
  if (!output || output.trim().length === 0) {
    return {
      content: `(${toolName} completed with no output)`,
      truncated: false,
    };
  }

  const maxChars = params.maxChars ?? DEFAULT_MAX_CHARS;
  const maxLines = params.maxLines ?? DEFAULT_MAX_LINES;
  const mode = params.mode ?? 'head';

  const lines = output.split(/\r?\n/);
  const needsTruncate = output.length > maxChars || lines.length > maxLines;
  if (!needsTruncate) {
    return { content: output, truncated: false };
  }

  const spillPath = writeSpillFile(params, output);
  const spillHint = spillPath ? `; full output saved to ${spillPath}` : '';

  if (mode === 'head-tail') {
    const halfChars = Math.max(500, Math.floor(maxChars / 2));
    let head = output.slice(0, halfChars);
    let tail = output.slice(Math.max(halfChars, output.length - halfChars));

    const headLines = head.split(/\r?\n/);
    const tailLines = tail.split(/\r?\n/);
    const halfLines = Math.max(20, Math.floor(maxLines / 2));
    if (headLines.length > halfLines) {
      head = headLines.slice(0, halfLines).join('\n');
    }
    if (tailLines.length > halfLines) {
      tail = tailLines.slice(-halfLines).join('\n');
    }

    const omittedChars = Math.max(0, output.length - head.length - tail.length);
    const content =
      `${head}\n\n` +
      `... [output truncated: ${omittedChars} chars omitted of ${output.length} total chars / ${lines.length} lines${spillHint}] ...\n\n` +
      `${tail}`;
    return { content, truncated: true, spillPath };
  }

  let head = output.slice(0, maxChars);
  const headLines = head.split(/\r?\n/);
  if (headLines.length > maxLines) {
    head = headLines.slice(0, maxLines).join('\n');
  }

  const content =
    `${head}\n\n` +
    `[output truncated: showing ${head.length} of ${output.length} chars (${lines.length} lines)${spillHint}]`;
  return { content, truncated: true, spillPath };
}
