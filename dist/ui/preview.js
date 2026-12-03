import { getSlashCommands } from '../core/commands.js';
import { getAllMarketplaces, loadCustomizations, } from '../core/customize.js';
import { EFFORT_META, getSupportedEfforts } from '../core/effort.js';
import { formatFileSize, getFileGlyph, listWorkspaceFiles } from '../core/files.js';
import { ALL_PERMISSION_TIERS, PERMISSION_TIER_META, } from '../core/permissions.js';
import { getProviderEmblem } from '../core/providers.js';
import { formatRelativeTime, listSessions } from '../core/sessions.js';
import { STEP_STYLES } from './components/ActivityBlock.js';
import { computeSliderLayout } from './components/EffortBar.js';
import { formatBrailleLines, renderBrailleGrid } from './logo/braille.js';
import { selectLoadingLogo } from './screens/LoadingScreen.js';
import { selectReceptionLogoCols } from './screens/ReceptionScreen.js';
import { fgHex, paint, paintRainbow, RESET, THEME } from './theme.js';
function centerLine(line, visibleLen, totalCols) {
    const pad = Math.max(0, Math.floor((totalCols - visibleLen) / 2));
    return ' '.repeat(pad) + line;
}
function spaceBetween(left, right, totalCols, padX = 1) {
    const inner = Math.max(2, totalCols - padX * 2);
    const gap = Math.max(1, inner - left.length - right.length);
    return ' '.repeat(padX) + left + ' '.repeat(gap) + right;
}
function renderEffortSliderBlock(supported, current, providerKind, modelLabel, safeCols) {
    const layout = computeSliderLayout(supported, safeCols);
    const idx = Math.max(0, supported.indexOf(current));
    const activeLevel = supported[idx] ?? supported[0];
    const activeMeta = EFFORT_META[activeLevel];
    const emblem = getProviderEmblem(providerKind);
    const tierTag = `(${supported.length} tiers)`;
    const rightBadge = activeMeta.label;
    const headerLeftLen = 9 + 2 + modelLabel.length + 1 + tierTag.length;
    const topDashes = Math.max(2, layout.panelWidth - 4 - headerLeftLen - rightBadge.length - 4);
    const out = [];
    out.push(' ' +
        paint('┌─ ', THEME.inkSubtle) +
        fgHex(THEME.accent) +
        '\x1b[1m◈ EFFORT · ' +
        RESET +
        paint(`${emblem.icon} `, emblem.color) +
        fgHex(THEME.inkPrimary) +
        '\x1b[1m' +
        modelLabel +
        RESET +
        paint(` ${tierTag}`, THEME.inkMuted) +
        paint(` ${'─'.repeat(topDashes)} `, THEME.inkSubtle) +
        (activeLevel === 'ultra'
            ? paintRainbow(rightBadge, true)
            : fgHex(activeMeta.color) + '\x1b[1m' + rightBadge + RESET) +
        paint(' ─┐', THEME.inkSubtle));
    // Track row
    let trackStr = ' '.repeat(layout.trackStart);
    let trackLen = layout.trackStart;
    for (let i = 0; i < supported.length; i++) {
        const isSel = i === idx;
        const isFilled = i < idx;
        const glyph = isSel ? '◆' : isFilled ? '●' : '○';
        const col = isSel ? activeMeta.color : isFilled ? THEME.accent : THEME.inkMuted;
        trackStr += (isSel ? fgHex(col) + '\x1b[1m' : fgHex(col)) + glyph + RESET;
        trackLen += 1;
        if (i < supported.length - 1) {
            const segChar = isFilled ? '━' : '─';
            const segColor = isFilled ? activeMeta.color : THEME.inkSubtle;
            trackStr += paint(segChar.repeat(layout.segLen), segColor);
            trackLen += layout.segLen;
        }
    }
    if (trackLen < layout.innerWidth) {
        trackStr += ' '.repeat(layout.innerWidth - trackLen);
    }
    out.push(' ' + paint('│ ', THEME.inkSubtle) + trackStr + paint(' │', THEME.inkSubtle));
    // Tick label row
    let labelStr = '';
    let curCol = 0;
    for (const p of layout.labelPlacements) {
        if (p.startCol > curCol) {
            labelStr += ' '.repeat(p.startCol - curCol);
            curCol = p.startCol;
        }
        const isSel = p.level === activeLevel;
        if (p.level === 'ultra') {
            labelStr += paintRainbow(p.text, isSel);
        }
        else {
            labelStr += isSel
                ? fgHex(EFFORT_META[p.level].color) + '\x1b[1m' + p.text + RESET
                : paint(p.text, THEME.inkMuted);
        }
        curCol += p.text.length;
    }
    if (curCol < layout.innerWidth) {
        labelStr += ' '.repeat(layout.innerWidth - curCol);
    }
    out.push(' ' + paint('│ ', THEME.inkSubtle) + labelStr + paint(' │', THEME.inkSubtle));
    if (activeLevel === 'ultra') {
        const prefix = 'Ultra';
        const rest = `: ${activeMeta.description}`.slice(0, Math.max(0, layout.innerWidth - prefix.length));
        const pad = Math.max(0, layout.innerWidth - prefix.length - rest.length);
        out.push(' ' +
            paint('│ ', THEME.inkSubtle) +
            paintRainbow(prefix, true) +
            paint(rest + ' '.repeat(pad), THEME.inkSecondary) +
            paint(' │', THEME.inkSubtle));
    }
    else {
        const desc = `${activeMeta.label}: ${activeMeta.description}`.slice(0, layout.innerWidth).padEnd(layout.innerWidth);
        out.push(' ' + paint('│ ', THEME.inkSubtle) + paint(desc, THEME.inkSecondary) + paint(' │', THEME.inkSubtle));
    }
    const legend = `←/→ slide · 1-${supported.length} jump · Enter apply · Esc cancel`;
    const bDashes = Math.max(1, layout.panelWidth - 4 - legend.length - 2);
    out.push(' ' +
        paint('└─ ', THEME.inkSubtle) +
        paint(legend, THEME.inkMuted) +
        paint(` ${'─'.repeat(bDashes)}┘`, THEME.inkSubtle));
    return out;
}
function renderPaletteBlock(mode, workspace, safeCols) {
    const panelW = safeCols - 2;
    const innerW = panelW - 4;
    const out = [];
    if (mode === 'slash') {
        const allCmds = getSlashCommands(workspace.cwd);
        const cmds = allCmds.slice(0, 6);
        const title = '❖ COMMANDS';
        const badge = `1 / ${allCmds.length}`;
        const dashes = Math.max(2, panelW - 4 - title.length - badge.length - 4);
        out.push(' ' +
            paint('┌─ ', THEME.inkSubtle) +
            fgHex(THEME.accent) +
            '\x1b[1m' +
            title +
            RESET +
            paint(` ${'─'.repeat(dashes)} `, THEME.inkSubtle) +
            paint(badge, THEME.inkSecondary) +
            paint(' ─┐', THEME.inkSubtle));
        cmds.forEach((cmd, idx) => {
            const focused = idx === 0;
            const rail = focused ? paint('▎ ', THEME.accent) : '  ';
            const nameStr = `/${cmd.name}`.padEnd(13);
            const catStr = cmd.category.padEnd(9);
            const maxDesc = Math.max(8, innerW - 2 - 13 - 9);
            const descStr = cmd.description.slice(0, maxDesc).padEnd(maxDesc);
            const styled = rail +
                (focused ? fgHex(THEME.accentBright) + '\x1b[1m' : fgHex(THEME.inkPrimary)) +
                nameStr +
                RESET +
                paint(catStr, cmd.accentColor) +
                paint(descStr, focused ? THEME.inkPrimary : THEME.inkSecondary);
            out.push(' ' + paint('│ ', THEME.inkSubtle) + styled + paint(' │', THEME.inkSubtle));
        });
        const legend = '↑/↓ navigate · Tab complete · Enter run · Esc dismiss';
        const bDash = Math.max(1, panelW - 4 - legend.length - 2);
        out.push(' ' +
            paint('└─ ', THEME.inkSubtle) +
            paint(legend, THEME.inkMuted) +
            paint(` ${'─'.repeat(bDash)}┘`, THEME.inkSubtle));
        return out;
    }
    const allFiles = listWorkspaceFiles(workspace.cwd, 400);
    const files = allFiles.slice(0, 6);
    const title = '◈ FILES · @';
    const badge = `1 / ${allFiles.length}`;
    const dashes = Math.max(2, panelW - 4 - title.length - badge.length - 4);
    out.push(' ' +
        paint('┌─ ', THEME.inkSubtle) +
        fgHex(THEME.accent) +
        '\x1b[1m' +
        title +
        RESET +
        paint(` ${'─'.repeat(dashes)} `, THEME.inkSubtle) +
        paint(badge, THEME.inkSecondary) +
        paint(' ─┐', THEME.inkSubtle));
    files.forEach((file, idx) => {
        const focused = idx === 0;
        const glyph = getFileGlyph(file.ext);
        const sizeLabel = formatFileSize(file.sizeBytes);
        const rail = focused ? paint('▎ ', THEME.accent) : '  ';
        const pathPlain = `${file.dir}${file.name}`;
        const maxPathW = Math.max(12, innerW - 4 - sizeLabel.length - 1);
        const clipped = pathPlain.slice(0, maxPathW);
        const gap = Math.max(1, innerW - 4 - clipped.length - sizeLabel.length);
        const styled = rail +
            paint(glyph.icon + ' ', glyph.color) +
            paint(file.dir.slice(0, clipped.length), THEME.inkMuted) +
            (focused ? fgHex(THEME.accentBright) + '\x1b[1m' : fgHex(THEME.inkPrimary)) +
            file.name.slice(0, Math.max(0, clipped.length - file.dir.length)) +
            RESET +
            ' '.repeat(gap) +
            paint(sizeLabel, THEME.inkMuted);
        out.push(' ' + paint('│ ', THEME.inkSubtle) + styled + paint(' │', THEME.inkSubtle));
    });
    const legend = '↑/↓ navigate · Tab/Enter mention · Esc dismiss';
    const bDash = Math.max(1, panelW - 4 - legend.length - 2);
    out.push(' ' +
        paint('└─ ', THEME.inkSubtle) +
        paint(legend, THEME.inkMuted) +
        paint(` ${'─'.repeat(bDash)}┘`, THEME.inkSubtle));
    return out;
}
/**
 * Render a deterministic static ANSI preview frame without entering the alternate screen buffer.
 */
