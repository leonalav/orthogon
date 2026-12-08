import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  type CommandCategory,
  filterSlashCommands,
  type SlashCommandItem,
} from '../../core/commands.js';
import { filterWorkspaceFiles, type WorkspaceFile } from '../../core/files.js';
import {
  formatAttachmentChip,
  MAX_ATTACHMENTS_PER_MESSAGE,
  type MediaAttachment,
  readAttachmentFromPath,
  readAttachmentFromClipboard,
} from '../../core/media.js';
import { useTerminalPaste } from '../terminalInput.js';
import { THEME } from '../theme.js';
import { CommandPalette, type PaletteMode } from './CommandPalette.js';
import type { AgentMode } from './StatusBar.js';
import { applyTextKey, EMPTY_TEXT_STATE, type TextEditState } from './textEdit.js';

export interface ComposerProps {
  mode: AgentMode;
  width: number;
  termRows?: number;
  isActive?: boolean;
  isStreaming?: boolean;
  placeholder?: string;
  workspaceCwd?: string;
  slashCommands?: SlashCommandItem[];
  workspaceFiles?: WorkspaceFile[];
  seedPrompt?: { text: string; nonce: number } | null;
  clearDraftNonce?: number;
  allowQueueWhileStreaming?: boolean;
  onSubmit: (value: string, attachments?: MediaAttachment[]) => void;
  onQueueSteering?: (value: string) => void;
  onCycleMode: () => void;
  onClearSession: () => void;
  onAbortStream?: () => void;
  onToggleActivity?: () => void;
  onToggleAllActivity?: () => void;
  onScrollTranscript?: (deltaLines: number) => void;
  onPaletteOpenChange?: (open: boolean) => void;
  onOpenRevert?: () => void;
  onHasDraftChange?: (hasDraft: boolean) => void;
  onCtrlC?: () => void;
}

export const DOUBLE_ESC_WINDOW_MS = 500;
export const CTRL_C_EXIT_WINDOW_MS = 1800;

export function isWithinDoubleEscWindow(lastEscAt: number, now: number): boolean {
  return lastEscAt > 0 && now - lastEscAt <= DOUBLE_ESC_WINDOW_MS;
}

export function isWithinCtrlCExitWindow(lastCtrlCAt: number, now: number): boolean {
  return lastCtrlCAt > 0 && now - lastCtrlCAt <= CTRL_C_EXIT_WINDOW_MS;
}

interface ActiveTrigger {
  mode: PaletteMode;
  query: string;
  tokenKey: string;
  replaceStart: number;
  replaceEnd: number;
}

export function detectTrigger(edit: TextEditState): ActiveTrigger | null {
  const { value, cursor } = edit;
  const beforeCursor = value.slice(0, cursor);

  const slashMatch = beforeCursor.match(/(?:^|\s)\/([^\s]*)$/);
  const fileMatch = beforeCursor.match(/(?:^|\s)@([^\s]*)$/);

  const slashTrig: ActiveTrigger | null = slashMatch
    ? (() => {
        const query = slashMatch[1] ?? '';
        const start = beforeCursor.length - query.length - 1;
        return {
          mode: 'slash',
          query,
          tokenKey: `slash:${start}:${query}`,
          replaceStart: start,
          replaceEnd: cursor,
        };
      })()
    : null;

  const fileTrig: ActiveTrigger | null = fileMatch
    ? (() => {
        const query = fileMatch[1] ?? '';
        const start = beforeCursor.length - query.length - 1;
        return {
          mode: 'file',
          query,
          tokenKey: `file:${start}:${query}`,
          replaceStart: start,
          replaceEnd: cursor,
        };
      })()
    : null;

  if (slashTrig && fileTrig) {
    return slashTrig.replaceStart >= fileTrig.replaceStart ? slashTrig : fileTrig;
  }
  return slashTrig ?? fileTrig;
}

const NON_INLINE_CATEGORIES = new Set<CommandCategory>(['CONFIG', 'MODE', 'SESSION']);

