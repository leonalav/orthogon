import fs from 'node:fs';
import path from 'node:path';
import React, { useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import {
  type CustomizationState,
  fetchAndAddCustomMarketplace,
  getAllMarketplaces,
  getMcpJsonPath,
  installCustomSkillFromPath,
  installCustomSkillInline,
  installMarketplacePlugin,
  loadCustomizations,
  type MarketplacePlugin,
  parseAndSaveRawMcpJson,
  parseKeyValuePairs,
  type PluginKind,
  readRawMcpJsonText,
  removeCustomMarketplace,
  splitCommandArgs,
  toggleInstalledPlugin,
  uninstallPlugin,
  upsertMcpServer,
  validateMcpJsonText,
} from '../../core/customize.js';
import {
  type DiscoveredExternalItem,
  discoverExternalIntegrations,
  integrateExternalItems,
} from '../../core/externalDiscovery.js';
import type { McpServerStatus } from '../../core/mcpClient.js';
import { expandTilde } from '../../core/workspace.js';
import { HeaderBar } from '../components/HeaderBar.js';
import {
  applyMultilineKey,
  getCursorLineCol,
  type MultilineState,
} from '../components/multilineEdit.js';
import { Spinner } from '../components/Spinner.js';
import { applyTextKey, EMPTY_TEXT_STATE, type TextEditState } from '../components/textEdit.js';
import { THEME } from '../theme.js';

export interface CustomizeScreenProps {
  workspaceCwd?: string;
  mcpStatuses?: McpServerStatus[];
  onRefreshMcp?: () => Promise<McpServerStatus[]>;
  termCols: number;
  termRows: number;
  onChanged: () => void;
  onClose: () => void;
}

type HubSection = 'browse' | 'installed';

type CustomizeView =
  | 'hub'
  | 'integrate-external'
  | 'add-marketplace'
  | 'upload-skill-menu'
  | 'upload-skill-path'
  | 'upload-skill-inline'
  | 'upload-mcp-menu'
  | 'mcp-json-editor'
  | 'mcp-stdio-form'
  | 'mcp-http-form';

const KIND_BADGES: Record<PluginKind, { glyph: string; label: string; color: string }> = {
  mcp: { glyph: '⬡', label: 'MCP', color: '#38BDF8' },
  skill: { glyph: '✦', label: 'SKILL', color: '#67E8F9' },
  bundle: { glyph: '◈', label: 'BUNDLE', color: '#A5B4FC' },
};

const TYPE_FILTERS: readonly ('all' | PluginKind)[] = ['all', 'mcp', 'skill', 'bundle'];

function truncateText(text: string, maxLen: number): string {
  if (maxLen <= 0) return '';
  if (text.length <= maxLen) return text;
  if (maxLen <= 1) return text.slice(0, maxLen);
  return text.slice(0, maxLen - 1) + '…';
}

function renderSingleField(
  edit: TextEditState,
  maxWidth: number,
  focused: boolean,
  options: { masked?: boolean; placeholder?: string } = {},
): React.ReactNode {
  const { masked = false, placeholder = '' } = options;
  const displayRaw = masked ? '•'.repeat(edit.value.length) : edit.value;

  if (!focused) {
    if (!displayRaw) return <Text color={THEME.inkMuted}>{placeholder}</Text>;
    const clipped =
      displayRaw.length > maxWidth ? '…' + displayRaw.slice(-(maxWidth - 1)) : displayRaw;
    return <Text color={THEME.inkSecondary}>{clipped}</Text>;
  }

  if (displayRaw.length === 0) {
    return (
      <Box>
        <Text inverse color={THEME.accent}>
          {' '}
        </Text>
        <Text color={THEME.inkMuted}>{placeholder.slice(0, Math.max(8, maxWidth - 1))}</Text>
      </Box>
    );
  }

  const visibleStart = displayRaw.length > maxWidth ? displayRaw.length - maxWidth : 0;
  const visible = displayRaw.slice(visibleStart);
  const relCursor = Math.max(0, Math.min(visible.length, edit.cursor - visibleStart));
  return (
    <Box>
      <Text color={THEME.inkPrimary}>{visible.slice(0, relCursor)}</Text>
      <Text inverse color={THEME.accent}>
        {visible[relCursor] ?? ' '}
      </Text>
      <Text color={THEME.inkPrimary}>{visible.slice(relCursor + 1)}</Text>
    </Box>
  );
}

export const CustomizeScreen: React.FC<CustomizeScreenProps> = ({
  workspaceCwd,
  mcpStatuses = [],
  onRefreshMcp,
  termCols,
  termRows,
  onChanged,
  onClose,
}) => {
  const [state, setState] = useState<CustomizationState>(() => loadCustomizations());
  const [section, setSection] = useState<HubSection>('browse');
  const [view, setView] = useState<CustomizeView>('hub');
  const [toast, setToast] = useState<{ text: string; isError?: boolean } | null>(null);

  // Browse filters & cursors
  const [mktFilterIdx, setMktFilterIdx] = useState(0);
  const [typeFilterIdx, setTypeFilterIdx] = useState(0);
  const [searchEdit, setSearchEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [isSearching, setIsSearching] = useState(false);
  const [browseCursor, setBrowseCursor] = useState(0);
  const [installedCursor, setInstalledCursor] = useState(0);

  // Sub-menus & external integration
  const [skillMenuCursor, setSkillMenuCursor] = useState(0);
  const [mcpMenuCursor, setMcpMenuCursor] = useState(0);
  const [extItems, setExtItems] = useState<DiscoveredExternalItem[]>([]);
  const [extSelectedIds, setExtSelectedIds] = useState<Set<string>>(new Set());
  const [extCursor, setExtCursor] = useState(0);

  // Add custom marketplace
  const [mktFieldIdx, setMktFieldIdx] = useState(0);
  const [mktNameEdit, setMktNameEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [mktSourceEdit, setMktSourceEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [mktLoading, setMktLoading] = useState(false);

  // Upload skill from path
  const [skillPathEdit, setSkillPathEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);

  // Upload skill inline
  const [inlineFieldIdx, setInlineFieldIdx] = useState(0);
  const [inlineNameEdit, setInlineNameEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [inlineDescEdit, setInlineDescEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [inlineBodyEdit, setInlineBodyEdit] = useState<MultilineState>({
    value: '',
    cursor: 0,
  });

  // Direct mcp.json editor
  const [mcpJsonEdit, setMcpJsonEdit] = useState<MultilineState>(() => {
    const raw = readRawMcpJsonText();
    return { value: raw, cursor: raw.length };
  });

  // Stdio MCP form
  const [stdioFieldIdx, setStdioFieldIdx] = useState(0);
  const [stdioNameEdit, setStdioNameEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [stdioCmdEdit, setStdioCmdEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [stdioArgsEdit, setStdioArgsEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [stdioEnvEdit, setStdioEnvEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);

  // Streamable HTTP MCP form
  const [httpFieldIdx, setHttpFieldIdx] = useState(0);
  const [httpNameEdit, setHttpNameEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [httpUrlEdit, setHttpUrlEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [httpTokenEdit, setHttpTokenEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [httpHeadersEdit, setHttpHeadersEdit] = useState<TextEditState>(EMPTY_TEXT_STATE);
  const [showHttpToken, setShowHttpToken] = useState(false);

  const marketplaces = useMemo(() => getAllMarketplaces(state), [state]);
  const activeMktFilter =
    mktFilterIdx === 0 ? null : marketplaces[mktFilterIdx - 1] ?? null;
  const activeTypeFilter = TYPE_FILTERS[typeFilterIdx] ?? 'all';

  const installedIds = useMemo(
    () => new Set(state.installed.map((r) => r.id)),
    [state.installed],
  );

  const catalogPlugins = useMemo(() => {
    const q = searchEdit.value.trim().toLowerCase();
    const list: MarketplacePlugin[] = [];
    for (const mkt of marketplaces) {
      if (activeMktFilter && mkt.id !== activeMktFilter.id) continue;
      for (const p of mkt.plugins) {
        if (activeTypeFilter !== 'all' && p.kind !== activeTypeFilter) continue;
        if (
          q &&
          !p.name.toLowerCase().includes(q) &&
          !p.description.toLowerCase().includes(q) &&
          !p.marketplaceName.toLowerCase().includes(q)
        ) {
          continue;
        }
        list.push(p);
      }
    }
    return list;
  }, [activeMktFilter, activeTypeFilter, marketplaces, searchEdit.value]);

  type BrowseRow =
    | { kind: 'action'; action: 'marketplace' | 'skill' | 'mcp'; label: string; hint: string }
    | { kind: 'plugin'; plugin: MarketplacePlugin };

  const browseRows = useMemo<BrowseRow[]>(() => {
    const actions: BrowseRow[] = [
      {
        kind: 'action',
        action: 'marketplace',
        label: '+ Add custom marketplace',
        hint: 'URL or local JSON [m]',
      },
      {
        kind: 'action',
        action: 'skill',
        label: '+ Upload custom skill',
        hint: 'any .md file or inline [s]',
      },
      {
        kind: 'action',
        action: 'mcp',
        label: '+ Upload custom MCP',
        hint: 'mcp.json, stdio or HTTP [c]',
      },
    ];
    return [...actions, ...catalogPlugins.map<BrowseRow>((p) => ({ kind: 'plugin', plugin: p }))];
  }, [catalogPlugins]);

  type InstalledRow =
    | { kind: 'action'; action: 'integrate'; label: string; hint: string }
    | { kind: 'plugin'; record: CustomizationState['installed'][number] }
    | { kind: 'marketplace'; marketplace: CustomizationState['customMarketplaces'][number] };

  const installedRows = useMemo<InstalledRow[]>(() => {
    return [
      {
        kind: 'action',
        action: 'integrate',
        label: '+ Integrate external tools',
        hint: 'Claude Code, Codex, Cursor, Gemini, OpenCode [i]',
      },
      ...state.installed.map<InstalledRow>((r) => ({ kind: 'plugin', record: r })),
      ...state.customMarketplaces.map<InstalledRow>((m) => ({
        kind: 'marketplace',
        marketplace: m,
      })),
    ];
  }, [state.customMarketplaces, state.installed]);

  useEffect(() => {
    if (browseCursor >= browseRows.length) {
      setBrowseCursor(Math.max(0, browseRows.length - 1));
    }
  }, [browseCursor, browseRows.length]);

  useEffect(() => {
    if (installedCursor >= installedRows.length) {
      setInstalledCursor(Math.max(0, installedRows.length - 1));
    }
  }, [installedCursor, installedRows.length]);

  const openAddMarketplace = () => {
    setToast(null);
    setMktNameEdit(EMPTY_TEXT_STATE);
    setMktSourceEdit(EMPTY_TEXT_STATE);
    setMktFieldIdx(0);
    setMktLoading(false);
    setView('add-marketplace');
  };

  const openUploadSkill = () => {
    setToast(null);
    setSkillMenuCursor(0);
    setView('upload-skill-menu');
  };

  const openUploadMcp = () => {
    setToast(null);
    setMcpMenuCursor(0);
    setView('upload-mcp-menu');
  };

  const openMcpJsonEditor = () => {
    setToast(null);
    const raw = readRawMcpJsonText();
    setMcpJsonEdit({ value: raw, cursor: raw.length });
    setView('mcp-json-editor');
  };

  const openIntegrateExternal = () => {
    setToast(null);
    const found = discoverExternalIntegrations({ workspaceCwd });
    setExtItems(found);
    setExtSelectedIds(
      new Set(found.filter((item) => !item.alreadyIntegrated).map((item) => item.id)),
    );
    setExtCursor(0);
    setView('integrate-external');
  };

  const refreshState = (next: CustomizationState, message: string) => {
    setState(next);
    setToast({ text: message });
    onChanged();
  };

  const mcpJsonValidation = useMemo(
    () => validateMcpJsonText(mcpJsonEdit.value),
    [mcpJsonEdit.value],
  );

  const skillPathCheck = useMemo(() => {
    const raw = skillPathEdit.value.trim();
    if (!raw) return { exists: false, detail: 'enter file or folder path' };
    try {
      const resolved = path.resolve(expandTilde(raw));
      if (!fs.existsSync(resolved)) return { exists: false, detail: 'not found' };
      const st = fs.statSync(resolved);
      if (st.isDirectory()) return { exists: true, detail: 'folder found' };
      return { exists: true, detail: 'file found' };
    } catch {
      return { exists: false, detail: 'invalid path' };
    }
  }, [skillPathEdit.value]);

  useInput(
    (input, key) => {
      // Sub-view: integrate-external
      if (view === 'integrate-external') {
        if (key.escape) {
          setView('hub');
          return;
        }
        if (key.upArrow) {
          setExtCursor((c) => Math.max(0, c - 1));
          return;
        }
        if (key.downArrow) {
          setExtCursor((c) => Math.min(Math.max(0, extItems.length - 1), c + 1));
          return;
        }
        if (input === ' ') {
          const cur = extItems[extCursor];
          if (!cur) return;
          setExtSelectedIds((prev) => {
            const next = new Set(prev);
            if (next.has(cur.id)) next.delete(cur.id);
            else next.add(cur.id);
            return next;
          });
          return;
        }
        if (input.toLowerCase() === 'a') {
          setExtSelectedIds((prev) =>
            prev.size === extItems.length
              ? new Set()
              : new Set(extItems.map((it) => it.id)),
          );
          return;
        }
        if (key.return) {
          const chosen = extItems.filter((it) => extSelectedIds.has(it.id));
          if (chosen.length === 0) {
            setToast({ text: 'Select at least one integration with Space or a.', isError: true });
            return;
          }
          const res = integrateExternalItems(chosen);
          refreshState(
            res.state,
            `Integrated ${res.integratedCount} (${res.mcpCount} MCP, ${res.skillCount} skill).`,
          );
          setSection('installed');
          setView('hub');
          return;
        }
        return;
      }

      // Sub-view: add-marketplace
      if (view === 'add-marketplace') {
        if (mktLoading) {
          if (key.escape) {
            setMktLoading(false);
            setView('hub');
          }
          return;
        }
        if (key.escape) {
          setView('hub');
          return;
        }
        if (key.upArrow || key.downArrow || key.tab) {
          setMktFieldIdx((i) => (i === 0 ? 1 : 0));
          return;
        }
        if (key.return) {
          if (mktFieldIdx === 0 && !mktSourceEdit.value.trim()) {
            setMktFieldIdx(1);
            return;
          }
          setToast(null);
          setMktLoading(true);
          fetchAndAddCustomMarketplace(mktNameEdit.value, mktSourceEdit.value)
            .then(({ marketplace, state: next }) => {
              setMktLoading(false);
              refreshState(
                next,
                `Added marketplace "${marketplace.name}" (${marketplace.plugins.length} plugins).`,
              );
              setView('hub');
            })
            .catch((err) => {
              setMktLoading(false);
              setToast({
                text: err instanceof Error ? err.message : String(err),
                isError: true,
              });
            });
          return;
        }
        if (mktFieldIdx === 0) {
          const next = applyTextKey(mktNameEdit, input, key);
          if (next !== null) setMktNameEdit(next);
        } else {
          const next = applyTextKey(mktSourceEdit, input, key);
          if (next !== null) {
            setToast(null);
            setMktSourceEdit(next);
          }
        }
        return;
      }

      // Sub-view: upload-skill-menu
      if (view === 'upload-skill-menu') {
        if (key.escape) {
          setView('hub');
          return;
        }
        if (key.upArrow || key.downArrow) {
          setSkillMenuCursor((c) => (c === 0 ? 1 : 0));
          return;
        }
        if (key.return) {
          setToast(null);
          if (skillMenuCursor === 0) {
            setSkillPathEdit(EMPTY_TEXT_STATE);
            setView('upload-skill-path');
          } else {
            setInlineFieldIdx(0);
            setInlineNameEdit(EMPTY_TEXT_STATE);
            setInlineDescEdit(EMPTY_TEXT_STATE);
            setInlineBodyEdit({ value: '', cursor: 0 });
            setView('upload-skill-inline');
          }
        }
        return;
      }

      // Sub-view: upload-skill-path
      if (view === 'upload-skill-path') {
        if (key.escape) {
          setView('upload-skill-menu');
          return;
        }
        if (key.return) {
          try {
            const { record, state: next } = installCustomSkillFromPath(skillPathEdit.value);
            refreshState(next, `Uploaded skill "${record.name}" (/${record.skillSlugs[0]}).`);
            setSection('installed');
            setView('hub');
          } catch (err) {
            setToast({
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            });
          }
          return;
        }
        const next = applyTextKey(skillPathEdit, input, key);
        if (next !== null) {
          setToast(null);
          setSkillPathEdit(next);
        }
        return;
      }

      // Sub-view: upload-skill-inline
      if (view === 'upload-skill-inline') {
        if (key.escape) {
          setView('upload-skill-menu');
          return;
        }
        if (key.ctrl && input.toLowerCase() === 's') {
          try {
            const { record, state: next } = installCustomSkillInline({
              name: inlineNameEdit.value,
              description: inlineDescEdit.value,
              body: inlineBodyEdit.value,
            });
            refreshState(next, `Created skill "${record.name}" (/${record.skillSlugs[0]}).`);
            setSection('installed');
            setView('hub');
          } catch (err) {
            setToast({
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            });
          }
          return;
        }
        if (inlineFieldIdx < 2) {
          if (key.tab || key.downArrow || key.return) {
            setInlineFieldIdx((i) => Math.min(2, i + 1));
            return;
          }
          if (key.upArrow) {
            setInlineFieldIdx((i) => Math.max(0, i - 1));
            return;
          }
          if (inlineFieldIdx === 0) {
            const next = applyTextKey(inlineNameEdit, input, key);
            if (next !== null) setInlineNameEdit(next);
          } else {
            const next = applyTextKey(inlineDescEdit, input, key);
            if (next !== null) setInlineDescEdit(next);
          }
          return;
        }
        if (key.ctrl && input.toLowerCase() === 'p') {
          setInlineFieldIdx(1);
          return;
        }
        const nextBody = applyMultilineKey(inlineBodyEdit, input, key);
        if (nextBody !== null) setInlineBodyEdit(nextBody);
        return;
      }

      // Sub-view: upload-mcp-menu
      if (view === 'upload-mcp-menu') {
        if (key.escape) {
          setView('hub');
          return;
        }
        if (key.upArrow) {
          setMcpMenuCursor((c) => Math.max(0, c - 1));
          return;
        }
        if (key.downArrow) {
          setMcpMenuCursor((c) => Math.min(2, c + 1));
          return;
        }
        if (key.return) {
          setToast(null);
          if (mcpMenuCursor === 0) {
            openMcpJsonEditor();
          } else if (mcpMenuCursor === 1) {
            setStdioFieldIdx(0);
            setStdioNameEdit(EMPTY_TEXT_STATE);
            setStdioCmdEdit(EMPTY_TEXT_STATE);
            setStdioArgsEdit(EMPTY_TEXT_STATE);
            setStdioEnvEdit(EMPTY_TEXT_STATE);
            setView('mcp-stdio-form');
          } else {
            setHttpFieldIdx(0);
            setHttpNameEdit(EMPTY_TEXT_STATE);
            setHttpUrlEdit(EMPTY_TEXT_STATE);
            setHttpTokenEdit(EMPTY_TEXT_STATE);
            setHttpHeadersEdit(EMPTY_TEXT_STATE);
            setShowHttpToken(false);
            setView('mcp-http-form');
          }
        }
        return;
      }

      // Sub-view: mcp-json-editor
      if (view === 'mcp-json-editor') {
        if (key.escape) {
          setView('hub');
          return;
        }
        if (key.ctrl && input.toLowerCase() === 's') {
          try {
            const { doc, state: next } = parseAndSaveRawMcpJson(mcpJsonEdit.value);
            const count = Object.keys(doc.mcpServers).length;
            refreshState(next, `Saved mcp.json (${count} MCP server${count === 1 ? '' : 's'}).`);
            setSection('installed');
            setView('hub');
          } catch (err) {
            setToast({
              text: err instanceof Error ? err.message : String(err),
              isError: true,
            });
          }
          return;
        }
        const next = applyMultilineKey(mcpJsonEdit, input, key);
        if (next !== null) {
          setToast(null);
          setMcpJsonEdit(next);
        }
        return;
      }

      // Sub-view: mcp-stdio-form
      if (view === 'mcp-stdio-form') {
        if (key.escape) {
          setView('upload-mcp-menu');
          return;
        }
        if (key.upArrow) {
          setStdioFieldIdx((i) => Math.max(0, i - 1));
          return;
        }
        if (key.downArrow || key.tab) {
          setStdioFieldIdx((i) => (i + 1) % 4);
          return;
        }
        if (key.return) {
          if (!stdioNameEdit.value.trim() || !stdioCmdEdit.value.trim()) {
            setToast({ text: 'Server Name and Command are required.', isError: true });
            return;
          }
          const args = splitCommandArgs(stdioArgsEdit.value);
          const env = parseKeyValuePairs(stdioEnvEdit.value);
          const next = upsertMcpServer(
            stdioNameEdit.value,
            {
              command: stdioCmdEdit.value.trim(),
              ...(args.length > 0 ? { args } : {}),
              ...(Object.keys(env).length > 0 ? { env } : {}),
            },
            'Custom stdio MCP',
          );
          refreshState(next, `Added stdio MCP "${stdioNameEdit.value.trim()}".`);
          setSection('installed');
          setView('hub');
          return;
        }
        const edits = [stdioNameEdit, stdioCmdEdit, stdioArgsEdit, stdioEnvEdit];
        const setters = [setStdioNameEdit, setStdioCmdEdit, setStdioArgsEdit, setStdioEnvEdit];
        const next = applyTextKey(edits[stdioFieldIdx], input, key);
        if (next !== null) {
          setToast(null);
          setters[stdioFieldIdx](next);
        }
        return;
      }

      // Sub-view: mcp-http-form
      if (view === 'mcp-http-form') {
        if (key.escape) {
          setView('upload-mcp-menu');
          return;
        }
        if (key.upArrow) {
          setHttpFieldIdx((i) => Math.max(0, i - 1));
          return;
        }
        if (key.downArrow || key.tab) {
          setHttpFieldIdx((i) => (i + 1) % 4);
          return;
        }
        if (key.ctrl && input.toLowerCase() === 'r') {
          setShowHttpToken((s) => !s);
          return;
        }
        if (key.return) {
          if (!httpNameEdit.value.trim() || !httpUrlEdit.value.trim()) {
            setToast({ text: 'Server Name and Endpoint URL are required.', isError: true });
            return;
          }
          const headers = parseKeyValuePairs(httpHeadersEdit.value);
          if (httpTokenEdit.value.trim()) {
            headers.Authorization = `Bearer ${httpTokenEdit.value.trim()}`;
          }
          const next = upsertMcpServer(
            httpNameEdit.value,
            {
              transport: 'streamable-http',
              url: httpUrlEdit.value.trim(),
              ...(Object.keys(headers).length > 0 ? { headers } : {}),
            },
            'Streamable HTTP MCP',
          );
          refreshState(next, `Added Streamable HTTP MCP "${httpNameEdit.value.trim()}".`);
          setSection('installed');
          setView('hub');
          return;
        }
        const edits = [httpNameEdit, httpUrlEdit, httpTokenEdit, httpHeadersEdit];
        const setters = [setHttpNameEdit, setHttpUrlEdit, setHttpTokenEdit, setHttpHeadersEdit];
        const next = applyTextKey(edits[httpFieldIdx], input, key);
        if (next !== null) {
          setToast(null);
          setters[httpFieldIdx](next);
        }
        return;
      }

      // Hub view
      if (isSearching) {
        if (key.escape || key.return) {
          setIsSearching(false);
          return;
        }
        const next = applyTextKey(searchEdit, input, key);
        if (next !== null) {
          setSearchEdit(next);
          setBrowseCursor(0);
        }
        return;
      }

      if (key.escape) {
        onClose();
        return;
      }

      if (key.tab || key.leftArrow || key.rightArrow) {
        setSection((s) => (s === 'browse' ? 'installed' : 'browse'));
        return;
      }
      if (input === '1') {
        setSection('browse');
        return;
      }
      if (input === '2') {
        setSection('installed');
        return;
      }

      if (input.toLowerCase() === 'm') {
        openAddMarketplace();
        return;
      }
      if (input.toLowerCase() === 'i') {
        openIntegrateExternal();
        return;
      }
      if (input.toLowerCase() === 's') {
        openUploadSkill();
        return;
      }
      if (input.toLowerCase() === 'c') {
        openUploadMcp();
        return;
      }
      if (input.toLowerCase() === 'e') {
        openMcpJsonEditor();
        return;
      }
      if (input.toLowerCase() === 'r' && section === 'installed' && onRefreshMcp) {
        setToast({ text: 'Reconnecting MCP servers…' });
        void onRefreshMcp().then((statuses) => {
          const errs = statuses.filter((s) => s.state === 'auth-error' || s.state === 'error');
          const conn = statuses.filter((s) => s.state === 'connected');
          setToast(
            errs.length > 0
              ? { text: `${conn.length} connected, ${errs.length} need attention`, isError: true }
              : { text: `Synced ${conn.length} MCP server${conn.length === 1 ? '' : 's'}.` },
          );
        });
        return;
      }

      if (section === 'browse') {
        if (input === '/') {
          setIsSearching(true);
          return;
        }
        if (input.toLowerCase() === 'f') {
          setMktFilterIdx((i) => (i + 1) % (marketplaces.length + 1));
          setBrowseCursor(0);
          return;
        }
        if (input.toLowerCase() === 't') {
          setTypeFilterIdx((i) => (i + 1) % TYPE_FILTERS.length);
          setBrowseCursor(0);
          return;
        }
        if (key.upArrow) {
          setBrowseCursor((c) => Math.max(0, c - 1));
          return;
        }
        if (key.downArrow) {
          setBrowseCursor((c) => Math.min(browseRows.length - 1, c + 1));
          return;
        }
        if (key.return) {
          const row = browseRows[browseCursor];
          if (!row) return;
          if (row.kind === 'action') {
            if (row.action === 'marketplace') openAddMarketplace();
            else if (row.action === 'skill') openUploadSkill();
            else openUploadMcp();
            return;
          }
          const next = installMarketplacePlugin(row.plugin);
          refreshState(next, `✓ Installed ${row.plugin.name} (${row.plugin.marketplaceName}).`);
          return;
        }
        return;
      }

      // My plugins section
      if (key.upArrow) {
        setInstalledCursor((c) => Math.max(0, c - 1));
        return;
      }
      if (key.downArrow) {
        setInstalledCursor((c) => Math.min(installedRows.length - 1, c + 1));
        return;
      }
      if (input === ' ' || key.return) {
        const row = installedRows[installedCursor];
        if (!row) return;
        if (row.kind === 'action') {
          openIntegrateExternal();
          return;
        }
        if (row.kind !== 'plugin') return;
        const next = toggleInstalledPlugin(row.record.id);
        const updated = next.installed.find((r) => r.id === row.record.id);
        refreshState(
          next,
          `${updated?.enabled ? 'Enabled' : 'Disabled'} ${row.record.name}.`,
        );
        return;
      }
      if (input.toLowerCase() === 'd' || key.backspace || key.delete) {
        const row = installedRows[installedCursor];
        if (!row) return;
        if (row.kind === 'plugin') {
          const next = uninstallPlugin(row.record.id);
          refreshState(next, `Uninstalled ${row.record.name}.`);
        } else if (row.kind === 'marketplace') {
          const next = removeCustomMarketplace(row.marketplace.id);
          refreshState(next, `Removed custom marketplace "${row.marketplace.name}".`);
        }
      }
    },
    { isActive: true },
  );

  const safeCols = Math.max(52, termCols);
  const rule = '─'.repeat(safeCols);
  const inputMaxW = Math.max(20, safeCols - 24);
  const listWindow = Math.max(5, termRows - 13);

  const browseWinStart = Math.max(
    0,
    Math.min(
      Math.max(0, browseRows.length - listWindow),
      browseCursor - Math.floor(listWindow / 2),
    ),
  );
  const visibleBrowse = browseRows.slice(browseWinStart, browseWinStart + listWindow);

  const installedWinStart = Math.max(
    0,
    Math.min(
      Math.max(0, installedRows.length - listWindow),
      installedCursor - Math.floor(listWindow / 2),
    ),
  );
  const visibleInstalled = installedRows.slice(
    installedWinStart,
    installedWinStart + listWindow,
  );

  // Sub-editor line slicing for mcp.json & inline skill body
  const jsonCursorInfo = getCursorLineCol(mcpJsonEdit.value, mcpJsonEdit.cursor);
  const editorHeight = Math.max(5, termRows - 11);
  const jsonStartLine = Math.max(
    0,
    Math.min(
      Math.max(0, jsonCursorInfo.lines.length - editorHeight),
      jsonCursorInfo.line - Math.floor(editorHeight / 2),
    ),
  );
  const visibleJsonLines = jsonCursorInfo.lines.slice(
    jsonStartLine,
    jsonStartLine + editorHeight,
  );

  const inlineBodyInfo = getCursorLineCol(inlineBodyEdit.value, inlineBodyEdit.cursor);
  const inlineBodyHeight = Math.max(3, termRows - 14);
  const inlineBodyStart = Math.max(
    0,
    Math.min(
      Math.max(0, inlineBodyInfo.lines.length - inlineBodyHeight),
      inlineBodyInfo.line - Math.floor(inlineBodyHeight / 2),
    ),
  );
  const visibleInlineBody = inlineBodyInfo.lines.slice(
    inlineBodyStart,
    inlineBodyStart + inlineBodyHeight,
  );

  const breadcrumb =
    view === 'hub'
      ? `customize · ${section === 'browse' ? 'browse plugins' : 'my plugins'}`
      : `customize · ${view.replace(/-/g, ' ')}`;

  const mcpCount = state.installed.filter((r) => r.kind === 'mcp').length;
  const skillCount = state.installed.filter((r) => r.kind === 'skill').length;
  const bundleCount = state.installed.filter((r) => r.kind === 'bundle').length;
  const mcpStatusByName = useMemo(() => {
    const m = new Map<string, McpServerStatus>();
    for (const st of mcpStatuses) m.set(st.name, st);
    return m;
  }, [mcpStatuses]);

  const focusedDiagnostic = useMemo(() => {
    const row = installedRows[installedCursor];
    if (row && row.kind === 'plugin') {
      for (const sName of row.record.mcpServerNames) {
        const st = mcpStatusByName.get(sName);
        if (st && (st.state === 'auth-error' || st.state === 'error')) return st;
      }
    }
    return mcpStatuses.find((s) => s.state === 'auth-error' || s.state === 'error') ?? null;
  }, [installedCursor, installedRows, mcpStatusByName, mcpStatuses]);

  return (
    <Box flexDirection="column" width={safeCols} height={Math.max(10, termRows - 1)}>
      <HeaderBar rightLabel={breadcrumb} width={safeCols} />

      <Box flexGrow={1} flexDirection="column" paddingX={2} paddingY={1} gap={1} overflow="hidden">
        {view === 'hub' && (
          <Box flexDirection="column" gap={1}>
            {/* Section tabs */}
            <Box justifyContent="space-between" width={safeCols - 4}>
              <Box gap={3}>
                <Text
                  color={section === 'browse' ? THEME.accentBright : THEME.inkMuted}
                  bold={section === 'browse'}
                >
                  {section === 'browse' ? '▎ ◈ Browse plugins' : '  ◈ Browse plugins'}
                </Text>
                <Text
                  color={section === 'installed' ? THEME.accentBright : THEME.inkMuted}
                  bold={section === 'installed'}
                >
                  {section === 'installed'
                    ? `▎ ❖ My plugins (${state.installed.length})`
                    : `  ❖ My plugins (${state.installed.length})`}
                </Text>
              </Box>
              {toast ? (
                <Text color={toast.isError ? THEME.err : THEME.ok}>
                  {truncateText(toast.text, 34)}
                </Text>
              ) : null}
            </Box>

            {section === 'browse' ? (
              <Box flexDirection="column" gap={1}>
                {/* Marketplace + Type + Search strip */}
                <Box justifyContent="space-between" width={safeCols - 4}>
                  <Box gap={2}>
                    <Text color={THEME.inkSecondary}>
                      Mkt:{' '}
                      <Text color={THEME.accent}>
                        {activeMktFilter ? activeMktFilter.name : `All (${marketplaces.length})`}
                      </Text>{' '}
                      <Text color={THEME.inkMuted}>[f]</Text>
                    </Text>
                    <Text color={THEME.inkSecondary}>
                      Type:{' '}
                      <Text color={THEME.accent}>
                        {activeTypeFilter.toUpperCase()}
                      </Text>{' '}
                      <Text color={THEME.inkMuted}>[t]</Text>
                    </Text>
                  </Box>
                  {isSearching ? (
                    <Box>
                      <Text color={THEME.accent}>/ </Text>
                      {renderSingleField(searchEdit, 18, true, { placeholder: 'filter...' })}
                    </Box>
                  ) : (
                    <Text color={THEME.inkMuted}>
                      {searchEdit.value ? `search: "${searchEdit.value}"` : '/ search'}
                    </Text>
                  )}
                </Box>

                <Box flexDirection="column">
                  {browseWinStart > 0 ? (
                    <Text color={THEME.inkMuted}>{`  ▲ ${browseWinStart} more above`}</Text>
                  ) : null}

                  {visibleBrowse.map((row, idx) => {
                    const absIdx = browseWinStart + idx;
                    const focused = absIdx === browseCursor;

                    if (row.kind === 'action') {
                      return (
                        <Box key={row.action} justifyContent="space-between" width={safeCols - 4}>
                          <Box gap={1}>
                            <Text color={focused ? THEME.accent : THEME.inkMuted}>
                              {focused ? '›' : ' '}
                            </Text>
                            <Text color={focused ? THEME.accentBright : THEME.accent} bold={focused}>
                              {row.label}
                            </Text>
                          </Box>
                          <Text color={THEME.inkMuted}>{row.hint}</Text>
                        </Box>
                      );
                    }

                    const { plugin } = row;
                    const badge = KIND_BADGES[plugin.kind];
                    const isInstalled = installedIds.has(plugin.id);
                    const descMax = Math.max(12, safeCols - 4 - 40);

                    return (
                      <Box key={plugin.id} justifyContent="space-between" width={safeCols - 4}>
                        <Box gap={1}>
                          <Text color={focused ? THEME.accent : THEME.inkMuted}>
                            {focused ? '›' : ' '}
                          </Text>
                          <Text color={badge.color}>{badge.glyph}</Text>
                          <Box width={6}>
                            <Text color={badge.color} bold={focused}>
                              {badge.label}
                            </Text>
                          </Box>
                          <Text color={focused ? THEME.accentBright : THEME.inkPrimary} bold={focused}>
                            {plugin.name}
                          </Text>
                          <Text color={THEME.inkMuted}>
                            {`— ${truncateText(plugin.description, descMax)}`}
                          </Text>
                        </Box>
                        <Text color={isInstalled ? THEME.ok : focused ? THEME.accent : THEME.inkMuted}>
                          {isInstalled ? '✓ installed' : focused ? 'Enter' : ''}
                        </Text>
                      </Box>
                    );
                  })}

                  {browseWinStart + visibleBrowse.length < browseRows.length ? (
                    <Text color={THEME.inkMuted}>
                      {`  ▼ ${browseRows.length - (browseWinStart + visibleBrowse.length)} more below`}
                    </Text>
                  ) : null}

                  {catalogPlugins.length === 0 ? (
                    <Box marginTop={1} paddingLeft={2}>
                      <Text color={THEME.inkMuted}>
                        No marketplace plugins loaded. Add a marketplace [m] or use My plugins → Integrate external tools [i].
                      </Text>
                    </Box>
                  ) : null}
                </Box>
              </Box>
            ) : (
              <Box flexDirection="column" gap={1}>
                <Box justifyContent="space-between" width={safeCols - 4}>
                  <Text color={THEME.inkSecondary}>
                    {`MCP: ${mcpCount} · Skills: ${skillCount} · Bundles: ${bundleCount} · Custom Mkts: ${state.customMarketplaces.length}`}
                  </Text>
                  <Text color={THEME.accent}>r: sync · mcp.json [e]</Text>
                </Box>

                <Box flexDirection="column">
                  {installedWinStart > 0 ? (
                    <Text color={THEME.inkMuted}>{`  ▲ ${installedWinStart} more above`}</Text>
                  ) : null}

                  {visibleInstalled.map((row, idx) => {
                    const absIdx = installedWinStart + idx;
                    const focused = absIdx === installedCursor;

                    if (row.kind === 'action') {
                      return (
                        <Box key={row.action} justifyContent="space-between" width={safeCols - 4}>
                          <Box gap={1}>
                            <Text color={focused ? THEME.accent : THEME.inkMuted}>
                              {focused ? '›' : ' '}
                            </Text>
                            <Text color={focused ? THEME.accentBright : THEME.accent} bold={focused}>
                              {row.label}
                            </Text>
                          </Box>
                          <Text color={THEME.inkMuted}>
                            {truncateText(row.hint, Math.max(18, safeCols - 38))}
                          </Text>
                        </Box>
                      );
                    }

                    if (row.kind === 'marketplace') {
                      return (
                        <Box key={row.marketplace.id} justifyContent="space-between" width={safeCols - 4}>
                          <Box gap={1}>
                            <Text color={focused ? THEME.accent : THEME.inkMuted}>
                              {focused ? '›' : ' '}
                            </Text>
                            <Text color="#38BDF8">⇄</Text>
                            <Text color={focused ? THEME.accentBright : THEME.inkPrimary} bold={focused}>
                              {row.marketplace.name}
                            </Text>
                            <Text color={THEME.inkMuted}>
                              {`(${row.marketplace.plugins.length} plugins · ${truncateText(row.marketplace.source, 28)})`}
                            </Text>
                          </Box>
                          <Text color={THEME.inkMuted}>marketplace</Text>
                        </Box>
                      );
                    }

                    const rec = row.record;
                    const badge = KIND_BADGES[rec.kind];
                    const descMax = Math.max(10, safeCols - 4 - 46);
                    const mcpHealth = rec.mcpServerNames
                      .map((n) => mcpStatusByName.get(n))
                      .filter((x): x is McpServerStatus => Boolean(x));
                    const errSt = mcpHealth.find((s) => s.state === 'auth-error' || s.state === 'error');
                    const connTools = mcpHealth.reduce(
                      (acc, s) => acc + (s.state === 'connected' ? s.toolCount : 0),
                      0,
                    );
                    const statusLabel = errSt
                      ? errSt.state === 'auth-error'
                        ? '⚠ auth error'
                        : '✗ error'
                      : mcpHealth.some((s) => s.state === 'connected')
                        ? `● ${connTools} tool${connTools === 1 ? '' : 's'}`
                        : rec.sourceLabel;
                    const statusColor = errSt
                      ? THEME.err
                      : mcpHealth.some((s) => s.state === 'connected')
                        ? THEME.ok
                        : rec.enabled
                          ? THEME.inkSecondary
                          : THEME.inkMuted;

                    return (
                      <Box key={rec.id} justifyContent="space-between" width={safeCols - 4}>
                        <Box gap={1}>
                          <Text color={focused ? THEME.accent : THEME.inkMuted}>
                            {focused ? '›' : ' '}
                          </Text>
                          <Text color={rec.enabled ? THEME.ok : THEME.inkMuted}>
                            {rec.enabled ? '●' : '○'}
                          </Text>
                          <Text color={badge.color}>{badge.glyph}</Text>
                          <Text color={focused ? THEME.accentBright : THEME.inkPrimary} bold={focused}>
                            {rec.name}
                          </Text>
                          <Text color={THEME.inkMuted}>
                            {`— ${truncateText(rec.description, descMax)}`}
                          </Text>
                        </Box>
                        <Text color={statusColor}>{statusLabel}</Text>
                      </Box>
                    );
                  })}

                  {installedWinStart + visibleInstalled.length < installedRows.length ? (
                    <Text color={THEME.inkMuted}>
                      {`  ▼ ${installedRows.length - (installedWinStart + visibleInstalled.length)} more below`}
                    </Text>
                  ) : null}
                </Box>

                {focusedDiagnostic ? (
                  <Box
                    flexDirection="column"
                    borderStyle="single"
                    borderColor={focusedDiagnostic.state === 'auth-error' ? THEME.err : THEME.warn}
                    paddingX={1}
                    width={safeCols - 4}
                  >
                    <Text color={focusedDiagnostic.state === 'auth-error' ? THEME.err : THEME.warn} bold>
                      {truncateText(
                        `⚠ ${focusedDiagnostic.errorTitle ?? focusedDiagnostic.name}`,
                        safeCols - 8,
                      )}
                    </Text>
                    {focusedDiagnostic.errorHint ? (
                      <Text color={THEME.inkSecondary}>
                        {truncateText(`Fix: ${focusedDiagnostic.errorHint}`, safeCols - 8)}
                      </Text>
                    ) : null}
                  </Box>
                ) : null}
              </Box>
            )}
          </Box>
        )}

        {view === 'integrate-external' && (
          <Box flexDirection="column" gap={1}>
            <Box flexDirection="column">
              <Text color={THEME.inkPrimary} bold>
                Integrate External Ecosystem Tools
              </Text>
              <Text color={THEME.inkSecondary}>
                Discovered dynamically from Claude Code, Codex, Cursor, Gemini, OpenCode & workspace:
              </Text>
            </Box>

            {extItems.length === 0 ? (
              <Text color={THEME.inkMuted}>
                No external plugins, skills, or MCP servers found on this machine.
              </Text>
            ) : (
              <Box flexDirection="column">
                {(() => {
                  const extWin = Math.max(5, termRows - 12);
                  const extStart = Math.max(
                    0,
                    Math.min(Math.max(0, extItems.length - extWin), extCursor - Math.floor(extWin / 2)),
                  );
                  return extItems.slice(extStart, extStart + extWin).map((item, idx) => {
                    const absIdx = extStart + idx;
                    const focused = absIdx === extCursor;
                    const checked = extSelectedIds.has(item.id);
                    const badge = KIND_BADGES[item.kind];
                    const descMax = Math.max(10, safeCols - 46);
                    return (
                      <Box key={item.id} justifyContent="space-between" width={safeCols - 4}>
                        <Box gap={1}>
                          <Text color={focused ? THEME.accent : THEME.inkMuted}>
                            {focused ? '›' : ' '}
                          </Text>
                          <Text color={checked ? THEME.ok : THEME.inkMuted}>
                            {checked ? '[✓]' : '[ ]'}
                          </Text>
                          <Text color={badge.color}>{badge.label}</Text>
                          <Text color={focused ? THEME.accentBright : THEME.inkPrimary} bold={focused}>
                            {item.name}
                          </Text>
                          <Text color={THEME.inkMuted}>
                            {`— ${truncateText(item.description, descMax)}`}
                          </Text>
                        </Box>
                        <Text color={item.alreadyIntegrated ? THEME.ok : THEME.inkSecondary}>
                          {item.alreadyIntegrated ? `${item.sourceLabel} ✓` : item.sourceLabel}
                        </Text>
                      </Box>
                    );
                  });
                })()}
              </Box>
            )}

            {toast ? (
              <Text color={toast.isError ? THEME.err : THEME.ok}>{toast.text}</Text>
            ) : null}
          </Box>
        )}

        {view === 'add-marketplace' && (
          <Box flexDirection="column" gap={1}>
            <Box flexDirection="column">
              <Text color={THEME.inkPrimary} bold>
                Add Custom Plugin Marketplace
              </Text>
              <Text color={THEME.inkSecondary}>
                Enter an HTTP(S) manifest URL or a local JSON file path containing plugins/MCPs/skills.
              </Text>
            </Box>

            {mktLoading ? (
              <Box gap={1}>
                <Spinner />
                <Text color={THEME.inkPrimary}>
                  Loading marketplace from {mktSourceEdit.value}...
                </Text>
              </Box>
            ) : (
              <Box flexDirection="column">
                <Box>
                  <Text color={mktFieldIdx === 0 ? THEME.accent : THEME.inkMuted}>
                    {mktFieldIdx === 0 ? '▎ ' : '  '}
                  </Text>
                  <Box width={16}>
                    <Text color={mktFieldIdx === 0 ? THEME.accent : THEME.inkSecondary}>
                      Name
                    </Text>
                  </Box>
                  {renderSingleField(mktNameEdit, inputMaxW, mktFieldIdx === 0, {
                    placeholder: 'optional display name',
                  })}
                </Box>
                <Box>
                  <Text color={mktFieldIdx === 1 ? THEME.accent : THEME.inkMuted}>
                    {mktFieldIdx === 1 ? '▎ ' : '  '}
                  </Text>
                  <Box width={16}>
                    <Text color={mktFieldIdx === 1 ? THEME.accent : THEME.inkSecondary}>
                      URL / Path
                    </Text>
                  </Box>
                  {renderSingleField(mktSourceEdit, inputMaxW, mktFieldIdx === 1, {
                    placeholder: 'https://.../marketplace.json or ./plugins.json',
                  })}
                </Box>
              </Box>
            )}

            {toast ? (
              <Text color={toast.isError ? THEME.err : THEME.ok}>{toast.text}</Text>
            ) : null}
          </Box>
        )}

        {view === 'upload-skill-menu' && (
          <Box flexDirection="column" gap={1}>
            <Box flexDirection="column">
              <Text color={THEME.inkPrimary} bold>
                Upload Custom Skill
              </Text>
              <Text color={THEME.inkSecondary}>
                Accepts any SKILL.md / Markdown skill file, folder, or inline instructions.
              </Text>
            </Box>

            <Box flexDirection="column">
              <Box gap={1}>
                <Text color={skillMenuCursor === 0 ? THEME.accent : THEME.inkMuted}>
                  {skillMenuCursor === 0 ? '›' : ' '}
                </Text>
                <Text color="#67E8F9">✦</Text>
                <Text color={skillMenuCursor === 0 ? THEME.accentBright : THEME.inkPrimary} bold={skillMenuCursor === 0}>
                  Import from local .md file or skill folder
                </Text>
              </Box>
              <Box gap={1}>
                <Text color={skillMenuCursor === 1 ? THEME.accent : THEME.inkMuted}>
                  {skillMenuCursor === 1 ? '›' : ' '}
                </Text>
                <Text color="#67E8F9">◈</Text>
                <Text color={skillMenuCursor === 1 ? THEME.accentBright : THEME.inkPrimary} bold={skillMenuCursor === 1}>
                  Create skill inline (paste instructions in terminal)
                </Text>
              </Box>
            </Box>
          </Box>
        )}

        {view === 'upload-skill-path' && (
          <Box flexDirection="column" gap={1}>
            <Box justifyContent="space-between" width={safeCols - 4}>
              <Text color={THEME.inkPrimary} bold>
                Import Skill File or Folder
              </Text>
              <Text color={skillPathCheck.exists ? THEME.ok : THEME.inkMuted}>
                {skillPathCheck.detail}
              </Text>
            </Box>
            <Text color={THEME.inkSecondary}>
              Enter path to any .md file or skill directory (installed into ~/.orthogonalis/skills/).
            </Text>
            <Box>
              <Text color={THEME.accent}>▎ Path › </Text>
              {renderSingleField(skillPathEdit, inputMaxW, true, {
                placeholder: 'C:\\path\\to\\my-skill.md or ./skills/my-skill',
              })}
            </Box>
            {toast ? (
              <Text color={toast.isError ? THEME.err : THEME.ok}>{toast.text}</Text>
            ) : null}
          </Box>
        )}

        {view === 'upload-skill-inline' && (
          <Box flexDirection="column" gap={1}>
            <Text color={THEME.inkPrimary} bold>
              Create Custom Skill Inline
            </Text>
            <Box flexDirection="column">
              <Box>
                <Text color={inlineFieldIdx === 0 ? THEME.accent : THEME.inkMuted}>
                  {inlineFieldIdx === 0 ? '▎ ' : '  '}
                </Text>
                <Box width={14}>
                  <Text color={inlineFieldIdx === 0 ? THEME.accent : THEME.inkSecondary}>
                    Name
                  </Text>
                </Box>
                {renderSingleField(inlineNameEdit, inputMaxW, inlineFieldIdx === 0, {
                  placeholder: 'e.g. api-auditor',
                })}
              </Box>
              <Box>
                <Text color={inlineFieldIdx === 1 ? THEME.accent : THEME.inkMuted}>
                  {inlineFieldIdx === 1 ? '▎ ' : '  '}
                </Text>
                <Box width={14}>
                  <Text color={inlineFieldIdx === 1 ? THEME.accent : THEME.inkSecondary}>
                    Description
                  </Text>
                </Box>
                {renderSingleField(inlineDescEdit, inputMaxW, inlineFieldIdx === 1, {
                  placeholder: 'short description for / menu',
                })}
              </Box>
            </Box>

            <Box flexDirection="column">
              <Text color={inlineFieldIdx === 2 ? THEME.accent : THEME.inkSecondary}>
                {inlineFieldIdx === 2 ? '▎ Instructions (paste or type, Ctrl+S to save):' : '  Instructions:'}
              </Text>
              {visibleInlineBody.map((lineText, idx) => {
                const absLine = inlineBodyStart + idx;
                const isCurLine = inlineFieldIdx === 2 && absLine === inlineBodyInfo.line;
                const num = String(absLine + 1).padStart(2, ' ');
                const maxLineW = Math.max(20, safeCols - 10);
                if (!isCurLine) {
                  return (
                    <Box key={absLine} gap={1}>
                      <Text color={THEME.inkMuted}>{num}</Text>
                      <Text color={THEME.inkSecondary}>{lineText.slice(0, maxLineW)}</Text>
                    </Box>
                  );
                }
                const col = inlineBodyInfo.col;
                const visStart = col > maxLineW - 1 ? col - (maxLineW - 1) : 0;
                const vis = lineText.slice(visStart, visStart + maxLineW);
                const relCol = Math.max(0, col - visStart);
                return (
                  <Box key={absLine} gap={1}>
                    <Text color={THEME.accent}>{num}</Text>
                    <Box>
                      <Text color={THEME.inkPrimary}>{vis.slice(0, relCol)}</Text>
                      <Text inverse color={THEME.accent}>
                        {vis[relCol] ?? ' '}
                      </Text>
                      <Text color={THEME.inkPrimary}>{vis.slice(relCol + 1)}</Text>
                    </Box>
                  </Box>
                );
              })}
            </Box>

            {toast ? (
              <Text color={toast.isError ? THEME.err : THEME.ok}>{toast.text}</Text>
            ) : null}
          </Box>
        )}

        {view === 'upload-mcp-menu' && (
          <Box flexDirection="column" gap={1}>
            <Box flexDirection="column">
              <Text color={THEME.inkPrimary} bold>
                Upload or Configure Custom MCP Server
              </Text>
              <Text color={THEME.inkSecondary}>
                Choose direct mcp.json editing or a structured stdio / Streamable HTTP form.
              </Text>
            </Box>

            <Box flexDirection="column">
              {[
                {
                  icon: '◫',
                  label: 'Edit mcp.json directly in terminal',
                  hint: 'copy & paste JSON directly',
                },
                {
                  icon: '▸',
                  label: 'Add stdio MCP server',
                  hint: 'command, args & env vars',
                },
                {
                  icon: '⇄',
                  label: 'Add Streamable HTTP MCP server',
                  hint: 'endpoint URL, bearer token & headers',
                },
              ].map((opt, idx) => {
                const focused = idx === mcpMenuCursor;
                return (
                  <Box key={opt.label} gap={1}>
                    <Text color={focused ? THEME.accent : THEME.inkMuted}>
                      {focused ? '›' : ' '}
                    </Text>
                    <Text color="#38BDF8">{opt.icon}</Text>
                    <Text color={focused ? THEME.accentBright : THEME.inkPrimary} bold={focused}>
                      {opt.label}
                    </Text>
                    <Text color={THEME.inkMuted}>— {opt.hint}</Text>
                  </Box>
                );
              })}
            </Box>
          </Box>
        )}

        {view === 'mcp-json-editor' && (
          <Box flexDirection="column" gap={1}>
            <Box justifyContent="space-between" width={safeCols - 4}>
              <Text color={THEME.inkPrimary} bold>
                {`mcp.json (${getMcpJsonPath()})`}
              </Text>
              <Text color={mcpJsonValidation.valid ? THEME.ok : THEME.err}>
                {mcpJsonValidation.valid
                  ? `✓ valid (${Object.keys(mcpJsonValidation.doc.mcpServers).length} servers)`
                  : `✗ ${truncateText(mcpJsonValidation.error, 30)}`}
              </Text>
            </Box>

            <Box flexDirection="column">
              {visibleJsonLines.map((lineText, idx) => {
                const absLine = jsonStartLine + idx;
                const isCurLine = absLine === jsonCursorInfo.line;
                const num = String(absLine + 1).padStart(3, ' ');
                const maxLineW = Math.max(20, safeCols - 10);
                if (!isCurLine) {
                  return (
                    <Box key={absLine} gap={1}>
                      <Text color={THEME.inkMuted}>{num}</Text>
                      <Text color={THEME.inkSecondary}>{lineText.slice(0, maxLineW)}</Text>
                    </Box>
                  );
                }
                const col = jsonCursorInfo.col;
                const visStart = col > maxLineW - 1 ? col - (maxLineW - 1) : 0;
                const vis = lineText.slice(visStart, visStart + maxLineW);
                const relCol = Math.max(0, col - visStart);
                return (
                  <Box key={absLine} gap={1}>
                    <Text color={THEME.accent}>{num}</Text>
                    <Box>
                      <Text color={THEME.inkPrimary}>{vis.slice(0, relCol)}</Text>
                      <Text inverse color={THEME.accent}>
                        {vis[relCol] ?? ' '}
                      </Text>
                      <Text color={THEME.inkPrimary}>{vis.slice(relCol + 1)}</Text>
                    </Box>
                  </Box>
                );
              })}
            </Box>

            {toast ? (
              <Text color={toast.isError ? THEME.err : THEME.ok}>{toast.text}</Text>
            ) : null}
          </Box>
        )}

        {view === 'mcp-stdio-form' && (
          <Box flexDirection="column" gap={1}>
            <Box flexDirection="column">
              <Text color={THEME.inkPrimary} bold>
                Add stdio MCP Server
              </Text>
              <Text color={THEME.inkSecondary}>
                Configure command, arguments, and optional environment variables (saved to mcp.json).
              </Text>
            </Box>

            <Box flexDirection="column">
              {[
                { label: 'Server Name', edit: stdioNameEdit, ph: 'e.g. my-local-mcp' },
                { label: 'Command', edit: stdioCmdEdit, ph: 'e.g. npx or uvx or python' },
                { label: 'Args', edit: stdioArgsEdit, ph: 'e.g. -y @scope/mcp-server --port 3000' },
                { label: 'Env Vars', edit: stdioEnvEdit, ph: 'optional: API_KEY=xyz, MODE=prod' },
              ].map((f, idx) => (
                <Box key={f.label}>
                  <Text color={stdioFieldIdx === idx ? THEME.accent : THEME.inkMuted}>
                    {stdioFieldIdx === idx ? '▎ ' : '  '}
                  </Text>
                  <Box width={15}>
                    <Text color={stdioFieldIdx === idx ? THEME.accent : THEME.inkSecondary}>
                      {f.label}
                    </Text>
                  </Box>
                  {renderSingleField(f.edit, inputMaxW, stdioFieldIdx === idx, {
                    placeholder: f.ph,
                  })}
                </Box>
              ))}
            </Box>

            {toast ? (
              <Text color={toast.isError ? THEME.err : THEME.ok}>{toast.text}</Text>
            ) : null}
          </Box>
        )}

        {view === 'mcp-http-form' && (
          <Box flexDirection="column" gap={1}>
            <Box flexDirection="column">
              <Text color={THEME.inkPrimary} bold>
                Add Streamable HTTP MCP Server
              </Text>
              <Text color={THEME.inkSecondary}>
                Configure remote Streamable HTTP endpoint URL, bearer token, and custom headers.
              </Text>
            </Box>

            <Box flexDirection="column">
              {[
                { label: 'Server Name', edit: httpNameEdit, ph: 'e.g. context7', masked: false },
                { label: 'Endpoint URL', edit: httpUrlEdit, ph: 'https://mcp.example.com/mcp', masked: false },
                { label: 'Bearer Token', edit: httpTokenEdit, ph: 'optional (Ctrl+R show/hide)', masked: !showHttpToken },
                { label: 'Headers', edit: httpHeadersEdit, ph: 'optional: X-Workspace=main, X-Env=dev', masked: false },
              ].map((f, idx) => (
                <Box key={f.label}>
                  <Text color={httpFieldIdx === idx ? THEME.accent : THEME.inkMuted}>
                    {httpFieldIdx === idx ? '▎ ' : '  '}
                  </Text>
                  <Box width={15}>
                    <Text color={httpFieldIdx === idx ? THEME.accent : THEME.inkSecondary}>
                      {f.label}
                    </Text>
                  </Box>
                  {renderSingleField(f.edit, inputMaxW, httpFieldIdx === idx, {
                    masked: f.masked,
                    placeholder: f.ph,
                  })}
                </Box>
              ))}
            </Box>

            {toast ? (
              <Text color={toast.isError ? THEME.err : THEME.ok}>{toast.text}</Text>
            ) : null}
          </Box>
        )}
      </Box>

      <Text color={THEME.inkSubtle}>{rule}</Text>
      <Box justifyContent="space-between" width={safeCols} paddingX={1}>
        <Text color={THEME.inkMuted}>
          {view === 'hub'
            ? section === 'browse'
              ? isSearching
                ? 'Type to filter · Enter/Esc: done'
                : 'Tab: My plugins · Enter: install · f: mkt · t: type · Esc: close'
              : 'Tab: Browse · i: integrate · r: sync · Space: toggle · d: remove'
            : view === 'mcp-json-editor'
              ? 'Paste/edit JSON · Ctrl+K: clear · Ctrl+S: save & sync · Esc: cancel'
              : view === 'upload-skill-inline'
                ? 'Tab/↓: next field · Ctrl+P: prev field · Ctrl+S: save skill · Esc: back'
                : view === 'integrate-external'
                ? 'Space: toggle · a: all · Enter: integrate · Esc: back'
              : view === 'mcp-stdio-form' || view === 'mcp-http-form'
                  ? '↑/↓ or Tab: field · Enter: save MCP · Esc: back'
                  : view === 'add-marketplace'
                    ? 'Tab: switch field · Enter: fetch & add · Esc: back'
                    : '↑/↓: choose · Enter: continue · Esc: back'}
        </Text>
        <Text color={THEME.inkSecondary}>/customize</Text>
      </Box>
    </Box>
  );
};
