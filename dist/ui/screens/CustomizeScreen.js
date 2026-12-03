import { jsx as _jsx, jsxs as _jsxs } from "react/jsx-runtime";
import fs from 'node:fs';
import path from 'node:path';
import { useEffect, useMemo, useState } from 'react';
import { Box, Text, useInput } from 'ink';
import { fetchAndAddCustomMarketplace, getAllMarketplaces, getMcpJsonPath, installCustomSkillFromPath, installCustomSkillInline, installMarketplacePlugin, loadCustomizations, parseAndSaveRawMcpJson, parseKeyValuePairs, readRawMcpJsonText, removeCustomMarketplace, splitCommandArgs, toggleInstalledPlugin, uninstallPlugin, upsertMcpServer, validateMcpJsonText, } from '../../core/customize.js';
import { discoverExternalIntegrations, integrateExternalItems, } from '../../core/externalDiscovery.js';
import { expandTilde } from '../../core/workspace.js';
import { HeaderBar } from '../components/HeaderBar.js';
import { applyMultilineKey, getCursorLineCol, } from '../components/multilineEdit.js';
import { Spinner } from '../components/Spinner.js';
import { applyTextKey, EMPTY_TEXT_STATE } from '../components/textEdit.js';
import { THEME } from '../theme.js';
const KIND_BADGES = {
    mcp: { glyph: '⬡', label: 'MCP', color: '#38BDF8' },
    skill: { glyph: '✦', label: 'SKILL', color: '#67E8F9' },
    bundle: { glyph: '◈', label: 'BUNDLE', color: '#A5B4FC' },
};
const TYPE_FILTERS = ['all', 'mcp', 'skill', 'bundle'];
function truncateText(text, maxLen) {
    if (maxLen <= 0)
        return '';
    if (text.length <= maxLen)
        return text;
    if (maxLen <= 1)
        return text.slice(0, maxLen);
    return text.slice(0, maxLen - 1) + '…';
}
function renderSingleField(edit, maxWidth, focused, options = {}) {
    const { masked = false, placeholder = '' } = options;
    const displayRaw = masked ? '•'.repeat(edit.value.length) : edit.value;
    if (!focused) {
        if (!displayRaw)
            return _jsx(Text, { color: THEME.inkMuted, children: placeholder });
        const clipped = displayRaw.length > maxWidth ? '…' + displayRaw.slice(-(maxWidth - 1)) : displayRaw;
        return _jsx(Text, { color: THEME.inkSecondary, children: clipped });
    }
    if (displayRaw.length === 0) {
        return (_jsxs(Box, { children: [_jsx(Text, { inverse: true, color: THEME.accent, children: ' ' }), _jsx(Text, { color: THEME.inkMuted, children: placeholder.slice(0, Math.max(8, maxWidth - 1)) })] }));
    }
    const visibleStart = displayRaw.length > maxWidth ? displayRaw.length - maxWidth : 0;
    const visible = displayRaw.slice(visibleStart);
    const relCursor = Math.max(0, Math.min(visible.length, edit.cursor - visibleStart));
    return (_jsxs(Box, { children: [_jsx(Text, { color: THEME.inkPrimary, children: visible.slice(0, relCursor) }), _jsx(Text, { inverse: true, color: THEME.accent, children: visible[relCursor] ?? ' ' }), _jsx(Text, { color: THEME.inkPrimary, children: visible.slice(relCursor + 1) })] }));
}
export const CustomizeScreen = ({ workspaceCwd, mcpStatuses = [], onRefreshMcp, termCols, termRows, onChanged, onClose, }) => {
    const [state, setState] = useState(() => loadCustomizations());
    const [section, setSection] = useState('browse');
    const [view, setView] = useState('hub');
    const [toast, setToast] = useState(null);
    // Browse filters & cursors
    const [mktFilterIdx, setMktFilterIdx] = useState(0);
    const [typeFilterIdx, setTypeFilterIdx] = useState(0);
    const [searchEdit, setSearchEdit] = useState(EMPTY_TEXT_STATE);
    const [isSearching, setIsSearching] = useState(false);
    const [browseCursor, setBrowseCursor] = useState(0);
    const [installedCursor, setInstalledCursor] = useState(0);
    // Sub-menus & external integration
    const [skillMenuCursor, setSkillMenuCursor] = useState(0);
    const [mcpMenuCursor, setMcpMenuCursor] = useState(0);
    const [extItems, setExtItems] = useState([]);
    const [extSelectedIds, setExtSelectedIds] = useState(new Set());
    const [extCursor, setExtCursor] = useState(0);
    // Add custom marketplace
    const [mktFieldIdx, setMktFieldIdx] = useState(0);
    const [mktNameEdit, setMktNameEdit] = useState(EMPTY_TEXT_STATE);
    const [mktSourceEdit, setMktSourceEdit] = useState(EMPTY_TEXT_STATE);
    const [mktLoading, setMktLoading] = useState(false);
    // Upload skill from path
    const [skillPathEdit, setSkillPathEdit] = useState(EMPTY_TEXT_STATE);
    // Upload skill inline
    const [inlineFieldIdx, setInlineFieldIdx] = useState(0);
    const [inlineNameEdit, setInlineNameEdit] = useState(EMPTY_TEXT_STATE);
    const [inlineDescEdit, setInlineDescEdit] = useState(EMPTY_TEXT_STATE);
    const [inlineBodyEdit, setInlineBodyEdit] = useState({
        value: '',
        cursor: 0,
    });
    // Direct mcp.json editor
    const [mcpJsonEdit, setMcpJsonEdit] = useState(() => {
        const raw = readRawMcpJsonText();
        return { value: raw, cursor: raw.length };
    });
    // Stdio MCP form
    const [stdioFieldIdx, setStdioFieldIdx] = useState(0);
    const [stdioNameEdit, setStdioNameEdit] = useState(EMPTY_TEXT_STATE);
    const [stdioCmdEdit, setStdioCmdEdit] = useState(EMPTY_TEXT_STATE);
    const [stdioArgsEdit, setStdioArgsEdit] = useState(EMPTY_TEXT_STATE);
    const [stdioEnvEdit, setStdioEnvEdit] = useState(EMPTY_TEXT_STATE);
    // Streamable HTTP MCP form
    const [httpFieldIdx, setHttpFieldIdx] = useState(0);
    const [httpNameEdit, setHttpNameEdit] = useState(EMPTY_TEXT_STATE);
    const [httpUrlEdit, setHttpUrlEdit] = useState(EMPTY_TEXT_STATE);
    const [httpTokenEdit, setHttpTokenEdit] = useState(EMPTY_TEXT_STATE);
    const [httpHeadersEdit, setHttpHeadersEdit] = useState(EMPTY_TEXT_STATE);
    const [showHttpToken, setShowHttpToken] = useState(false);
    const marketplaces = useMemo(() => getAllMarketplaces(state), [state]);
    const activeMktFilter = mktFilterIdx === 0 ? null : marketplaces[mktFilterIdx - 1] ?? null;
    const activeTypeFilter = TYPE_FILTERS[typeFilterIdx] ?? 'all';
    const installedIds = useMemo(() => new Set(state.installed.map((r) => r.id)), [state.installed]);
    const catalogPlugins = useMemo(() => {
        const q = searchEdit.value.trim().toLowerCase();
        const list = [];
        for (const mkt of marketplaces) {
            if (activeMktFilter && mkt.id !== activeMktFilter.id)
                continue;
            for (const p of mkt.plugins) {
                if (activeTypeFilter !== 'all' && p.kind !== activeTypeFilter)
                    continue;
                if (q &&
                    !p.name.toLowerCase().includes(q) &&
                    !p.description.toLowerCase().includes(q) &&
                    !p.marketplaceName.toLowerCase().includes(q)) {
                    continue;
                }
                list.push(p);
            }
        }
        return list;
    }, [activeMktFilter, activeTypeFilter, marketplaces, searchEdit.value]);
    const browseRows = useMemo(() => {
        const actions = [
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
        return [...actions, ...catalogPlugins.map((p) => ({ kind: 'plugin', plugin: p }))];
    }, [catalogPlugins]);
    const installedRows = useMemo(() => {
        return [
            {
                kind: 'action',
                action: 'integrate',
                label: '+ Integrate external tools',
                hint: 'Claude Code, Codex, Cursor, Gemini, OpenCode [i]',
            },
            ...state.installed.map((r) => ({ kind: 'plugin', record: r })),
            ...state.customMarketplaces.map((m) => ({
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
        setExtSelectedIds(new Set(found.filter((item) => !item.alreadyIntegrated).map((item) => item.id)));
        setExtCursor(0);
        setView('integrate-external');
    };
    const refreshState = (next, message) => {
        setState(next);
        setToast({ text: message });
        onChanged();
    };
    const mcpJsonValidation = useMemo(() => validateMcpJsonText(mcpJsonEdit.value), [mcpJsonEdit.value]);
    const skillPathCheck = useMemo(() => {
        const raw = skillPathEdit.value.trim();
        if (!raw)
            return { exists: false, detail: 'enter file or folder path' };
        try {
            const resolved = path.resolve(expandTilde(raw));
            if (!fs.existsSync(resolved))
                return { exists: false, detail: 'not found' };
            const st = fs.statSync(resolved);
            if (st.isDirectory())
                return { exists: true, detail: 'folder found' };
            return { exists: true, detail: 'file found' };
        }
        catch {
            return { exists: false, detail: 'invalid path' };
        }
    }, [skillPathEdit.value]);
    useInput((input, key) => {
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
                if (!cur)
                    return;
                setExtSelectedIds((prev) => {
                    const next = new Set(prev);
                    if (next.has(cur.id))
                        next.delete(cur.id);
                    else
                        next.add(cur.id);
                    return next;
                });
                return;
            }
            if (input.toLowerCase() === 'a') {
                setExtSelectedIds((prev) => prev.size === extItems.length
                    ? new Set()
                    : new Set(extItems.map((it) => it.id)));
                return;
            }
            if (key.return) {
                const chosen = extItems.filter((it) => extSelectedIds.has(it.id));
                if (chosen.length === 0) {
                    setToast({ text: 'Select at least one integration with Space or a.', isError: true });
                    return;
                }
                const res = integrateExternalItems(chosen);
                refreshState(res.state, `Integrated ${res.integratedCount} (${res.mcpCount} MCP, ${res.skillCount} skill).`);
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
                    refreshState(next, `Added marketplace "${marketplace.name}" (${marketplace.plugins.length} plugins).`);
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
                if (next !== null)
                    setMktNameEdit(next);
            }
            else {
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
                }
                else {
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
                }
                catch (err) {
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
                }
                catch (err) {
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
                    if (next !== null)
                        setInlineNameEdit(next);
                }
                else {
                    const next = applyTextKey(inlineDescEdit, input, key);
                    if (next !== null)
                        setInlineDescEdit(next);
                }
                return;
            }
            if (key.ctrl && input.toLowerCase() === 'p') {
                setInlineFieldIdx(1);
                return;
            }
            const nextBody = applyMultilineKey(inlineBodyEdit, input, key);
            if (nextBody !== null)
                setInlineBodyEdit(nextBody);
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
                }
                else if (mcpMenuCursor === 1) {
                    setStdioFieldIdx(0);
                    setStdioNameEdit(EMPTY_TEXT_STATE);
                    setStdioCmdEdit(EMPTY_TEXT_STATE);
                    setStdioArgsEdit(EMPTY_TEXT_STATE);
                    setStdioEnvEdit(EMPTY_TEXT_STATE);
                    setView('mcp-stdio-form');
                }
                else {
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
                }
                catch (err) {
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
                const next = upsertMcpServer(stdioNameEdit.value, {
                    command: stdioCmdEdit.value.trim(),
                    ...(args.length > 0 ? { args } : {}),
                    ...(Object.keys(env).length > 0 ? { env } : {}),
                }, 'Custom stdio MCP');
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
                const next = upsertMcpServer(httpNameEdit.value, {
                    transport: 'streamable-http',
                    url: httpUrlEdit.value.trim(),
                    ...(Object.keys(headers).length > 0 ? { headers } : {}),
                }, 'Streamable HTTP MCP');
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
                setToast(errs.length > 0
                    ? { text: `${conn.length} connected, ${errs.length} need attention`, isError: true }
                    : { text: `Synced ${conn.length} MCP server${conn.length === 1 ? '' : 's'}.` });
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
                if (!row)
                    return;
                if (row.kind === 'action') {
                    if (row.action === 'marketplace')
                        openAddMarketplace();
                    else if (row.action === 'skill')
                        openUploadSkill();
                    else
                        openUploadMcp();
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
            if (!row)
                return;
            if (row.kind === 'action') {
                openIntegrateExternal();
                return;
            }
            if (row.kind !== 'plugin')
                return;
            const next = toggleInstalledPlugin(row.record.id);
            const updated = next.installed.find((r) => r.id === row.record.id);
            refreshState(next, `${updated?.enabled ? 'Enabled' : 'Disabled'} ${row.record.name}.`);
            return;
        }
        if (input.toLowerCase() === 'd' || key.backspace || key.delete) {
            const row = installedRows[installedCursor];
            if (!row)
                return;
            if (row.kind === 'plugin') {
                const next = uninstallPlugin(row.record.id);
                refreshState(next, `Uninstalled ${row.record.name}.`);
            }
            else if (row.kind === 'marketplace') {
                const next = removeCustomMarketplace(row.marketplace.id);
                refreshState(next, `Removed custom marketplace "${row.marketplace.name}".`);
            }
        }
    }, { isActive: true });
    const safeCols = Math.max(52, termCols);
    const rule = '─'.repeat(safeCols);
    const inputMaxW = Math.max(20, safeCols - 24);
    const listWindow = Math.max(5, termRows - 13);
    const browseWinStart = Math.max(0, Math.min(Math.max(0, browseRows.length - listWindow), browseCursor - Math.floor(listWindow / 2)));
    const visibleBrowse = browseRows.slice(browseWinStart, browseWinStart + listWindow);
    const installedWinStart = Math.max(0, Math.min(Math.max(0, installedRows.length - listWindow), installedCursor - Math.floor(listWindow / 2)));
    const visibleInstalled = installedRows.slice(installedWinStart, installedWinStart + listWindow);
    // Sub-editor line slicing for mcp.json & inline skill body
    const jsonCursorInfo = getCursorLineCol(mcpJsonEdit.value, mcpJsonEdit.cursor);
    const editorHeight = Math.max(5, termRows - 11);
    const jsonStartLine = Math.max(0, Math.min(Math.max(0, jsonCursorInfo.lines.length - editorHeight), jsonCursorInfo.line - Math.floor(editorHeight / 2)));
    const visibleJsonLines = jsonCursorInfo.lines.slice(jsonStartLine, jsonStartLine + editorHeight);
    const inlineBodyInfo = getCursorLineCol(inlineBodyEdit.value, inlineBodyEdit.cursor);
    const inlineBodyHeight = Math.max(3, termRows - 14);
    const inlineBodyStart = Math.max(0, Math.min(Math.max(0, inlineBodyInfo.lines.length - inlineBodyHeight), inlineBodyInfo.line - Math.floor(inlineBodyHeight / 2)));
    const visibleInlineBody = inlineBodyInfo.lines.slice(inlineBodyStart, inlineBodyStart + inlineBodyHeight);
    const breadcrumb = view === 'hub'
        ? `customize · ${section === 'browse' ? 'browse plugins' : 'my plugins'}`
        : `customize · ${view.replace(/-/g, ' ')}`;
    const mcpCount = state.installed.filter((r) => r.kind === 'mcp').length;
    const skillCount = state.installed.filter((r) => r.kind === 'skill').length;
    const bundleCount = state.installed.filter((r) => r.kind === 'bundle').length;
    const mcpStatusByName = useMemo(() => {
        const m = new Map();
        for (const st of mcpStatuses)
            m.set(st.name, st);
        return m;
    }, [mcpStatuses]);
    const focusedDiagnostic = useMemo(() => {
        const row = installedRows[installedCursor];
        if (row && row.kind === 'plugin') {
            for (const sName of row.record.mcpServerNames) {
                const st = mcpStatusByName.get(sName);
                if (st && (st.state === 'auth-error' || st.state === 'error'))
                    return st;
            }
        }
        return mcpStatuses.find((s) => s.state === 'auth-error' || s.state === 'error') ?? null;
    }, [installedCursor, installedRows, mcpStatusByName, mcpStatuses]);
    return (_jsxs(Box, { flexDirection: "column", width: safeCols, height: Math.max(10, termRows - 1), children: [_jsx(HeaderBar, { rightLabel: breadcrumb, width: safeCols }), _jsxs(Box, { flexGrow: 1, flexDirection: "column", paddingX: 2, paddingY: 1, gap: 1, overflow: "hidden", children: [view === 'hub' && (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsxs(Box, { gap: 3, children: [_jsx(Text, { color: section === 'browse' ? THEME.accentBright : THEME.inkMuted, bold: section === 'browse', children: section === 'browse' ? '▎ ◈ Browse plugins' : '  ◈ Browse plugins' }), _jsx(Text, { color: section === 'installed' ? THEME.accentBright : THEME.inkMuted, bold: section === 'installed', children: section === 'installed'
                                                    ? `▎ ❖ My plugins (${state.installed.length})`
                                                    : `  ❖ My plugins (${state.installed.length})` })] }), toast ? (_jsx(Text, { color: toast.isError ? THEME.err : THEME.ok, children: truncateText(toast.text, 34) })) : null] }), section === 'browse' ? (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsxs(Box, { gap: 2, children: [_jsxs(Text, { color: THEME.inkSecondary, children: ["Mkt:", ' ', _jsx(Text, { color: THEME.accent, children: activeMktFilter ? activeMktFilter.name : `All (${marketplaces.length})` }), ' ', _jsx(Text, { color: THEME.inkMuted, children: "[f]" })] }), _jsxs(Text, { color: THEME.inkSecondary, children: ["Type:", ' ', _jsx(Text, { color: THEME.accent, children: activeTypeFilter.toUpperCase() }), ' ', _jsx(Text, { color: THEME.inkMuted, children: "[t]" })] })] }), isSearching ? (_jsxs(Box, { children: [_jsx(Text, { color: THEME.accent, children: "/ " }), renderSingleField(searchEdit, 18, true, { placeholder: 'filter...' })] })) : (_jsx(Text, { color: THEME.inkMuted, children: searchEdit.value ? `search: "${searchEdit.value}"` : '/ search' }))] }), _jsxs(Box, { flexDirection: "column", children: [browseWinStart > 0 ? (_jsx(Text, { color: THEME.inkMuted, children: `  ▲ ${browseWinStart} more above` })) : null, visibleBrowse.map((row, idx) => {
                                                const absIdx = browseWinStart + idx;
                                                const focused = absIdx === browseCursor;
                                                if (row.kind === 'action') {
                                                    return (_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: focused ? THEME.accent : THEME.inkMuted, children: focused ? '›' : ' ' }), _jsx(Text, { color: focused ? THEME.accentBright : THEME.accent, bold: focused, children: row.label })] }), _jsx(Text, { color: THEME.inkMuted, children: row.hint })] }, row.action));
                                                }
                                                const { plugin } = row;
                                                const badge = KIND_BADGES[plugin.kind];
                                                const isInstalled = installedIds.has(plugin.id);
                                                const descMax = Math.max(12, safeCols - 4 - 40);
                                                return (_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: focused ? THEME.accent : THEME.inkMuted, children: focused ? '›' : ' ' }), _jsx(Text, { color: badge.color, children: badge.glyph }), _jsx(Box, { width: 6, children: _jsx(Text, { color: badge.color, bold: focused, children: badge.label }) }), _jsx(Text, { color: focused ? THEME.accentBright : THEME.inkPrimary, bold: focused, children: plugin.name }), _jsx(Text, { color: THEME.inkMuted, children: `— ${truncateText(plugin.description, descMax)}` })] }), _jsx(Text, { color: isInstalled ? THEME.ok : focused ? THEME.accent : THEME.inkMuted, children: isInstalled ? '✓ installed' : focused ? 'Enter' : '' })] }, plugin.id));
                                            }), browseWinStart + visibleBrowse.length < browseRows.length ? (_jsx(Text, { color: THEME.inkMuted, children: `  ▼ ${browseRows.length - (browseWinStart + visibleBrowse.length)} more below` })) : null, catalogPlugins.length === 0 ? (_jsx(Box, { marginTop: 1, paddingLeft: 2, children: _jsx(Text, { color: THEME.inkMuted, children: "No marketplace plugins loaded. Add a marketplace [m] or use My plugins \u2192 Integrate external tools [i]." }) })) : null] })] })) : (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsx(Text, { color: THEME.inkSecondary, children: `MCP: ${mcpCount} · Skills: ${skillCount} · Bundles: ${bundleCount} · Custom Mkts: ${state.customMarketplaces.length}` }), _jsx(Text, { color: THEME.accent, children: "r: sync \u00B7 mcp.json [e]" })] }), _jsxs(Box, { flexDirection: "column", children: [installedWinStart > 0 ? (_jsx(Text, { color: THEME.inkMuted, children: `  ▲ ${installedWinStart} more above` })) : null, visibleInstalled.map((row, idx) => {
                                                const absIdx = installedWinStart + idx;
                                                const focused = absIdx === installedCursor;
                                                if (row.kind === 'action') {
                                                    return (_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: focused ? THEME.accent : THEME.inkMuted, children: focused ? '›' : ' ' }), _jsx(Text, { color: focused ? THEME.accentBright : THEME.accent, bold: focused, children: row.label })] }), _jsx(Text, { color: THEME.inkMuted, children: truncateText(row.hint, Math.max(18, safeCols - 38)) })] }, row.action));
                                                }
                                                if (row.kind === 'marketplace') {
                                                    return (_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: focused ? THEME.accent : THEME.inkMuted, children: focused ? '›' : ' ' }), _jsx(Text, { color: "#38BDF8", children: "\u21C4" }), _jsx(Text, { color: focused ? THEME.accentBright : THEME.inkPrimary, bold: focused, children: row.marketplace.name }), _jsx(Text, { color: THEME.inkMuted, children: `(${row.marketplace.plugins.length} plugins · ${truncateText(row.marketplace.source, 28)})` })] }), _jsx(Text, { color: THEME.inkMuted, children: "marketplace" })] }, row.marketplace.id));
                                                }
                                                const rec = row.record;
                                                const badge = KIND_BADGES[rec.kind];
                                                const descMax = Math.max(10, safeCols - 4 - 46);
                                                const mcpHealth = rec.mcpServerNames
                                                    .map((n) => mcpStatusByName.get(n))
                                                    .filter((x) => Boolean(x));
                                                const errSt = mcpHealth.find((s) => s.state === 'auth-error' || s.state === 'error');
                                                const connTools = mcpHealth.reduce((acc, s) => acc + (s.state === 'connected' ? s.toolCount : 0), 0);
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
                                                return (_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: focused ? THEME.accent : THEME.inkMuted, children: focused ? '›' : ' ' }), _jsx(Text, { color: rec.enabled ? THEME.ok : THEME.inkMuted, children: rec.enabled ? '●' : '○' }), _jsx(Text, { color: badge.color, children: badge.glyph }), _jsx(Text, { color: focused ? THEME.accentBright : THEME.inkPrimary, bold: focused, children: rec.name }), _jsx(Text, { color: THEME.inkMuted, children: `— ${truncateText(rec.description, descMax)}` })] }), _jsx(Text, { color: statusColor, children: statusLabel })] }, rec.id));
                                            }), installedWinStart + visibleInstalled.length < installedRows.length ? (_jsx(Text, { color: THEME.inkMuted, children: `  ▼ ${installedRows.length - (installedWinStart + visibleInstalled.length)} more below` })) : null] }), focusedDiagnostic ? (_jsxs(Box, { flexDirection: "column", borderStyle: "single", borderColor: focusedDiagnostic.state === 'auth-error' ? THEME.err : THEME.warn, paddingX: 1, width: safeCols - 4, children: [_jsx(Text, { color: focusedDiagnostic.state === 'auth-error' ? THEME.err : THEME.warn, bold: true, children: truncateText(`⚠ ${focusedDiagnostic.errorTitle ?? focusedDiagnostic.name}`, safeCols - 8) }), focusedDiagnostic.errorHint ? (_jsx(Text, { color: THEME.inkSecondary, children: truncateText(`Fix: ${focusedDiagnostic.errorHint}`, safeCols - 8) })) : null] })) : null] }))] })), view === 'integrate-external' && (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsxs(Box, { flexDirection: "column", children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Integrate External Ecosystem Tools" }), _jsx(Text, { color: THEME.inkSecondary, children: "Discovered dynamically from Claude Code, Codex, Cursor, Gemini, OpenCode & workspace:" })] }), extItems.length === 0 ? (_jsx(Text, { color: THEME.inkMuted, children: "No external plugins, skills, or MCP servers found on this machine." })) : (_jsx(Box, { flexDirection: "column", children: (() => {
                                    const extWin = Math.max(5, termRows - 12);
                                    const extStart = Math.max(0, Math.min(Math.max(0, extItems.length - extWin), extCursor - Math.floor(extWin / 2)));
                                    return extItems.slice(extStart, extStart + extWin).map((item, idx) => {
                                        const absIdx = extStart + idx;
                                        const focused = absIdx === extCursor;
                                        const checked = extSelectedIds.has(item.id);
                                        const badge = KIND_BADGES[item.kind];
                                        const descMax = Math.max(10, safeCols - 46);
                                        return (_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: focused ? THEME.accent : THEME.inkMuted, children: focused ? '›' : ' ' }), _jsx(Text, { color: checked ? THEME.ok : THEME.inkMuted, children: checked ? '[✓]' : '[ ]' }), _jsx(Text, { color: badge.color, children: badge.label }), _jsx(Text, { color: focused ? THEME.accentBright : THEME.inkPrimary, bold: focused, children: item.name }), _jsx(Text, { color: THEME.inkMuted, children: `— ${truncateText(item.description, descMax)}` })] }), _jsx(Text, { color: item.alreadyIntegrated ? THEME.ok : THEME.inkSecondary, children: item.alreadyIntegrated ? `${item.sourceLabel} ✓` : item.sourceLabel })] }, item.id));
                                    });
                                })() })), toast ? (_jsx(Text, { color: toast.isError ? THEME.err : THEME.ok, children: toast.text })) : null] })), view === 'add-marketplace' && (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsxs(Box, { flexDirection: "column", children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Add Custom Plugin Marketplace" }), _jsx(Text, { color: THEME.inkSecondary, children: "Enter an HTTP(S) manifest URL or a local JSON file path containing plugins/MCPs/skills." })] }), mktLoading ? (_jsxs(Box, { gap: 1, children: [_jsx(Spinner, {}), _jsxs(Text, { color: THEME.inkPrimary, children: ["Loading marketplace from ", mktSourceEdit.value, "..."] })] })) : (_jsxs(Box, { flexDirection: "column", children: [_jsxs(Box, { children: [_jsx(Text, { color: mktFieldIdx === 0 ? THEME.accent : THEME.inkMuted, children: mktFieldIdx === 0 ? '▎ ' : '  ' }), _jsx(Box, { width: 16, children: _jsx(Text, { color: mktFieldIdx === 0 ? THEME.accent : THEME.inkSecondary, children: "Name" }) }), renderSingleField(mktNameEdit, inputMaxW, mktFieldIdx === 0, {
                                                placeholder: 'optional display name',
                                            })] }), _jsxs(Box, { children: [_jsx(Text, { color: mktFieldIdx === 1 ? THEME.accent : THEME.inkMuted, children: mktFieldIdx === 1 ? '▎ ' : '  ' }), _jsx(Box, { width: 16, children: _jsx(Text, { color: mktFieldIdx === 1 ? THEME.accent : THEME.inkSecondary, children: "URL / Path" }) }), renderSingleField(mktSourceEdit, inputMaxW, mktFieldIdx === 1, {
                                                placeholder: 'https://.../marketplace.json or ./plugins.json',
                                            })] })] })), toast ? (_jsx(Text, { color: toast.isError ? THEME.err : THEME.ok, children: toast.text })) : null] })), view === 'upload-skill-menu' && (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsxs(Box, { flexDirection: "column", children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Upload Custom Skill" }), _jsx(Text, { color: THEME.inkSecondary, children: "Accepts any SKILL.md / Markdown skill file, folder, or inline instructions." })] }), _jsxs(Box, { flexDirection: "column", children: [_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: skillMenuCursor === 0 ? THEME.accent : THEME.inkMuted, children: skillMenuCursor === 0 ? '›' : ' ' }), _jsx(Text, { color: "#67E8F9", children: "\u2726" }), _jsx(Text, { color: skillMenuCursor === 0 ? THEME.accentBright : THEME.inkPrimary, bold: skillMenuCursor === 0, children: "Import from local .md file or skill folder" })] }), _jsxs(Box, { gap: 1, children: [_jsx(Text, { color: skillMenuCursor === 1 ? THEME.accent : THEME.inkMuted, children: skillMenuCursor === 1 ? '›' : ' ' }), _jsx(Text, { color: "#67E8F9", children: "\u25C8" }), _jsx(Text, { color: skillMenuCursor === 1 ? THEME.accentBright : THEME.inkPrimary, bold: skillMenuCursor === 1, children: "Create skill inline (paste instructions in terminal)" })] })] })] })), view === 'upload-skill-path' && (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Import Skill File or Folder" }), _jsx(Text, { color: skillPathCheck.exists ? THEME.ok : THEME.inkMuted, children: skillPathCheck.detail })] }), _jsx(Text, { color: THEME.inkSecondary, children: "Enter path to any .md file or skill directory (installed into ~/.orthogonalis/skills/)." }), _jsxs(Box, { children: [_jsx(Text, { color: THEME.accent, children: "\u258E Path \u203A " }), renderSingleField(skillPathEdit, inputMaxW, true, {
                                        placeholder: 'C:\\path\\to\\my-skill.md or ./skills/my-skill',
                                    })] }), toast ? (_jsx(Text, { color: toast.isError ? THEME.err : THEME.ok, children: toast.text })) : null] })), view === 'upload-skill-inline' && (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Create Custom Skill Inline" }), _jsxs(Box, { flexDirection: "column", children: [_jsxs(Box, { children: [_jsx(Text, { color: inlineFieldIdx === 0 ? THEME.accent : THEME.inkMuted, children: inlineFieldIdx === 0 ? '▎ ' : '  ' }), _jsx(Box, { width: 14, children: _jsx(Text, { color: inlineFieldIdx === 0 ? THEME.accent : THEME.inkSecondary, children: "Name" }) }), renderSingleField(inlineNameEdit, inputMaxW, inlineFieldIdx === 0, {
                                                placeholder: 'e.g. api-auditor',
                                            })] }), _jsxs(Box, { children: [_jsx(Text, { color: inlineFieldIdx === 1 ? THEME.accent : THEME.inkMuted, children: inlineFieldIdx === 1 ? '▎ ' : '  ' }), _jsx(Box, { width: 14, children: _jsx(Text, { color: inlineFieldIdx === 1 ? THEME.accent : THEME.inkSecondary, children: "Description" }) }), renderSingleField(inlineDescEdit, inputMaxW, inlineFieldIdx === 1, {
                                                placeholder: 'short description for / menu',
                                            })] })] }), _jsxs(Box, { flexDirection: "column", children: [_jsx(Text, { color: inlineFieldIdx === 2 ? THEME.accent : THEME.inkSecondary, children: inlineFieldIdx === 2 ? '▎ Instructions (paste or type, Ctrl+S to save):' : '  Instructions:' }), visibleInlineBody.map((lineText, idx) => {
                                        const absLine = inlineBodyStart + idx;
                                        const isCurLine = inlineFieldIdx === 2 && absLine === inlineBodyInfo.line;
                                        const num = String(absLine + 1).padStart(2, ' ');
                                        const maxLineW = Math.max(20, safeCols - 10);
                                        if (!isCurLine) {
                                            return (_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.inkMuted, children: num }), _jsx(Text, { color: THEME.inkSecondary, children: lineText.slice(0, maxLineW) })] }, absLine));
                                        }
                                        const col = inlineBodyInfo.col;
                                        const visStart = col > maxLineW - 1 ? col - (maxLineW - 1) : 0;
                                        const vis = lineText.slice(visStart, visStart + maxLineW);
                                        const relCol = Math.max(0, col - visStart);
                                        return (_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.accent, children: num }), _jsxs(Box, { children: [_jsx(Text, { color: THEME.inkPrimary, children: vis.slice(0, relCol) }), _jsx(Text, { inverse: true, color: THEME.accent, children: vis[relCol] ?? ' ' }), _jsx(Text, { color: THEME.inkPrimary, children: vis.slice(relCol + 1) })] })] }, absLine));
                                    })] }), toast ? (_jsx(Text, { color: toast.isError ? THEME.err : THEME.ok, children: toast.text })) : null] })), view === 'upload-mcp-menu' && (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsxs(Box, { flexDirection: "column", children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Upload or Configure Custom MCP Server" }), _jsx(Text, { color: THEME.inkSecondary, children: "Choose direct mcp.json editing or a structured stdio / Streamable HTTP form." })] }), _jsx(Box, { flexDirection: "column", children: [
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
                                    return (_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: focused ? THEME.accent : THEME.inkMuted, children: focused ? '›' : ' ' }), _jsx(Text, { color: "#38BDF8", children: opt.icon }), _jsx(Text, { color: focused ? THEME.accentBright : THEME.inkPrimary, bold: focused, children: opt.label }), _jsxs(Text, { color: THEME.inkMuted, children: ["\u2014 ", opt.hint] })] }, opt.label));
                                }) })] })), view === 'mcp-json-editor' && (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsxs(Box, { justifyContent: "space-between", width: safeCols - 4, children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: `mcp.json (${getMcpJsonPath()})` }), _jsx(Text, { color: mcpJsonValidation.valid ? THEME.ok : THEME.err, children: mcpJsonValidation.valid
                                            ? `✓ valid (${Object.keys(mcpJsonValidation.doc.mcpServers).length} servers)`
                                            : `✗ ${truncateText(mcpJsonValidation.error, 30)}` })] }), _jsx(Box, { flexDirection: "column", children: visibleJsonLines.map((lineText, idx) => {
                                    const absLine = jsonStartLine + idx;
                                    const isCurLine = absLine === jsonCursorInfo.line;
                                    const num = String(absLine + 1).padStart(3, ' ');
                                    const maxLineW = Math.max(20, safeCols - 10);
                                    if (!isCurLine) {
                                        return (_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.inkMuted, children: num }), _jsx(Text, { color: THEME.inkSecondary, children: lineText.slice(0, maxLineW) })] }, absLine));
                                    }
                                    const col = jsonCursorInfo.col;
                                    const visStart = col > maxLineW - 1 ? col - (maxLineW - 1) : 0;
                                    const vis = lineText.slice(visStart, visStart + maxLineW);
                                    const relCol = Math.max(0, col - visStart);
                                    return (_jsxs(Box, { gap: 1, children: [_jsx(Text, { color: THEME.accent, children: num }), _jsxs(Box, { children: [_jsx(Text, { color: THEME.inkPrimary, children: vis.slice(0, relCol) }), _jsx(Text, { inverse: true, color: THEME.accent, children: vis[relCol] ?? ' ' }), _jsx(Text, { color: THEME.inkPrimary, children: vis.slice(relCol + 1) })] })] }, absLine));
                                }) }), toast ? (_jsx(Text, { color: toast.isError ? THEME.err : THEME.ok, children: toast.text })) : null] })), view === 'mcp-stdio-form' && (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsxs(Box, { flexDirection: "column", children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Add stdio MCP Server" }), _jsx(Text, { color: THEME.inkSecondary, children: "Configure command, arguments, and optional environment variables (saved to mcp.json)." })] }), _jsx(Box, { flexDirection: "column", children: [
                                    { label: 'Server Name', edit: stdioNameEdit, ph: 'e.g. my-local-mcp' },
                                    { label: 'Command', edit: stdioCmdEdit, ph: 'e.g. npx or uvx or python' },
                                    { label: 'Args', edit: stdioArgsEdit, ph: 'e.g. -y @scope/mcp-server --port 3000' },
                                    { label: 'Env Vars', edit: stdioEnvEdit, ph: 'optional: API_KEY=xyz, MODE=prod' },
                                ].map((f, idx) => (_jsxs(Box, { children: [_jsx(Text, { color: stdioFieldIdx === idx ? THEME.accent : THEME.inkMuted, children: stdioFieldIdx === idx ? '▎ ' : '  ' }), _jsx(Box, { width: 15, children: _jsx(Text, { color: stdioFieldIdx === idx ? THEME.accent : THEME.inkSecondary, children: f.label }) }), renderSingleField(f.edit, inputMaxW, stdioFieldIdx === idx, {
                                            placeholder: f.ph,
                                        })] }, f.label))) }), toast ? (_jsx(Text, { color: toast.isError ? THEME.err : THEME.ok, children: toast.text })) : null] })), view === 'mcp-http-form' && (_jsxs(Box, { flexDirection: "column", gap: 1, children: [_jsxs(Box, { flexDirection: "column", children: [_jsx(Text, { color: THEME.inkPrimary, bold: true, children: "Add Streamable HTTP MCP Server" }), _jsx(Text, { color: THEME.inkSecondary, children: "Configure remote Streamable HTTP endpoint URL, bearer token, and custom headers." })] }), _jsx(Box, { flexDirection: "column", children: [
                                    { label: 'Server Name', edit: httpNameEdit, ph: 'e.g. context7', masked: false },
                                    { label: 'Endpoint URL', edit: httpUrlEdit, ph: 'https://mcp.example.com/mcp', masked: false },
                                    { label: 'Bearer Token', edit: httpTokenEdit, ph: 'optional (Ctrl+R show/hide)', masked: !showHttpToken },
                                    { label: 'Headers', edit: httpHeadersEdit, ph: 'optional: X-Workspace=main, X-Env=dev', masked: false },
                                ].map((f, idx) => (_jsxs(Box, { children: [_jsx(Text, { color: httpFieldIdx === idx ? THEME.accent : THEME.inkMuted, children: httpFieldIdx === idx ? '▎ ' : '  ' }), _jsx(Box, { width: 15, children: _jsx(Text, { color: httpFieldIdx === idx ? THEME.accent : THEME.inkSecondary, children: f.label }) }), renderSingleField(f.edit, inputMaxW, httpFieldIdx === idx, {
                                            masked: f.masked,
                                            placeholder: f.ph,
                                        })] }, f.label))) }), toast ? (_jsx(Text, { color: toast.isError ? THEME.err : THEME.ok, children: toast.text })) : null] }))] }), _jsx(Text, { color: THEME.inkSubtle, children: rule }), _jsxs(Box, { justifyContent: "space-between", width: safeCols, paddingX: 1, children: [_jsx(Text, { color: THEME.inkMuted, children: view === 'hub'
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
                                                : '↑/↓: choose · Enter: continue · Esc: back' }), _jsx(Text, { color: THEME.inkSecondary, children: "/customize" })] })] }));
};
