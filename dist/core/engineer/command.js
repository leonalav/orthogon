import fs from 'node:fs/promises';
import path from 'node:path';
import { attachedPdfInputs } from '../pdfAttachments.js';
import { openEngineer, setupEngineer } from './index.js';
import { stage2Vision } from './visual.js';
import { loadConfig } from '../config.js';
import { resolveModelAlias } from '../orchestrator/configGate.js';
import { engineerRunUsage, isEngineerRunCommand, runEngineerEntry } from './entry.js';
export const ENGINEER_USAGE = [
    engineerRunUsage,
    'ortho /engineer setup <input-root> <new-run-dir> <task-file>',
    'ortho /engineer map <run-dir> [--budget N] [--continue POINTER]',
    'ortho /engineer search <run-dir> <query> [--budget N] [--continue POINTER]',
    'ortho /engineer read <run-dir> <file-id> [--pages FIRST:LAST | --lines FIRST:LAST | --range SHEET!A1:D20 | --record N | --records FIRST:LAST | --section LINE | --entity SELECTOR | --view head|tail|errors [--count N | --context N]] [--budget N] [--continue POINTER]',
    'ortho /engineer geometry <run-dir> <file-id> <position|bounds|length|volume> <entity-selector> [--budget N] [--continue POINTER]',
    'ortho /engineer render <run-dir> <file-id> [--page N] [--box LEFT,TOP,RIGHT,BOTTOM] [--scale N]',
    'ortho /engineer inspect <run-dir> <crop-id> <question> [--confirm EVIDENCE-ID]',
    'ortho /engineer sweep <run-dir> <file-id>',
    'ortho /engineer visual-evidence <run-dir> <evidence-id>',
    'ortho /engineer recalculate <run-dir> <file-id> <new-output.xlsx>',
    'ortho /engineer governing <run-dir> <file-id> <reason>',
    'ortho /engineer fact|rule <run-dir> <JSON-file>',
    'ortho /engineer evidence <run-dir> <facts|rules|coverage|checks|manifest|snapshots|improvements|objectives|findings|review-attempts|repairs> [--budget N] [--continue POINTER]',
    'ortho /engineer review <run-dir> <container-root> <status|fresh-eyes|loop> [model-alias]',
    'ortho /engineer review <run-dir> <container-root> fix <finding-id> [model-alias]',
    'ortho /engineer draft <run-dir> <container-root> <status|recover|begin|action.json>',
    'ortho /engineer draft <run-dir> <container-root> <safe-draft|improve> [model-alias]',
    'ortho /engineer check <run-dir> <container-root> <check-json>',
    'ortho /engineer guard <run-dir> <container-root>',
].join('\n');
function parseRange(value) {
    const match = /^(\d+):(\d+)$/.exec(value);
    if (!match)
        throw new Error('Expected FIRST:LAST with inclusive physical numbers.');
    return [Number(match[1]), Number(match[2])];
}
function parseCursor(flags) {
    const options = {};
    for (let i = 0; i < flags.length; i += 2) {
        const [flag, value] = flags.slice(i, i + 2);
        if (!value)
            throw new Error(ENGINEER_USAGE);
        if (flag === '--continue')
            options.continuation = value;
        else if (flag === '--budget')
            options.budget = Number(value);
        else
            throw new Error(ENGINEER_USAGE);
    }
    return options;
}
export async function runEngineerCommand(args, cwd = process.cwd(), attachments, signal) {
    if (isEngineerRunCommand(args)) {
        const { runId, stage, profile, manifest, files, findings, spend, stop, alternatives } = await runEngineerEntry(args, { cwd, config: loadConfig(), attachments, signal });
        return JSON.stringify({ runId, stage, profile, manifest, files, findings, spend, stop, alternatives });
    }
    const [command, directory, selection, ...rest] = args;
    if (command === 'setup' && args.length === 4) {
        const index = await setupEngineer({
            root: path.resolve(cwd, directory),
            runDir: path.resolve(cwd, selection),
            task: await fs.readFile(path.resolve(cwd, rest[0]), 'utf8'),
            additionalFiles: attachedPdfInputs(attachments),
        });
        return JSON.stringify({ files: index.fileMap.files.length, handIn: index.handIn });
    }
    if (command === 'map' && directory) {
        const index = openEngineer(path.resolve(cwd, directory));
        return args.length === 2 ? index.promptPrefix : index.map(parseCursor(args.slice(2)));
    }
    if (directory && selection) {
        if (command === 'review' && rest[0] === 'status' && rest.length === 1)
            return JSON.stringify(openEngineer(path.resolve(cwd, directory)).reviewStatus(path.resolve(cwd, selection)));
        if (command === 'review' && rest[0] === 'fix' && rest.length >= 2 && rest.length <= 3) {
            const config = loadConfig();
            const model = resolveModelAlias(config, rest[2] ?? config.activeModelKey);
            if (!model.ok)
                throw new Error(model.reason);
            return JSON.stringify(await openEngineer(path.resolve(cwd, directory)).runFix(path.resolve(cwd, selection), rest[1], { config, binding: model.binding }));
        }
        if (command === 'review' && (rest[0] === 'fresh-eyes' || rest[0] === 'loop') && rest.length <= 2) {
            const config = loadConfig();
            const model = resolveModelAlias(config, rest[1] ?? config.activeModelKey);
            if (!model.ok)
                throw new Error(model.reason);
            const index = openEngineer(path.resolve(cwd, directory));
            const root = path.resolve(cwd, selection);
            const result = rest[0] === 'loop' ? await index.runReviewLoop(root, { config, binding: model.binding })
                : await index.runReview(root, { config, binding: model.binding });
            return JSON.stringify({ stopReason: result.stopReason, consecutiveBlockerFree: result.consecutiveBlockerFree });
        }
        if (command === 'draft' && (rest[0] === 'safe-draft' || rest[0] === 'improve') && rest.length <= 2) {
            const config = loadConfig();
            const model = resolveModelAlias(config, rest[1] ?? config.activeModelKey);
            if (!model.ok)
                throw new Error(model.reason);
            const root = path.resolve(cwd, selection);
            const index = openEngineer(path.resolve(cwd, directory));
            const session = await index.runDraftModel(root, rest[0], { config, binding: model.binding });
            return JSON.stringify({ finalText: session.finalText, aborted: session.aborted });
        }
        if (command === 'draft' && rest.length === 1) {
            const action = rest[0] === 'status' || rest[0] === 'recover' || rest[0] === 'begin'
                ? { action: rest[0] } : JSON.parse(await fs.readFile(path.resolve(cwd, rest[0]), 'utf8'));
            return JSON.stringify(await openEngineer(path.resolve(cwd, directory)).draftAction(path.resolve(cwd, selection), action));
        }
        if (command === 'check' && rest.length === 1)
            return JSON.stringify(await openEngineer(path.resolve(cwd, directory)).check(path.resolve(cwd, selection), JSON.parse(await fs.readFile(path.resolve(cwd, rest[0]), 'utf8'))));
        if (command === 'guard' && !rest.length)
            return JSON.stringify(await openEngineer(path.resolve(cwd, directory)).guard(path.resolve(cwd, selection)));
        if (command === 'governing' && rest.length === 1)
            return JSON.stringify(openEngineer(path.resolve(cwd, directory)).governing(selection, rest[0]));
        if ((command === 'fact' || command === 'rule') && !rest.length) {
            const index = openEngineer(path.resolve(cwd, directory));
            const input = JSON.parse(await fs.readFile(path.resolve(cwd, selection), 'utf8'));
            return JSON.stringify(await (command === 'fact' ? index.saveFact(input) : index.saveRule(input)));
        }
        if (command === 'evidence')
            return openEngineer(path.resolve(cwd, directory)).readEvidence(selection, parseCursor(rest));
        if (command === 'geometry' && rest.length >= 2) {
            const [query, entity, ...flags] = rest;
            return openEngineer(path.resolve(cwd, directory)).geometry({ fileId: selection, entity, query, ...parseCursor(flags) });
        }
        if (command === 'render') {
            const options = {};
            for (let i = 0; i < rest.length; i += 2) {
                const [flag, value] = rest.slice(i, i + 2);
                if (!value)
                    throw new Error(ENGINEER_USAGE);
                if (flag === '--page')
                    options.page = Number(value);
                else if (flag === '--scale')
                    options.scale = Number(value);
                else if (flag === '--box')
                    options.box = value.split(',').map(n => n.trim() ? Number(n) : NaN);
                else
                    throw new Error(ENGINEER_USAGE);
            }
            return JSON.stringify(await openEngineer(path.resolve(cwd, directory)).render({ fileId: selection, ...options }));
        }
        if (command === 'inspect' && (rest.length === 1 || (rest.length === 3 && rest[1] === '--confirm'))) {
            return JSON.stringify(await openEngineer(path.resolve(cwd, directory)).inspect(selection, rest[0], stage2Vision(), rest[2]));
        }
        if (command === 'visual-evidence' && !rest.length) {
            return JSON.stringify(await openEngineer(path.resolve(cwd, directory)).visualEvidence(selection));
        }
        if (command === 'sweep' && !rest.length) {
            return JSON.stringify(await openEngineer(path.resolve(cwd, directory)).sweep(selection, stage2Vision()));
        }
        if (command === 'recalculate' && rest.length === 1) {
            return JSON.stringify(await openEngineer(path.resolve(cwd, directory)).recalculate(selection, path.resolve(cwd, rest[0])));
        }
    }
    if ((command !== 'search' && command !== 'read') || !directory || !selection)
        throw new Error(ENGINEER_USAGE);
    const options = {};
    for (let i = 0; i < rest.length; i += 2) {
        const [flag, value] = rest.slice(i, i + 2);
        if (!value)
            throw new Error(ENGINEER_USAGE);
        if (flag === '--continue')
            options.continuation = value;
        else if (flag === '--budget')
            options.budget = Number(value);
        else if (command === 'read' && flag === '--pages')
            options.pages = parseRange(value);
        else if (command === 'read' && flag === '--lines')
            options.lines = parseRange(value);
        else if (command === 'read' && flag === '--range')
            options.range = value;
        else if (command === 'read' && flag === '--record')
            options.record = Number(value);
        else if (command === 'read' && flag === '--records')
            options.records = parseRange(value);
        else if (command === 'read' && flag === '--section')
            options.section = Number(value);
        else if (command === 'read' && flag === '--entity')
            options.entity = value;
        else if (command === 'read' && flag === '--view') {
            if (value !== 'head' && value !== 'tail' && value !== 'errors')
                throw new Error('Expected log view head, tail, or errors.');
            options.view = value;
        }
        else if (command === 'read' && flag === '--count')
            options.count = Number(value);
        else if (command === 'read' && flag === '--context')
            options.context = Number(value);
        else
            throw new Error(ENGINEER_USAGE);
    }
    const index = openEngineer(path.resolve(cwd, directory));
    return command === 'search' ? index.search({ query: selection, ...options }) : index.read({ fileId: selection, ...options });
}