/** Filter slash commands for palette: mid-query only allows non-CONFIG/MODE/SESSION (SKILL, MCP). */
export function filterCommandsForTrigger(
  commands: SlashCommandItem[],
  query: string,
  replaceStart: number,
): SlashCommandItem[] {
  const pool =
    replaceStart > 0
      ? commands.filter((c) => !NON_INLINE_CATEGORIES.has(c.category))
      : commands;
  return filterSlashCommands(pool, query);
}

/** Split input text into plain and highlighted segments for spawned @artifacts and /skills. */
export function tokenizeInlineHighlights(
  text: string,
  spawnedTokens: ReadonlySet<string>,
): Array<{ text: string; highlight: boolean }> {
  if (!text) return [];
  const parts = text.split(/(\s+)/);
  const segs: Array<{ text: string; highlight: boolean }> = [];
  for (const part of parts) {
    if (!part) continue;
    const isHighlight =
      !/^\s+$/.test(part) &&
      (spawnedTokens.has(part) || (part.startsWith('@') && part.length > 1));
    const prev = segs[segs.length - 1];
    if (prev && prev.highlight === isHighlight) {
      prev.text += part;
    } else {
      segs.push({ text: part, highlight: isHighlight });
    }
  }
  return segs;
}

/** Delete an entire spawned @artifact or /skill token (plus optional trailing space) on Backspace. */
export function deleteSpawnedTokenAtCursor(
  state: TextEditState,
  spawnedTokens: ReadonlySet<string>,
): TextEditState | null {
  if (state.cursor <= 0 || spawnedTokens.size === 0) return null;
  const before = state.value.slice(0, state.cursor);
  const match = before.match(/(?:^|\s)(\S+)(\s?)$/);
  if (!match) return null;
  const token = match[1];
  const trailingSpace = match[2] ?? '';
  if (!spawnedTokens.has(token)) return null;
  const cutAt = state.cursor - token.length - trailingSpace.length;
  return {
    value: state.value.slice(0, cutAt) + state.value.slice(state.cursor),
    cursor: cutAt,
  };
}

export interface WrappedComposerLine {
  start: number;
  end: number;
  text: string;
}

/**
 * Wrap composer input across explicit `\n` breaks and word boundaries so long
 * queries display across multiple lines without horizontal truncation.
 */
export function wrapComposerLines(
  value: string,
  cursor: number,
  maxWidth: number,
): {
  lines: WrappedComposerLine[];
  cursorLineIdx: number;
  localCursor: number;
} {
  const width = Math.max(1, maxWidth);
  const clampedCursor = Math.max(0, Math.min(value.length, cursor));
  const lines: WrappedComposerLine[] = [];
  let cursorLineIdx = 0;
  let localCursor = 0;
  let cursorAssigned = false;

  let logicalStart = 0;
  while (logicalStart <= value.length) {
    const nlIdx = value.indexOf('\n', logicalStart);
    const logicalEnd = nlIdx === -1 ? value.length : nlIdx;

    if (logicalStart === logicalEnd) {
      const idx = lines.length;
      lines.push({ start: logicalStart, end: logicalEnd, text: '' });
      if (!cursorAssigned && clampedCursor === logicalStart) {
        cursorLineIdx = idx;
        localCursor = 0;
        cursorAssigned = true;
      }
    } else {
      let pos = logicalStart;
      while (pos < logicalEnd) {
        let end = Math.min(logicalEnd, pos + width);
        if (end < logicalEnd) {
          const lastSpace = value.lastIndexOf(' ', end - 1);
          if (lastSpace > pos) {
            end = lastSpace + 1;
          }
        }
        const idx = lines.length;
        lines.push({ start: pos, end, text: value.slice(pos, end) });
        const isLastChunk = end === logicalEnd;
        const ownsCursor = isLastChunk
          ? clampedCursor >= pos && clampedCursor <= end
          : clampedCursor >= pos && clampedCursor < end;
        if (!cursorAssigned && ownsCursor) {
          cursorLineIdx = idx;
          localCursor = clampedCursor - pos;
          cursorAssigned = true;
        }
        pos = end;
      }
    }

    if (nlIdx === -1) break;
    logicalStart = nlIdx + 1;
  }

  return { lines, cursorLineIdx, localCursor };
}

