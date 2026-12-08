import fs from 'node:fs';
import path from 'node:path';
import { getEnabledInstalledSkills } from './customize.js';
const CATEGORY_COLORS = {
    CONFIG: '#7DD3FC',
    MODE: '#A5B4FC',
    SKILL: '#67E8F9',
    MCP: '#38BDF8',
    SESSION: '#94A3B8',
};
const BUILTIN_COMMANDS = [
    {
        name: 'customize',
        category: 'CONFIG',
        description: 'Hub for plugins, MCP servers & skills',
        aliases: ['mcp', 'skill', 'skills', 'plugin', 'plugins', 'marketplace'],
        accentColor: CATEGORY_COLORS.CONFIG,
    },
    {
        name: 'configure',
        category: 'CONFIG',
        description: 'Configure model providers & select models',
        accentColor: CATEGORY_COLORS.CONFIG,
    },
    {
        name: 'model',
        category: 'CONFIG',
        description: 'Switch active model',
        argsHint: '[query]',
        accentColor: CATEGORY_COLORS.CONFIG,
    },
    {
        name: 'effort',
        category: 'CONFIG',
        description: 'Adjust model reasoning effort slider',
        argsHint: '[level]',
        accentColor: CATEGORY_COLORS.CONFIG,
    },
    {
        name: 'permissions',
        category: 'CONFIG',
        description: 'Configure autonomy tier, classifier & safety rules',
        argsHint: '[review|auto|full]',
        aliases: ['perm', 'perms', 'trust', 'safety'],
        accentColor: CATEGORY_COLORS.CONFIG,
    },
    {
        name: 'workspace',
        category: 'CONFIG',
        description: 'Switch local directory or connect via SSH',
        accentColor: CATEGORY_COLORS.CONFIG,
    },
    {
        name: 'worktree',
        category: 'CONFIG',
        description: 'List, create, switch, or remove git worktrees',
        argsHint: '[list|create <name>|switch <path>|remove <path>]',
        aliases: ['wt'],
        accentColor: CATEGORY_COLORS.CONFIG,
    },
    {
        name: 'code',
        category: 'MODE',
        description: 'Switch to CODE mode in-place',
        accentColor: CATEGORY_COLORS.MODE,
    },
    {
        name: 'plan',
        category: 'MODE',
        description: 'Streamlined Planner -> Executor -> Verifier workflow',
        argsHint: '[config|resume|status|--auto] [goal]',
        accentColor: CATEGORY_COLORS.MODE,
    },
    {
        name: 'engineer',
        category: 'MODE',
        description: 'Run or reopen an engineering job, or inspect its evidence',
        argsHint: '[run <task-file>|resume <run-id>|setup|guard]',
        accentColor: CATEGORY_COLORS.MODE,
    },
    {
        name: 'orchestrator',
        category: 'MODE',
        description: 'Multi-agent hierarchical orchestration engine',
        argsHint: '[config|resume|status|--auto] [goal]',
        aliases: ['orch'],
        accentColor: CATEGORY_COLORS.MODE,
    },
    {
        name: 'ask',
        category: 'MODE',
        description: 'Switch to ASK mode in-place',
        accentColor: CATEGORY_COLORS.MODE,
    },
    {
        name: 'new',
        category: 'SESSION',
        description: 'Start a brand new chat session',
        aliases: ['reset'],
        accentColor: CATEGORY_COLORS.SESSION,
    },
    {
        name: 'resume',
        category: 'SESSION',
        description: 'Reaccess & continue past chat sessions',
        argsHint: '[query]',
        aliases: ['history', 'chats', 'sessions'],
        accentColor: CATEGORY_COLORS.SESSION,
    },
    {
        name: 'revert',
        category: 'SESSION',
        description: 'Revert messages and/or workspace code edits',
        argsHint: '[turn]',
        aliases: ['rewind', 'undo'],
        accentColor: CATEGORY_COLORS.SESSION,
    },
    {
        name: 'copy',
        category: 'SESSION',
        description: 'Copy latest response or code block to clipboard',
        argsHint: '[N|full]',
        aliases: ['cp', 'yank'],
        accentColor: CATEGORY_COLORS.SESSION,
    },
    {
        name: 'cost',
        category: 'SESSION',
        description: 'Inspect session spend & set model pricing',
        aliases: ['price', 'pricing', 'spend'],
        accentColor: CATEGORY_COLORS.SESSION,
    },
    {
        name: 'usage',
        category: 'SESSION',
        description: 'Inspect context window % & token breakdown',
        aliases: ['context', 'ctx', 'tokens'],
        accentColor: CATEGORY_COLORS.SESSION,
    },
    {
        name: 'compact',
        category: 'SESSION',
        description: 'Summarize & compact conversation context',
        argsHint: '[focus]',
        aliases: ['summarize'],
        accentColor: CATEGORY_COLORS.SESSION,
    },
    {
        name: 'memory',
        category: 'CONFIG',
        description: 'Inspect loaded instructions & persistent memory',
        aliases: ['instructions', 'rules'],
        accentColor: CATEGORY_COLORS.CONFIG,
    },
    {
        name: 'hooks',
        category: 'CONFIG',
        description: 'Inspect configured lifecycle hooks',
        accentColor: CATEGORY_COLORS.CONFIG,
    },
    {
        name: 'lsp',
        category: 'CONFIG',
        description: 'Inspect or restart detected LSP language servers',
        argsHint: '[restart]',
        accentColor: CATEGORY_COLORS.CONFIG,
    },
    {
        name: 'tasks',
        category: 'SESSION',
        description: 'Inspect or stop background shell tasks',
        aliases: ['bg', 'jobs'],
        accentColor: CATEGORY_COLORS.SESSION,
    },
    {
        name: 'expand',
        category: 'SESSION',
        description: 'Expand latest agent activity section',
        accentColor: CATEGORY_COLORS.SESSION,
    },
    {
        name: 'collapse',
        category: 'SESSION',
        description: 'Collapse agent activity sections',
        accentColor: CATEGORY_COLORS.SESSION,
    },
    {
        name: 'splash',
        category: 'SESSION',
        description: 'Replay 1.png boot splash',
        accentColor: CATEGORY_COLORS.SESSION,
    },
    {
        name: 'clear',
        category: 'SESSION',
        description: 'Return to fresh reception screen',
        accentColor: CATEGORY_COLORS.SESSION,
    },
    {
        name: 'logo',
        category: 'SESSION',
        description: 'Configure terminal logo renderer',
        argsHint: '[mode]',
        accentColor: CATEGORY_COLORS.SESSION,
    },
    {
        name: 'help',
        category: 'SESSION',
        description: 'Show commands & keybindings',
        accentColor: CATEGORY_COLORS.SESSION,
    },
    {
        name: 'exit',
        category: 'SESSION',
        description: 'Quit Orthogonalis',
        accentColor: CATEGORY_COLORS.SESSION,
    },
];
function discoverWorkspaceSkills(cwd) {
    const roots = [
        path.join(cwd, '.orthogonalis', 'skills'),
        path.join(cwd, '.claude', 'skills'),
    ];
    const discovered = [];
    const seen = new Set(BUILTIN_COMMANDS.map((c) => c.name));
    for (const root of roots) {
        if (!fs.existsSync(root))
            continue;
        let entries;
        try {
            entries = fs.readdirSync(root, { withFileTypes: true });
        }
        catch {
            continue;
        }
        for (const entry of entries) {
            if (!entry.isDirectory())
                continue;
            const skillFile = path.join(root, entry.name, 'SKILL.md');
            if (!fs.existsSync(skillFile))
                continue;
            const cleanName = entry.name.toLowerCase().replace(/[^a-z0-9_-]/g, '-');
            if (!cleanName || seen.has(cleanName))
                continue;
            seen.add(cleanName);
            let desc = `Workspace skill (${entry.name})`;
            try {
                const text = fs.readFileSync(skillFile, 'utf8').slice(0, 600);
                const match = text.match(/description:\s*([^\r\n]+)/i);
                if (match && match[1]) {
                    desc = match[1].trim().replace(/^["']|["']$/g, '').slice(0, 56);
                }
            }
            catch {
                // keep default description
            }
            discovered.push({
                name: cleanName,
                category: 'SKILL',
                description: desc,
                accentColor: CATEGORY_COLORS.SKILL,
            });
        }
    }
    return discovered;
}
/** Return built-in commands, workspace skills, and enabled installed skills from /customize. */
export function getSlashCommands(cwd) {
    const workspaceSkills = discoverWorkspaceSkills(cwd);
    const seen = new Set([
        ...BUILTIN_COMMANDS.map((c) => c.name),
        ...workspaceSkills.map((c) => c.name),
    ]);
    const installedSkills = [];
    for (const sk of getEnabledInstalledSkills()) {
        if (seen.has(sk.slug))
            continue;
        seen.add(sk.slug);
        installedSkills.push({
            name: sk.slug,
            category: 'SKILL',
            description: sk.description,
            accentColor: CATEGORY_COLORS.SKILL,
        });
    }
    return [...BUILTIN_COMMANDS, ...workspaceSkills, ...installedSkills];
}
/**
 * Filter and rank slash commands by query (without leading `/`).
 * Matches aliases (`mcp`, `skill`, `plugins`) so `/customize` appears as #1 recommendation.
 */
export function filterSlashCommands(commands, query) {
    const q = query.trim().toLowerCase();
    if (!q)
        return commands;
    const ranked = [];
    for (const item of commands) {
        const name = item.name.toLowerCase();
        const cat = item.category.toLowerCase();
        const desc = item.description.toLowerCase();
        let score = -1;
        let matchedAlias;
        if (name.startsWith(q)) {
            score = 1000 - name.length;
        }
        else if (name.includes(q)) {
            score = 700 - name.indexOf(q);
        }
        else if (item.aliases && item.aliases.length > 0) {
            for (const alias of item.aliases) {
                const a = alias.toLowerCase();
                if (a === q) {
                    score = 950;
                    matchedAlias = alias;
                    break;
                }
                if (a.startsWith(q)) {
                    const s = 900 - a.length;
                    if (s > score) {
                        score = s;
                        matchedAlias = alias;
                    }
                }
                else if (a.includes(q)) {
                    const s = 600 - a.indexOf(q);
                    if (s > score) {
                        score = s;
                        matchedAlias = alias;
                    }
                }
            }
        }
        if (score < 0) {
            if (cat.startsWith(q)) {
                score = 500;
            }
            else if (desc.includes(q)) {
                score = 300 - desc.indexOf(q);
            }
        }
        if (score >= 0) {
            ranked.push({
                item: matchedAlias ? { ...item, matchedAlias } : item,
                score,
            });
        }
    }
    ranked.sort((a, b) => b.score - a.score);
    return ranked.map((r) => r.item);
}
