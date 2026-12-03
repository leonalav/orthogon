import fs from 'node:fs';
import path from 'node:path';
import { getEnabledInstalledSkills } from '../../customize.js';
function resolveSkillFile(rawName, workspaceCwd) {
    const slug = rawName.trim().replace(/^\//, '').toLowerCase();
    if (!slug)
        return null;
    const localRoots = [
        path.join(workspaceCwd, '.orthogonalis', 'skills'),
        path.join(workspaceCwd, '.claude', 'skills'),
    ];
    for (const root of localRoots) {
        const candidate = path.join(root, slug, 'SKILL.md');
        if (fs.existsSync(candidate)) {
            try {
                return { slug, filePath: candidate, content: fs.readFileSync(candidate, 'utf8') };
            }
            catch {
                // try next
            }
        }
    }
    const installed = getEnabledInstalledSkills().find((s) => s.slug.toLowerCase() === slug);
    if (installed && fs.existsSync(installed.skillPath)) {
        try {
            return {
                slug: installed.slug,
                filePath: installed.skillPath,
                content: fs.readFileSync(installed.skillPath, 'utf8'),
            };
        }
        catch {
            return null;
        }
    }
    return null;
}
export const skillTool = {
    name: 'skill',
    description: 'Load the full SKILL.md instructions for an enabled user or workspace skill by slug/name so you can follow its workflow autonomously.',
    activityKind: 'read',
    inputSchema: {
        type: 'object',
        additionalProperties: false,
        required: ['name'],
        properties: {
            name: {
                type: 'string',
                description: 'Skill slug or name (with or without leading slash).',
            },
        },
    },
    isReadOnly: () => true,
    isConcurrencySafe: () => true,
    formatApprovalPreview: (input) => ({
        target: `skill /${String(input.name ?? '').replace(/^\//, '')}`,
    }),
    toClassifierInput: () => '',
    validateInput: (input) => {
        if (typeof input.name !== 'string' || !input.name.trim()) {
            return 'Parameter "name" must be a non-empty skill slug.';
        }
        return null;
    },
    execute: async (input, ctx) => {
        const raw = String(input.name ?? '');
        const found = resolveSkillFile(raw, ctx.workspaceCwd);
        if (!found) {
            const available = getEnabledInstalledSkills().map((s) => s.slug);
            const hint = available.length > 0 ? ` Available: ${available.join(', ')}` : '';
            return {
                output: `Skill "${raw}" not found.${hint}`,
                isError: true,
                activityTitle: `skill ${raw} (not found)`,
            };
        }
        const lines = found.content.split(/\r?\n/).length;
        return {
            output: `# Skill: /${found.slug}\nSource: ${found.filePath}\n\n${found.content}`,
            activityTitle: `skill /${found.slug} (${lines} lines)`,
            skipOutputTruncation: true,
        };
    },
};