/** Move cursor up (-1) or down (+1) across wrapped visual lines, or null at boundary. */
export function moveCursorVertical(
  lines: WrappedComposerLine[],
  cursorLineIdx: number,
  localCursor: number,
  delta: -1 | 1,
): number | null {
  const nextIdx = cursorLineIdx + delta;
  if (nextIdx < 0 || nextIdx >= lines.length) return null;
  const target = lines[nextIdx];
  return target.start + Math.min(localCursor, target.text.length);
}

function sliceHighlightSegments(
  segments: Array<{ text: string; highlight: boolean }>,
  start: number,
  end: number,
): Array<{ text: string; highlight: boolean }> {
  if (end <= start) return [];
  const out: Array<{ text: string; highlight: boolean }> = [];
  let pos = 0;
  for (const seg of segments) {
    const segEnd = pos + seg.text.length;
    if (segEnd > start && pos < end) {
      const sliceStart = Math.max(0, start - pos);
      const sliceEnd = Math.min(seg.text.length, end - pos);
      out.push({ text: seg.text.slice(sliceStart, sliceEnd), highlight: seg.highlight });
    }
    pos = segEnd;
    if (pos >= end) break;
  }
  return out;
}

export interface CompressedPromptPreview {
  lines: WrappedComposerLine[];
  isCompressed: boolean;
  hiddenLines: number;
  totalLines: number;
}

/**
 * Compress a multi-line prompt head-first so the beginning (head) is always
 * preserved and hidden lines are summarized as `[Pasted text +XX lines]`.
 */
export function compressUserPromptLines(
  text: string,
  maxWidth: number,
  maxPreviewLines = 2,
  expanded = false,
): CompressedPromptPreview {
  const wrapped = wrapComposerLines(text, text.length, Math.max(8, maxWidth));
  const totalLines = wrapped.lines.length;
  if (expanded || totalLines <= maxPreviewLines + 2) {
    return {
      lines: wrapped.lines,
      isCompressed: false,
      hiddenLines: 0,
      totalLines,
    };
  }
  const headCount = Math.max(1, maxPreviewLines);
  return {
    lines: wrapped.lines.slice(0, headCount),
    isCompressed: true,
    hiddenLines: totalLines - headCount,
    totalLines,
  };
}