export function renderStaticPreview(view, workspace, cols = 80, activeModelLabel, costUsd = 0, effort = 'auto') {
    const safeCols = Math.max(44, cols);
    const out = [];
    if (view === 'loading') {
        const { variant, cols: logoCols } = selectLoadingLogo(safeCols);
        const grid = renderBrailleGrid(variant, logoCols);
        const lines = formatBrailleLines(grid, { shimmerPhase: Math.floor(logoCols * 0.55) });
        const barWidth = Math.max(22, Math.min(38, safeCols - 16));
        const filled = Math.round(barWidth * 0.6);
        const empty = Math.max(0, barWidth - filled);
        out.push('');
        out.push('');
        for (const line of lines) {
            out.push(centerLine(line, grid.cols, safeCols));
        }
        out.push('');
        const bar = `${paint('━'.repeat(filled), THEME.accent)}${paint('─'.repeat(empty), THEME.inkSubtle)}`;
        out.push(centerLine(bar, barWidth, safeCols));
        const stepText = '◳ inspecting workspace (orthogon)';
        out.push(centerLine(`${paint('◳', THEME.accent)} ${paint('inspecting workspace (orthogon)', THEME.inkSecondary)}`, stepText.length, safeCols));
        out.push('');
        const footerLeft = workspace.gitBranch
            ? `${workspace.displayPath} (${workspace.gitBranch})`
            : workspace.displayPath;
        const footerRight = 'v0.1.0';
        const gap = Math.max(1, safeCols - 4 - footerLeft.length - footerRight.length);
        out.push('  ' +
            paint(footerLeft, THEME.inkMuted) +
            ' '.repeat(gap) +
            paint(footerRight, THEME.inkMuted));
        out.push('');
        return out.join('\n');
    }
    const rule = paint('─'.repeat(safeCols), THEME.inkSubtle);
    if (view === 'customize') {
        const custState = loadCustomizations();
        const mkts = getAllMarketplaces(custState);
        const hRight = 'customize · browse plugins';
        const hGap = Math.max(1, safeCols - 2 - '❖ ORTHOGONALIS'.length - hRight.length);
        out.push(' ' +
            paint('❖', THEME.accent) +
            ' ' +
            fgHex(THEME.inkPrimary) +
            '\x1b[1mORTHOGONALIS' +
            RESET +
            ' '.repeat(hGap) +
            paint(hRight, THEME.inkSecondary));
        out.push(rule);
        out.push('');
        out.push('  ' +
            fgHex(THEME.accentBright) +
            '\x1b[1m▎ ◈ Browse plugins' +
            RESET +
            '   ' +
            paint(`  ❖ My plugins (${custState.installed.length})`, THEME.inkMuted));
        out.push('  ' +
            paint(`Mkt: All (${mkts.length}) [f]   Type: ALL [t]`, THEME.inkSecondary) +
            ' '.repeat(Math.max(4, safeCols - 4 - 38 - 8)) +
            paint('/ search', THEME.inkMuted));
        out.push('');
        out.push('  ' + paint('› ', THEME.accent) + fgHex(THEME.accentBright) + '\x1b[1m+ Add custom marketplace' + RESET + paint(' — URL or local JSON [m]', THEME.inkMuted));
        out.push('    ' + paint('+ Upload custom skill', THEME.accent) + paint(' — any .md file or inline [s]', THEME.inkMuted));
        out.push('    ' + paint('+ Upload custom MCP', THEME.accent) + paint(' — mcp.json, stdio or HTTP [c]', THEME.inkMuted));
        out.push('    ' + paint('+ Integrate external tools', THEME.accent) + paint(' — Claude Code, Codex, Cursor [i]', THEME.inkMuted));
        const mktPlugins = mkts.flatMap((m) => m.plugins).slice(0, 4);
        for (const p of mktPlugins) {
            const glyph = p.kind === 'mcp' ? '⬡' : p.kind === 'skill' ? '✦' : '◈';
            const col = p.kind === 'mcp' ? '#38BDF8' : p.kind === 'skill' ? '#67E8F9' : '#A5B4FC';
            const label = p.kind.toUpperCase().padEnd(6);
            out.push('    ' +
                paint(`${glyph} ${label}`, col) +
                paint(p.name, THEME.inkPrimary) +
                paint(` — ${p.description}`.slice(0, Math.max(10, safeCols - 14 - p.name.length)), THEME.inkMuted));
        }
        out.push('');
        out.push(rule);
        const foot = spaceBetween('Tab: My plugins · Enter: install · f: mkt · t: type · Esc: close', '/customize', safeCols, 1);
        const split = foot.lastIndexOf('/customize');
        out.push(paint(foot.slice(0, split), THEME.inkMuted) + paint('/customize', THEME.inkSecondary));
        return out.join('\n');
    }
    if (view === 'usage') {
        const hRight = 'usage · 12% context';
        const hGap = Math.max(1, safeCols - 2 - '❖ ORTHOGONALIS'.length - hRight.length);
        out.push(' ' +
            paint('❖', THEME.accent) +
            ' ' +
            fgHex(THEME.inkPrimary) +
            '\x1b[1mORTHOGONALIS' +
            RESET +
            ' '.repeat(hGap) +
            paint(hRight, THEME.inkSecondary));
        out.push(rule);
        out.push('');
        out.push('  ' +
            fgHex(THEME.inkPrimary) +
            '\x1b[1mContext Window · ' +
            RESET +
            paint('✻ ', '#D97757') +
            fgHex(THEME.accentBright) +
            '\x1b[1mclaude-sonnet-4-5' +
            RESET +
            paint(' (200k)', THEME.inkMuted));
        const barW = Math.max(20, Math.min(44, safeCols - 28));
        const fill = Math.round(barW * 0.12);
        out.push('  ' +
            paint('━'.repeat(fill), THEME.accent) +
            paint('─'.repeat(barW - fill), THEME.inkSubtle) +
            '  ' +
            fgHex(THEME.inkPrimary) +
            '\x1b[1m24.8k / 200k (12%)' +
            RESET);
        out.push('');
        const leftW = 34;
        out.push('  ' +
            fgHex(THEME.inkPrimary) +
            '\x1b[1mActive Context Breakdown'.padEnd(leftW) +
            RESET +
            '    ' +
            fgHex(THEME.inkPrimary) +
            '\x1b[1mSession Totals (4 turns)' +
            RESET);
        const rows = [
            ['◇ System & mode', '1.2k', 'Input (uncached)', '18,420'],
            ['◈ Mentioned @files', '6.4k', 'Cache Read', '31,200 (63% hit)'],
            ['▎ Conversation', '14.1k', 'Cache Write', '4,800'],
            ['❖ Last output', '3.1k', 'Reasoning', '2,150'],
            ['', '', 'Output', '3,940'],
        ];
        for (const [l1, v1, l2, v2] of rows) {
            const leftStr = l1
                ? paint(l1.padEnd(leftW - v1.length), THEME.inkSecondary) + paint(v1, THEME.inkPrimary)
                : ' '.repeat(leftW);
            const rightW = Math.max(24, safeCols - 4 - leftW - 4);
            const rightStr = paint(l2.padEnd(Math.max(10, rightW - v2.length)), THEME.inkSecondary) +
                paint(v2, l2 === 'Cache Read' ? THEME.ok : l2 === 'Reasoning' ? '#A5B4FC' : THEME.inkPrimary);
            out.push('  ' + leftStr + '    ' + rightStr);
        }
        out.push('');
        out.push(rule);
        const foot = spaceBetween('c: view /cost breakdown · Esc: back', '/usage', safeCols, 1);
        const split = foot.lastIndexOf('/usage');
        out.push(paint(foot.slice(0, split), THEME.inkMuted) + paint('/usage', THEME.inkSecondary));
        return out.join('\n');
    }
    if (view === 'cost') {
        const hRight = 'cost · $0.08';
        const hGap = Math.max(1, safeCols - 2 - '❖ ORTHOGONALIS'.length - hRight.length);
        out.push(' ' +
            paint('❖', THEME.accent) +
            ' ' +
            fgHex(THEME.inkPrimary) +
            '\x1b[1mORTHOGONALIS' +
            RESET +
            ' '.repeat(hGap) +
            paint(hRight, THEME.inkSecondary));
        out.push(rule);
        out.push('');
        const spendLine = spaceBetween('Session Spend · $0.08', 'Source: models.dev (just now)', safeCols - 2, 1);
        const sSplit = spendLine.lastIndexOf('Source:');
        out.push(' ' +
            fgHex(THEME.inkPrimary) +
            '\x1b[1m' +
            spendLine.slice(0, sSplit) +
            RESET +
            paint(spendLine.slice(sSplit), THEME.inkSecondary));
        out.push('  ' +
            paint('Active: ', THEME.inkSecondary) +
            paint('✻ ', '#D97757') +
            fgHex(THEME.inkPrimary) +
            '\x1b[1mclaude-sonnet-4-5' +
            RESET +
            paint(' · In $3/M · Out $15/M · Cache $0.3/M · 200k', THEME.inkMuted));
        out.push('');
        out.push('  ' +
            fgHex(THEME.inkMuted) +
            '\x1b[1m' +
            'Model'.padEnd(24) +
            'Input'.padEnd(12) +
            'Cache R/W'.padEnd(14) +
            'Output'.padEnd(12) +
            'Total' +
            RESET);
        out.push('  ' + paint('─'.repeat(safeCols - 4), THEME.inkSubtle));
        out.push('  ' +
            paint('✻ ', '#D97757') +
            paint('claude-sonnet-4-5'.padEnd(22), THEME.inkPrimary) +
            paint('18.4k'.padEnd(12), THEME.inkSecondary) +
            paint('31.2k/4.8k'.padEnd(14), THEME.inkSecondary) +
            paint('6.1k'.padEnd(12), THEME.inkSecondary) +
            fgHex(THEME.accentBright) +
            '\x1b[1m$0.08' +
            RESET);
        out.push('');
        out.push(rule);
        const foot = spaceBetween('p: override price · x: clear · r: refresh catalog · u: /usage · Esc: back', '/cost', safeCols, 1);
        const split = foot.lastIndexOf('/cost');
        out.push(paint(foot.slice(0, split), THEME.inkMuted) + paint('/cost', THEME.inkSecondary));
        return out.join('\n');
    }
    if (view === 'resume') {
        const saved = listSessions();
        const hRight = `resume · ${saved.length} saved`;
        const hGap = Math.max(1, safeCols - 2 - '❖ ORTHOGONALIS'.length - hRight.length);
        out.push(' ' +
            paint('❖', THEME.accent) +
            ' ' +
            fgHex(THEME.inkPrimary) +
            '\x1b[1mORTHOGONALIS' +
            RESET +
            ' '.repeat(hGap) +
            paint(hRight, THEME.inkSecondary));
        out.push(rule);
        out.push('');
        out.push('  ' +
            fgHex(THEME.inkPrimary) +
            '\x1b[1mPast Chat Sessions' +
            RESET +
            ' '.repeat(Math.max(4, safeCols - 4 - 18 - 11)) +
            paint('/ to search', THEME.inkMuted));
        out.push('');
        const demoRows = saved.length > 0
            ? saved.slice(0, 5).map((s) => ({
                title: s.title,
                meta: `${s.messageCount} msgs · ${s.modelId ?? 'no-model'} · ${formatRelativeTime(s.updatedAt)}`,
                active: false,
            }))
            : [
                {
                    title: 'Refactor Logo Renderer',
                    meta: '6 msgs · claude-sonnet-4-5 · 12m ago',
                    active: true,
                },
                {
                    title: 'Configure Custom MCP Hub',
                    meta: '4 msgs · gpt-5 · 2h ago',
                    active: false,
                },
                {
                    title: 'Debug SSH Workspace Target',
                    meta: '8 msgs · gemini-2.5-pro · yesterday',
                    active: false,
                },
            ];
        demoRows.forEach((row, idx) => {
            const focused = idx === 0;
            const prefix = '  ' +
                paint(focused ? '› ' : '  ', focused ? THEME.accent : THEME.inkMuted) +
                paint(row.active ? '● ' : '○ ', row.active ? THEME.ok : THEME.inkMuted) +
                (focused ? fgHex(THEME.accentBright) + '\x1b[1m' : fgHex(THEME.inkPrimary)) +
                row.title +
                RESET;
            const leftLen = 2 + 2 + 2 + row.title.length;
            const gap = Math.max(2, safeCols - 2 - leftLen - row.meta.length);
            out.push(prefix + ' '.repeat(gap) + paint(row.meta, THEME.inkMuted));
        });
        out.push('');
        out.push('  ' + paint('─'.repeat(Math.max(20, safeCols - 4)), THEME.inkSubtle));
        out.push('  ' + paint(`${workspace.displayPath}  ·  cost: $0.0024`, THEME.inkMuted));
        out.push('  ' + paint('Added the collapsible activity section and AI session titles.', THEME.inkSecondary));
        out.push('');
        out.push(rule);
        const foot = spaceBetween('↑/↓: select · Enter: resume · /: search · d: delete · n: new · Esc: back', '/resume', safeCols, 1);
        const split = foot.lastIndexOf('/resume');
        out.push(paint(foot.slice(0, split), THEME.inkMuted) + paint('/resume', THEME.inkSecondary));
        return out.join('\n');
    }
    if (view === 'permissions') {
        const hRight = 'permissions · auto';
        const hGap = Math.max(1, safeCols - 2 - '❖ ORTHOGONALIS'.length - hRight.length);
        out.push(' ' +
            paint('❖', THEME.accent) +
            ' ' +
            fgHex(THEME.inkPrimary) +
            '\x1b[1mORTHOGONALIS' +
            RESET +
            ' '.repeat(hGap) +
            paint(hRight, THEME.inkSecondary));
        out.push(rule);
        out.push('');
        out.push('  ' + fgHex(THEME.inkPrimary) + '\x1b[1mAutonomy Tier (1-3 or ↑/↓ + Enter)' + RESET);
        ALL_PERMISSION_TIERS.forEach((tier, idx) => {
            const meta = PERMISSION_TIER_META[tier];
            const isSel = tier === 'automatic';
            out.push('  ' +
                paint(isSel ? '▸ ' : '  ', isSel ? THEME.accent : THEME.inkMuted) +
                paint(isSel ? '◉ ' : '○ ', isSel ? meta.color : THEME.inkMuted) +
                paint(`${idx + 1}. `, THEME.inkMuted) +
                (isSel ? fgHex(meta.color) + '\x1b[1m' + meta.label + RESET : paint(meta.label, THEME.inkPrimary)));
            out.push('      ' + paint(meta.description.slice(0, Math.max(20, safeCols - 8)), THEME.inkSecondary));
        });
        out.push('');
        out.push('  ' +
            fgHex(THEME.inkPrimary) +
            '\x1b[1mAutomatic Classifier: ' +
            RESET +
            paint(activeModelLabel ?? 'Active model', THEME.accentBright) +
            paint(' (m: cycle)', THEME.inkMuted));
        out.push('  ' + paint('Session classifier blocks: 0/3 consec · 0/20 total · grants: 1', THEME.inkSecondary));
        out.push('');
        out.push('  ' + fgHex(THEME.inkPrimary) + '\x1b[1mCustom Rules' + RESET + paint(' (tool:glob)', THEME.inkMuted));
        out.push('  ' + paint('▸ ', THEME.accent) + paint('ALLOW ', THEME.ok) + paint('shell:npm test*', THEME.inkPrimary));
        out.push('    ' + paint('DENY  ', THEME.err) + paint('shell:rm -rf*', THEME.inkPrimary));
        out.push('');
        out.push(rule);
        const foot = spaceBetween('1-3: tier · m: classifier · a/d: rule · r: reset · Esc: close', '/permissions', safeCols, 1);
        const split = foot.lastIndexOf('/permissions');
        out.push(paint(foot.slice(0, split), THEME.inkMuted) + paint('/permissions', THEME.inkSecondary));
        return out.join('\n');
    }
    if (view === 'workspace') {
        const hRight = 'workspace · select';
        const hGap = Math.max(1, safeCols - 2 - '❖ ORTHOGONALIS'.length - hRight.length);
        out.push(' ' +
            paint('❖', THEME.accent) +
            ' ' +
            fgHex(THEME.inkPrimary) +
            '\x1b[1mORTHOGONALIS' +
            RESET +
            ' '.repeat(hGap) +
            paint(hRight, THEME.inkSecondary));
        out.push(rule);
        out.push('');
        out.push('  ' + fgHex(THEME.inkPrimary) + '\x1b[1mWorkspace & Session Target' + RESET);
        out.push('  ' +
            paint('Current: ', THEME.inkMuted) +
            paint('◈ Local ', THEME.ok) +
            paint(workspace.displayPath, THEME.inkSecondary));
        out.push('');
        out.push('  ' +
            paint('› ', THEME.accent) +
            paint('◈ ', THEME.accent) +
            fgHex(THEME.accentBright) +
            '\x1b[1mMove to another directory' +
            RESET +
            paint(' — Browse or enter a local folder', THEME.inkMuted));
        out.push('    ' +
            paint('⇄ ', '#38BDF8') +
            paint('Connect to an SSH session', THEME.inkPrimary) +
            paint(' — Remote host, port, path & auth (frontend)', THEME.inkMuted));
        out.push('');
        out.push('  ' + paint('SSH Form Preview (when selected):', THEME.inkMuted));
        out.push('  ' + paint('▎ Target       ', THEME.accent) + paint('ubuntu@dev-server.internal', THEME.inkPrimary));
        out.push('  ' + paint('  Port         ', THEME.inkSecondary) + paint('22', THEME.inkSecondary));
        out.push('  ' + paint('  Remote Path  ', THEME.inkSecondary) + paint('/home/ubuntu/orthogon', THEME.inkSecondary));
        out.push('  ' +
            paint('  Auth Method  ', THEME.inkSecondary) +
            fgHex(THEME.accentBright) +
            '\x1b[1m[● SSH Agent]' +
            RESET +
            paint('  [  Identity File]  [  Password]', THEME.inkMuted));
        out.push('');
        out.push(rule);
        const foot = spaceBetween('↑/↓: choose · Enter: open · Esc: cancel', '/workspace', safeCols, 1);
        const split = foot.lastIndexOf('/workspace');
        out.push(paint(foot.slice(0, split), THEME.inkMuted) + paint('/workspace', THEME.inkSecondary));
        return out.join('\n');
    }
    const isSessionPreview = view === 'session' || view === 'approval' || view === 'revert' || view === 'copy';
    const headerRight = isSessionPreview
        ? activeModelLabel
            ? `${activeModelLabel} · ctx 14%`
            : 'ctx 14% · orthogon'
        : activeModelLabel
            ? activeModelLabel
            : 'fresh session';
    const headerLeftVisible = isSessionPreview ? '❖ Refactor Agent Tools' : '❖ ORTHOGONALIS';
    const headerGap = Math.max(1, safeCols - 2 - headerLeftVisible.length - headerRight.length);
    out.push(' ' +
        paint('❖', THEME.accent) +
        ' ' +
        fgHex(THEME.inkPrimary) +
        '\x1b[1m' +
        (isSessionPreview ? 'Refactor Agent Tools' : 'ORTHOGONALIS') +
        RESET +
        ' '.repeat(headerGap) +
        paint(headerRight, THEME.inkSecondary));
    out.push(rule);
    if (view === 'revert') {
        out.push('');
        out.push(' ' + paint('▎', THEME.accent) + ' ' + fgHex(THEME.accent) + '\x1b[1mYou' + RESET);
        out.push('   ' + paint('Refactor auth middleware and add unit tests', THEME.inkPrimary));
        out.push('');
        const panelW = Math.max(40, safeCols - 2);
        const innerW = Math.max(20, panelW - 4);
        const hTitle = '◈ REVERT · Checkpoint';
        const hTag = '2 turns';
        const dashes = Math.max(2, panelW - 4 - hTitle.length - hTag.length - 4);
        out.push(' ' +
            paint('┌─ ', THEME.inkSubtle) +
            fgHex(THEME.accent) +
            '\x1b[1m' +
            hTitle +
            RESET +
            paint(` ${'─'.repeat(dashes)} `, THEME.inkSubtle) +
            paint(hTag, THEME.inkSecondary) +
            paint(' ─┐', THEME.inkSubtle));
        const rows = [
            ['  Refactor auth middleware', '2f +34/-12', false],
            ['▸ Add unit tests for token refresh', '1f +48/-0', true],
            ['  (current)', '', false],
        ];
        for (const [lbl, badge, sel] of rows) {
            const gap = Math.max(1, innerW - lbl.length - badge.length);
            const text = (lbl + ' '.repeat(gap) + badge).slice(0, innerW);
            out.push(' ' +
                paint('│ ', THEME.inkSubtle) +
                paint(text, sel ? THEME.accent : THEME.inkSecondary) +
                paint(' │', THEME.inkSubtle));
        }
        const foot = '↑/↓ select · Enter confirm · Esc cancel'.slice(0, innerW).padEnd(innerW);
        out.push(' ' + paint('│ ', THEME.inkSubtle) + paint(foot, THEME.inkMuted) + paint(' │', THEME.inkSubtle));
        out.push(' ' + paint('└' + '─'.repeat(panelW - 2) + '┘', THEME.inkSubtle));
    }
    else if (view === 'copy') {
        out.push('');
        out.push(' ' + paint('❖', THEME.accent) + ' ' + fgHex(THEME.inkPrimary) + '\x1b[1mAgent' + RESET);
        out.push('   ' + paint('Added retry backoff and TypeScript tests.', THEME.inkPrimary));
        out.push('');
        const panelW = Math.max(40, safeCols - 2);
        const innerW = Math.max(20, panelW - 4);
        const hTitle = '◈ COPY · Select content';
        const hTag = '2 blocks';
        const dashes = Math.max(2, panelW - 4 - hTitle.length - hTag.length - 4);
        out.push(' ' +
            paint('┌─ ', THEME.inkSubtle) +
            fgHex(THEME.accent) +
            '\x1b[1m' +
            hTitle +
            RESET +
            paint(` ${'─'.repeat(dashes)} `, THEME.inkSubtle) +
            paint(hTag, THEME.inkSecondary) +
            paint(' ─┐', THEME.inkSubtle));
        const rows = [
            ['▸ 1. Full response', '640c, 22L', true],
            ['  2. export async function retryWithBackoff()', 'ts, 14L', false],
            ['  3. Always copy full response', 'remember choice', false],
        ];
        for (const [lbl, badge, sel] of rows) {
            const maxLbl = Math.max(10, innerW - badge.length - 1);
            const clipped = lbl.length > maxLbl ? lbl.slice(0, maxLbl - 1) + '…' : lbl;
            const gap = Math.max(1, innerW - clipped.length - badge.length);
            out.push(' ' +
                paint('│ ', THEME.inkSubtle) +
                paint(clipped + ' '.repeat(gap) + badge, sel ? THEME.accent : THEME.inkSecondary) +
                paint(' │', THEME.inkSubtle));
        }
        const foot = '↑/↓ pick · Enter copy · w write temp file · Esc cancel'.slice(0, innerW).padEnd(innerW);
        out.push(' ' + paint('│ ', THEME.inkSubtle) + paint(foot, THEME.inkMuted) + paint(' │', THEME.inkSubtle));
        out.push(' ' + paint('└' + '─'.repeat(panelW - 2) + '┘', THEME.inkSubtle));
    }
    else if (view === 'approval') {
        out.push('');
        out.push(' ' + paint('▎', THEME.accent) + ' ' + fgHex(THEME.accent) + '\x1b[1mYou' + RESET);
        out.push('   ' + paint('Run the build and update status text', THEME.inkPrimary));
        out.push('');
        out.push(' ' + paint('❖', THEME.accent) + ' ' + fgHex(THEME.inkPrimary) + '\x1b[1mAgent' + RESET);
        out.push('   ' + paint('▸', THEME.accent) + ' ' + paint('Read 2 · Running shell… (1.2s)', THEME.inkSecondary));
        out.push('');
        const panelW = Math.max(40, safeCols - 2);
        const innerW = Math.max(20, panelW - 4);
        const hTitle = '◈ APPROVAL · shell';
        const hTarget = 'npm run build';
        const dashes = Math.max(2, panelW - 4 - hTitle.length - hTarget.length - 4);
        out.push(' ' +
            paint('┌─ ', THEME.inkSubtle) +
            fgHex(THEME.accent) +
            '\x1b[1m' +
            hTitle +
            RESET +
            paint(` ${'─'.repeat(dashes)} `, THEME.inkSubtle) +
            fgHex('#38BDF8') +
            '\x1b[1m' +
            hTarget +
            RESET +
            paint(' ─┐', THEME.inkSubtle));
        const warnLine = '⚠ Classifier paused or review requested before running shell.';
        out.push(' ' +
            paint('│ ', THEME.inkSubtle) +
            paint(warnLine.slice(0, innerW).padEnd(innerW), THEME.warn) +
            paint(' │', THEME.inkSubtle));
        const actLine = '[y] Allow · [a] Always (shell:npm run*) · [n] No · [f] Note · [Esc] Abort';
        out.push(' ' +
            paint('│ ', THEME.inkSubtle) +
            paint(actLine.slice(0, innerW).padEnd(innerW), THEME.inkSecondary) +
            paint(' │', THEME.inkSubtle));
        out.push(' ' + paint('└' + '─'.repeat(panelW - 2) + '┘', THEME.inkSubtle));
    }
    else if (view === 'effort') {
        out.push('');
        out.push(...renderEffortSliderBlock(getSupportedEfforts('anthropic', 'claude-sonnet-4-5'), 'ultra', 'anthropic', 'claude-sonnet-4-5', safeCols));
        out.push('');
        out.push(...renderEffortSliderBlock(getSupportedEfforts('google', 'gemini-2.5-pro'), 'high', 'google', 'gemini-2.5-pro', safeCols));
        out.push('');
    }
    else if (view === 'session') {
        out.push('');
        out.push(' ' + paint('▎', THEME.accent) + ' ' + fgHex(THEME.accent) + '\x1b[1mYou' + RESET);
        out.push('   ' + paint('Inspect @src/ui/theme.ts and wire the activity drawer', THEME.inkPrimary));
        out.push('');
        out.push(' ' + paint('❖', THEME.accent) + ' ' + fgHex(THEME.inkPrimary) + '\x1b[1mAgent' + RESET);
        out.push('   ' +
            paint('▾', THEME.accent) +
            ' ' +
            fgHex(THEME.inkSecondary) +
            '\x1b[1mActivity' +
            RESET +
            ' ' +
            paint('· 4 steps (0.4s · Ctrl+O to collapse)', THEME.inkMuted));
        const sampleSteps = [
            { kind: 'thinking', title: 'Analyzed request in CODE mode', detail: 'Checking theme tokens & composer bindings', dur: '0.3s' },
            { kind: 'read', title: 'src/ui/theme.ts (54 lines)', dur: '12ms' },
            { kind: 'edit', title: 'src/ui/components/ActivityBlock.tsx', diff: '+94 -0', dur: '28ms' },
            { kind: 'run', title: 'npm run typecheck ✓', dur: '0.8s' },
        ];
        for (const s of sampleSteps) {
            const st = STEP_STYLES[s.kind];
            const left = '   ' +
                paint('│', THEME.inkSubtle) +
                ' ' +
                paint(st.icon, st.color) +
                ' ' +
                fgHex(st.color) +
                '\x1b[1m' +
                st.label +
                RESET +
                ' ' +
                paint(s.title, THEME.inkPrimary) +
                (s.diff ? ' ' + paint('+94', THEME.ok) + ' ' + paint('-0', THEME.err) : '');
            const leftLen = 3 + 2 + 2 + st.label.length + 1 + s.title.length + (s.diff ? 7 : 0);
            const gap = Math.max(1, safeCols - 2 - leftLen - s.dur.length);
            out.push(left + ' '.repeat(gap) + paint(s.dur, THEME.inkMuted));
            if (s.detail) {
                out.push('   ' + paint('│', THEME.inkSubtle) + '   ' + paint(s.detail, THEME.inkMuted));
            }
        }
        out.push('   ' + paint('Agent added the collapsible activity section and updated the session header.', THEME.inkPrimary));
        out.push('');
    }
    else {
        const logoCols = selectReceptionLogoCols(safeCols);
        const grid = renderBrailleGrid('2', logoCols);
        const lines = formatBrailleLines(grid);
        out.push('');
        for (const line of lines) {
            out.push(centerLine(line, grid.cols, safeCols));
        }
        out.push('');
        const subtitle = 'Architectural Coding Agent';
        out.push(centerLine(paint(subtitle, THEME.inkSecondary), subtitle.length, safeCols));
        const gitMeta = workspace.isGitRepo
            ? `git: ${workspace.gitBranch} · ${workspace.gitDirty ? 'dirty' : 'clean'}`
            : `${workspace.fileCount} items`;
        const workspaceMeta = `${workspace.displayPath}  ·  ${gitMeta}`;
        out.push(centerLine(paint(workspaceMeta, THEME.inkMuted), workspaceMeta.length, safeCols));
        out.push('');
        if (view === 'fresh') {
            const hints = [
                ['/configure', 'setup providers & models', '/model', 'switch active model'],
                ['/effort', 'reasoning effort slider', '/workspace', 'switch dir / SSH'],
                ['/customize', 'plugins, MCP & skills', '/help', 'commands & keys'],
            ];
            for (const [c1, d1, c2, d2] of hints) {
                const leftPlain = `${c1} ${d1}`.padEnd(36);
                const rightPlain = `${c2} ${d2}`.padEnd(28);
                const totalVisible = leftPlain.length + 4 + rightPlain.length;
                const styled = paint(c1, THEME.accent) +
                    ' ' +
                    paint(d1, THEME.inkSecondary) +
                    ' '.repeat(Math.max(1, 36 - c1.length - 1 - d1.length)) +
                    '    ' +
                    paint(c2, THEME.accent) +
                    ' ' +
                    paint(d2, THEME.inkSecondary) +
                    ' '.repeat(Math.max(0, 28 - c2.length - 1 - d2.length));
                out.push(centerLine(styled, totalVisible, safeCols));
            }
            out.push('');
        }
        else if (view === 'slash' || view === 'files') {
            out.push(...renderPaletteBlock(view, workspace, safeCols));
        }
    }
    out.push(rule);
    const promptBody = view === 'slash'
        ? paint('/', THEME.inkPrimary)
        : view === 'files'
            ? paint('@', THEME.inkPrimary)
            : paint('Ask Orthogonalis to build, refactor, or inspect...'.slice(0, Math.max(8, safeCols - 17)), THEME.inkMuted);
    out.push(' ' +
        paint('▎ ', THEME.accent) +
        fgHex(THEME.accent) +
        '\x1b[1m[CODE]' +
        RESET +
        paint('  › ', THEME.accent) +
        promptBody);
    out.push(rule);
    const effortShort = EFFORT_META[effort].shortLabel.toLowerCase();
    const statusLeft = safeCols >= 92
        ? isSessionPreview
            ? 'Tab: mode · Ctrl+O: activity · /permissions'
            : 'Tab: mode · /permissions · /workspace'
        : safeCols >= 74
            ? isSessionPreview
                ? 'Tab: mode · Ctrl+O · /permissions'
                : 'Tab: mode · /permissions · /help'
            : 'Tab: mode · /help';
    const ctxPct = isSessionPreview ? 14 : 0;
    const statusRightPlain = `code · review · ${effortShort} · ${ctxPct}% ctx · cost: $${costUsd.toFixed(2)}`;
    const statusLine = spaceBetween(statusLeft, statusRightPlain, safeCols, 1);
    const splitAt = statusLine.lastIndexOf(statusRightPlain);
    const styledRight = effort === 'ultra'
        ? paint('code · review · ', THEME.inkSecondary) +
            paintRainbow('ultra', true) +
            paint(` · ${ctxPct}% ctx · cost: $${costUsd.toFixed(2)}`, THEME.inkSecondary)
        : paint(statusRightPlain, THEME.inkSecondary);
    out.push(paint(statusLine.slice(0, splitAt), THEME.inkMuted) +
        styledRight);
    return out.join('\n');
}