export const Composer: React.FC<ComposerProps> = ({
  mode,
  width,
  termRows = 24,
  isActive = true,
  isStreaming = false,
  placeholder = 'Ask Orthogonalis to build, refactor, or inspect...',
  workspaceCwd,
  slashCommands = [],
  workspaceFiles = [],
  seedPrompt = null,
  clearDraftNonce = 0,
  allowQueueWhileStreaming = false,
  onSubmit,
  onQueueSteering,
  onCycleMode,
  onClearSession,
  onAbortStream,
  onToggleActivity,
  onToggleAllActivity,
  onScrollTranscript,
  onPaletteOpenChange,
  onOpenRevert,
  onHasDraftChange,
  onCtrlC,
}) => {
  const [edit, setEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const editRef = useRef<TextEditState>(edit);
  editRef.current = edit;
  const [spawnedTokens, setSpawnedTokens] = useState<Set<string>>(() => new Set());
  const [attachments, setAttachments] = useState<MediaAttachment[]>([]);
  const [attachNotice, setAttachNotice] = useState<{ text: string; isError?: boolean } | null>(null);
  const [isReadingClip, setIsReadingClip] = useState(false);
  const [history, setHistory] = useState<string[]>([]);
  const [historyIdx, setHistoryIdx] = useState<number>(-1);
  const [paletteIdx, setPaletteIdx] = useState(0);
  const [dismissedToken, setDismissedToken] = useState<string | null>(null);
  const [pasteExpanded, setPasteExpanded] = useState(false);
  const lastSeedNonceRef = useRef<number>(-1);
  const lastClearDraftNonceRef = useRef<number>(clearDraftNonce);
  const lastIdleEscAtRef = useRef<number>(0);

  const clearEntireDraft = useCallback(() => {
    editRef.current = EMPTY_TEXT_STATE;
    setEdit(EMPTY_TEXT_STATE);
    setSpawnedTokens(new Set());
    setAttachments([]);
    setAttachNotice(null);
    setHistoryIdx(-1);
    setDismissedToken(null);
    setPasteExpanded(false);
  }, []);

  useEffect(() => {
    onHasDraftChange?.(edit.value.length > 0 || attachments.length > 0);
  }, [attachments.length, edit.value.length, onHasDraftChange]);

  useEffect(() => {
    if (clearDraftNonce === lastClearDraftNonceRef.current) return;
    lastClearDraftNonceRef.current = clearDraftNonce;
    clearEntireDraft();
  }, [clearDraftNonce, clearEntireDraft]);

  const safeWidth = Math.max(20, width);
  const rule = '─'.repeat(safeWidth);

  const handleTerminalPaste = useCallback(
    (pasted: string) => {
      if (!pasted) return;
      const normalized = pasted.replace(/\r\n?/g, '\n');
      setAttachNotice((prev) => (prev?.isError ? null : prev));
      let nextVal = '';
      let nextCursor = 0;
      setEdit((prev) => {
        nextVal =
          prev.value.slice(0, prev.cursor) +
          normalized +
          prev.value.slice(prev.cursor);
        nextCursor = prev.cursor + normalized.length;
        const nextState = { value: nextVal, cursor: nextCursor };
        editRef.current = nextState;
        return nextState;
      });
      const prefixColsNow = mode.length + 8;
      const maxTextWNow = Math.max(8, safeWidth - 2 - prefixColsNow - 1);
      const maxVisNow = Math.min(8, Math.max(2, Math.floor((termRows - 6) / 2)));
      const nextWrapped = wrapComposerLines(
        nextVal || editRef.current.value,
        nextCursor,
        maxTextWNow,
      );
      if (nextWrapped.lines.length > maxVisNow) {
        setPasteExpanded(false);
      }
    },
    [mode.length, safeWidth, termRows],
  );
  useTerminalPaste(handleTerminalPaste, isActive);

  useEffect(() => {
    if (!seedPrompt || seedPrompt.nonce === lastSeedNonceRef.current) return;
    lastSeedNonceRef.current = seedPrompt.nonce;
    const seededState: TextEditState = {
      value: seedPrompt.text,
      cursor: seedPrompt.text.length,
    };
    editRef.current = seededState;
    setEdit(seededState);
    setSpawnedTokens(new Set());
    setAttachments([]);
    setAttachNotice(null);
    setHistoryIdx(-1);

    const seededTrigger = detectTrigger(seededState);
    setDismissedToken(seededTrigger ? seededTrigger.tokenKey : null);
    setPasteExpanded(false);
  }, [seedPrompt]);

  const trigger = useMemo(() => detectTrigger(edit), [edit]);
  const paletteOpen = Boolean(
    trigger && dismissedToken !== trigger.tokenKey,
  );

  const filteredSlash = useMemo(() => {
    if (!trigger || trigger.mode !== 'slash') return [];
    return filterCommandsForTrigger(slashCommands, trigger.query, trigger.replaceStart);
  }, [slashCommands, trigger]);

  const filteredFiles = useMemo(() => {
    if (!trigger || trigger.mode !== 'file') return [];
    return filterWorkspaceFiles(workspaceFiles, trigger.query, 40);
  }, [workspaceFiles, trigger]);

  const activeListLen =
    trigger?.mode === 'slash'
      ? filteredSlash.length
      : trigger?.mode === 'file'
        ? filteredFiles.length
        : 0;

  useEffect(() => {
    setPaletteIdx(0);
  }, [trigger?.mode, trigger?.query]);

  useEffect(() => {
    if (dismissedToken && (!trigger || dismissedToken !== trigger.tokenKey)) {
      setDismissedToken(null);
    }
  }, [dismissedToken, trigger]);

  useEffect(() => {
    onPaletteOpenChange?.(paletteOpen);
  }, [onPaletteOpenChange, paletteOpen]);

  const badgeColor =
    mode === 'CODE'
      ? THEME.accent
      : mode === 'PLAN'
        ? THEME.planAccent
        : mode === 'ORCHESTRATOR'
          ? THEME.accentBright
          : THEME.askAccent;

  const insertFileMention = (relPath: string, trig: ActiveTrigger) => {
    const token = `@${relPath}`;
    const inserted = `${token} `;
    const nextValue =
      edit.value.slice(0, trig.replaceStart) +
      inserted +
      edit.value.slice(trig.replaceEnd);
    const nextCursor = trig.replaceStart + inserted.length;
    setSpawnedTokens((prev) => new Set(prev).add(token));
    setEdit({ value: nextValue, cursor: nextCursor });
    setDismissedToken(null);
  };

  const insertSlashCommand = (name: string, trig: ActiveTrigger, argsHint?: string) => {
    const token = `/${name}`;
    const addSpace = trig.replaceStart > 0 || Boolean(argsHint);
    const inserted = `${token}${addSpace ? ' ' : ''}`;
    const nextValue =
      edit.value.slice(0, trig.replaceStart) +
      inserted +
      edit.value.slice(trig.replaceEnd);
    const nextCursor = trig.replaceStart + inserted.length;
    setSpawnedTokens((prev) => new Set(prev).add(token));
    setEdit({ value: nextValue, cursor: nextCursor });
    setDismissedToken(addSpace ? null : `slash:${trig.replaceStart}:${name}`);
  };

  useInput(
    (input, key) => {
      if (!isActive) return;

      if (key.ctrl && input.toLowerCase() === 'c') {
        lastIdleEscAtRef.current = 0;
        clearEntireDraft();
        onCtrlC?.();
        return;
      }

      if (key.ctrl && input.toLowerCase() === 'o') {
        const cur = editRef.current;
        const prefixColsNow = mode.length + 8;
        const maxTextWNow = Math.max(8, safeWidth - 2 - prefixColsNow - 1);
        const maxVisNow = Math.min(8, Math.max(2, Math.floor((termRows - 6) / 2)));
        const wrappedNow = wrapComposerLines(cur.value, cur.cursor, maxTextWNow);
        if (wrappedNow.lines.length > maxVisNow) {
          setPasteExpanded((prev) => !prev);
          return;
        }
        onToggleActivity?.();
        return;
      }

      if (key.ctrl && input.toLowerCase() === 't') {
        onToggleAllActivity?.();
        return;
      }

      if (key.ctrl && input.toLowerCase() === 'l') {
        setEdit(EMPTY_TEXT_STATE);
        setSpawnedTokens(new Set());
        setAttachments([]);
        setAttachNotice(null);
        setHistoryIdx(-1);
        setDismissedToken(null);
        setPasteExpanded(false);
        onClearSession();
        return;
      }

      // Alt+V attaches a typed file path or compatible clipboard content.
      if ((key.meta && input.toLowerCase() === 'v') || input === '\u0016') {
        if (isReadingClip) return;
        if (attachments.length >= MAX_ATTACHMENTS_PER_MESSAGE) {
          setAttachNotice({
            text: 'Maximum ' + MAX_ATTACHMENTS_PER_MESSAGE + ' attachments per message.',
            isError: true,
          });
          return;
        }
        try {
          const att = readAttachmentFromPath(edit.value, workspaceCwd);
          if (att) {
            setAttachments((prev) => [...prev, att]);
            setEdit(EMPTY_TEXT_STATE);
            setAttachNotice({ text: 'Attached ' + att.label });
            return;
          }
        } catch (err) {
          setAttachNotice({
            text: err instanceof Error ? err.message : 'Failed to attach file.',
            isError: true,
          });
          return;
        }
        setIsReadingClip(true);
        setAttachNotice({ text: 'Reading clipboard…' });
        void readAttachmentFromClipboard(workspaceCwd).then((res) => {
          setIsReadingClip(false);
          if (res.ok) {
            setAttachments((prev) =>
              prev.length >= MAX_ATTACHMENTS_PER_MESSAGE ? prev : [...prev, res.attachment],
            );
            setAttachNotice({ text: `Attached ${res.attachment.label}` });
          } else {
            setAttachNotice({ text: res.reason, isError: true });
          }
        });
        return;
      }

      if ((key.backspace || key.delete) && edit.value.length === 0 && attachments.length > 0) {
        setAttachments((prev) => prev.slice(0, -1));
        setAttachNotice(null);
        return;
      }

      if (key.escape && !isStreaming && !paletteOpen) {
        if (editRef.current.value.length === 0 && attachments.length === 0) {
          const now = Date.now();
          if (isWithinDoubleEscWindow(lastIdleEscAtRef.current, now)) {
            lastIdleEscAtRef.current = 0;
            onOpenRevert?.();
            return;
          }
          lastIdleEscAtRef.current = now;
          return;
        }
        lastIdleEscAtRef.current = 0;
        return;
      }

      if (!key.escape) {
        lastIdleEscAtRef.current = 0;
      }

      if (key.escape && isStreaming && !paletteOpen) {
        lastIdleEscAtRef.current = 0;
        onAbortStream?.();
        return;
      }

      if (!paletteOpen) {
        if (key.pageUp || (key.ctrl && input.toLowerCase() === 'u')) {
          onScrollTranscript?.(8);
          return;
        }
        if (key.pageDown || (key.ctrl && input.toLowerCase() === 'd')) {
          onScrollTranscript?.(-8);
          return;
        }
        if (key.shift && key.upArrow) {
          onScrollTranscript?.(3);
          return;
        }
        if (key.shift && key.downArrow) {
          onScrollTranscript?.(-3);
          return;
        }
      }

      if (paletteOpen && trigger) {
        if (key.escape) {
          setDismissedToken(trigger.tokenKey);
          return;
        }

        if (key.upArrow) {
          if (activeListLen > 0) {
            setPaletteIdx((i) => (i - 1 + activeListLen) % activeListLen);
          }
          return;
        }

        if (key.downArrow) {
          if (activeListLen > 0) {
            setPaletteIdx((i) => (i + 1) % activeListLen);
          }
          return;
        }

        if (key.tab) {
          if (trigger.mode === 'slash' && filteredSlash[paletteIdx]) {
            const cmd = filteredSlash[paletteIdx];
            insertSlashCommand(cmd.name, trigger, cmd.argsHint);
            return;
          }
          if (trigger.mode === 'file' && filteredFiles[paletteIdx]) {
            insertFileMention(filteredFiles[paletteIdx].relPath, trigger);
            return;
          }
        }

        if (key.return) {
          if (trigger.mode === 'slash' && filteredSlash[paletteIdx]) {
            const cmd = filteredSlash[paletteIdx];
            if (trigger.replaceStart > 0 || edit.value.slice(trigger.replaceEnd).trim().length > 0) {
              insertSlashCommand(cmd.name, trigger, cmd.argsHint);
              return;
            }
            const commandText = `/${cmd.name}`;
            setHistory((prev) => [...prev, commandText]);
            setHistoryIdx(-1);
            setEdit(EMPTY_TEXT_STATE);
            setDismissedToken(null);
            onSubmit(commandText);
            return;
          }
          if (trigger.mode === 'file' && filteredFiles[paletteIdx]) {
            insertFileMention(filteredFiles[paletteIdx].relPath, trigger);
            return;
          }
        }
      }

      if (key.tab) {
        onCycleMode();
        return;
      }

      if (key.return && (key.shift || key.meta)) {
        if (attachNotice?.isError) setAttachNotice(null);
        setEdit((prev) => {
          const next = {
            value: prev.value.slice(0, prev.cursor) + '\n' + prev.value.slice(prev.cursor),
            cursor: prev.cursor + 1,
          };
          editRef.current = next;
          return next;
        });
        return;
      }

      if (key.return) {
        const currentVal = editRef.current.value;
        const trimmed = currentVal.trim();
        if (isStreaming && allowQueueWhileStreaming && onQueueSteering) {
          if (trimmed.length > 0) {
            setHistory((prev) => [...prev, trimmed]);
            setHistoryIdx(-1);
            editRef.current = EMPTY_TEXT_STATE;
            setEdit(EMPTY_TEXT_STATE);
            setSpawnedTokens(new Set());
            setDismissedToken(null);
            setPasteExpanded(false);
            onQueueSteering(trimmed);
          }
          return;
        }
        if (trimmed.length > 0 || attachments.length > 0) {
          const outgoingText = trimmed || (attachments.some(item => item.kind === 'document')
            ? 'Review the attached files.' : 'Describe the attached image(s).');
          if (trimmed.length > 0) setHistory((prev) => [...prev, trimmed]);
          setHistoryIdx(-1);
          editRef.current = EMPTY_TEXT_STATE;
          setEdit(EMPTY_TEXT_STATE);
          setSpawnedTokens(new Set());
          const outgoingAtts = attachments.length > 0 ? attachments : undefined;
          setAttachments([]);
          setAttachNotice(null);
          setDismissedToken(null);
          setPasteExpanded(false);
          onSubmit(outgoingText, outgoingAtts);
        }
        return;
      }

      if (key.upArrow) {
        const cur = editRef.current;
        const prefixCols = mode.length + 8;
        const maxTextW = Math.max(8, safeWidth - 2 - prefixCols - 1);
        const wrappedForNav = wrapComposerLines(cur.value, cur.cursor, maxTextW);
        const moved = moveCursorVertical(
          wrappedForNav.lines,
          wrappedForNav.cursorLineIdx,
          wrappedForNav.localCursor,
          -1,
        );
        if (moved !== null) {
          const next = { value: cur.value, cursor: moved };
          editRef.current = next;
          setEdit(next);
          return;
        }
        if (history.length === 0) return;
        const nextIdx = historyIdx === -1 ? history.length - 1 : Math.max(0, historyIdx - 1);
        const item = history[nextIdx];
        setHistoryIdx(nextIdx);
        const next = { value: item, cursor: item.length };
        editRef.current = next;
        setEdit(next);
        return;
      }

      if (key.downArrow) {
        const cur = editRef.current;
        const prefixCols = mode.length + 8;
        const maxTextW = Math.max(8, safeWidth - 2 - prefixCols - 1);
        const wrappedForNav = wrapComposerLines(cur.value, cur.cursor, maxTextW);
        const moved = moveCursorVertical(
          wrappedForNav.lines,
          wrappedForNav.cursorLineIdx,
          wrappedForNav.localCursor,
          1,
        );
        if (moved !== null) {
          const next = { value: cur.value, cursor: moved };
          editRef.current = next;
          setEdit(next);
          return;
        }
        if (historyIdx === -1) return;
        if (historyIdx >= history.length - 1) {
          setHistoryIdx(-1);
          editRef.current = EMPTY_TEXT_STATE;
          setEdit(EMPTY_TEXT_STATE);
        } else {
          const nextIdx = historyIdx + 1;
          const item = history[nextIdx];
          setHistoryIdx(nextIdx);
          const next = { value: item, cursor: item.length };
          editRef.current = next;
          setEdit(next);
        }
        return;
      }

      if (key.backspace || key.delete) {
        const bulk = deleteSpawnedTokenAtCursor(editRef.current, spawnedTokens);
        if (bulk) {
          if (attachNotice?.isError) setAttachNotice(null);
          editRef.current = bulk;
          setEdit(bulk);
          return;
        }
      }

      setEdit((prev) => {
        const next = applyTextKey(prev, input, key);
        if (next === null) return prev;
        if (attachNotice?.isError) setAttachNotice(null);
        editRef.current = next;
        return next;
      });
    },
    { isActive },
  );

  const { value, cursor } = edit;
  const prefixCols = mode.length + 8; // "▎ [MODE]  › "
  const maxTextWidth = Math.max(8, safeWidth - 2 - prefixCols - 1);
  const wrapped = wrapComposerLines(value, cursor, maxTextWidth);
  const allHighlights = tokenizeInlineHighlights(value, spawnedTokens);

  const maxVisibleLines = Math.min(8, Math.max(2, Math.floor((termRows - 6) / 2)));
  const isCompressed = !pasteExpanded && wrapped.lines.length > maxVisibleLines;
  const headPreviewCount = isCompressed ? Math.min(2, Math.max(1, maxVisibleLines - 1)) : 0;
  const hiddenLineCount = isCompressed ? wrapped.lines.length - headPreviewCount : 0;

  const visibleLines = isCompressed
    ? wrapped.lines.slice(0, headPreviewCount)
    : wrapped.lines;
  const viewStart = 0;
  const continuationIndent = ' '.repeat(prefixCols);

  const paletteMaxRows = Math.min(7, Math.max(4, termRows - 14));

  const attachmentChips = attachments.map((a, idx) => formatAttachmentChip(a, idx)).join(' ');

  return (
    <Box flexDirection="column" width={safeWidth}>
      {paletteOpen && trigger ? (
        <CommandPalette
          mode={trigger.mode}
          query={trigger.query}
          selectedIndex={paletteIdx}
          width={safeWidth}
          maxRows={paletteMaxRows}
          slashItems={filteredSlash}
          fileItems={filteredFiles}
        />
      ) : null}

      {attachments.length > 0 || attachNotice ? (
        <Box paddingX={1} justifyContent="space-between" width={safeWidth}>
          <Text color={attachments.length > 0 ? THEME.accent : attachNotice?.isError ? THEME.warn : THEME.inkMuted}>
            {(attachments.length > 0
              ? `📎 ${attachmentChips} · Alt+V add · Backspace removes`
              : attachNotice?.text ?? ''
            ).slice(0, safeWidth - 2)}
          </Text>
        </Box>
      ) : null}

      <Text color={THEME.inkSubtle}>{rule}</Text>
      <Box flexDirection="column" paddingX={1} width={safeWidth}>
        {value.length === 0 ? (
          <Box>
            <Text color={badgeColor}>▎ </Text>
            <Text color={badgeColor} bold>
              [{mode}]
            </Text>
            <Text color={THEME.accent}>{'  › '}</Text>
            <Text inverse color={THEME.accent}>
              {' '}
            </Text>
            <Text color={THEME.inkMuted}>{placeholder.slice(0, maxTextWidth)}</Text>
          </Box>
        ) : (
          visibleLines.map((line, idx) => {
            const globalIdx = viewStart + idx;
            const isFirst = globalIdx === 0;
            const isCursorLine = globalIdx === wrapped.cursorLineIdx;
            const prefixNode = isFirst ? (
              <>
                <Text color={badgeColor}>▎ </Text>
                <Text color={badgeColor} bold>
                  [{mode}]
                </Text>
                <Text color={THEME.accent}>{'  › '}</Text>
              </>
            ) : (
              <Text>{continuationIndent}</Text>
            );

            if (!isCursorLine) {
              const segs = sliceHighlightSegments(allHighlights, line.start, line.end);
              return (
                <Box key={`cl-${globalIdx}`}>
                  {prefixNode}
                  {segs.map((seg, sIdx) => (
                    <Text
                      key={`l-${globalIdx}-${sIdx}`}
                      color={seg.highlight ? THEME.accent : THEME.inkPrimary}
                    >
                      {seg.text}
                    </Text>
                  ))}
                </Box>
              );
            }

            const cursorOffset = line.start + wrapped.localCursor;
            const beforeSegs = sliceHighlightSegments(allHighlights, line.start, cursorOffset);
            const atCursor = line.text[wrapped.localCursor] ?? ' ';
            const afterSegs = sliceHighlightSegments(allHighlights, cursorOffset + 1, line.end);

            return (
              <Box key={`cl-${globalIdx}`}>
                {prefixNode}
                {beforeSegs.map((seg, sIdx) => (
                  <Text
                    key={`b-${globalIdx}-${sIdx}`}
                    color={seg.highlight ? THEME.accent : THEME.inkPrimary}
                  >
                    {seg.text}
                  </Text>
                ))}
                <Text inverse color={THEME.accent}>
                  {atCursor}
                </Text>
                {afterSegs.map((seg, sIdx) => (
                  <Text
                    key={`a-${globalIdx}-${sIdx}`}
                    color={seg.highlight ? THEME.accent : THEME.inkPrimary}
                  >
                    {seg.text}
                  </Text>
                ))}
              </Box>
            );
          })
        )}
        {isCompressed ? (
          <Box>
            <Text>{continuationIndent}</Text>
            <Text color={THEME.accent} bold>
              {`[Pasted text +${hiddenLineCount} lines]`}
            </Text>
            <Text color={THEME.inkMuted}>{' · Ctrl+O to expand'}</Text>
          </Box>
        ) : pasteExpanded && wrapped.lines.length > maxVisibleLines ? (
          <Box>
            <Text>{continuationIndent}</Text>
            <Text color={THEME.inkMuted}>
              {`[Expanded · ${wrapped.lines.length} lines · Ctrl+O to collapse]`}
            </Text>
          </Box>
        ) : null}
      </Box>
      <Text color={THEME.inkSubtle}>{rule}</Text>
    </Box>
  );
};
