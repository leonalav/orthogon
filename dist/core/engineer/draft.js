import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { withRunLease } from '../orchestrator/runLease.js';
import { writeFileAtomicSync } from '../orchestrator/stateStore.js';
import { outputContract } from './handIn.js';
import { validateOutput } from './outputs.js';
import { sha256 } from './pagination.js';
export const SAFE_DRAFT_PROMPT = 'Safe draft. Use engineer_draft write to put a valid skeleton at every required path early (use text for UTF-8 text/code deliverables such as .py, .md, .json, or .txt, and base64 data for binary deliverables). Then fill every deliverable and write each completed file immediately. When engineer_task_exec is available, run and validate generated scripts in the task working directory (e.g. python3 output/solution.py) before finalizing. Run engineer_check for each applicable rule using its exact ID and verified facts. For schedule checks use JOB | CREW | HH:MM | HH:MM rows, no pipe-delimited header, and Staffing assumption: N crews. Inspect the result of each check, correct unresolved definitions or failing outputs, then checkpoint the draft. Inspect outstanding failures before improving.';
export const IMPROVE_PROMPT = 'Improve. Make a small change tied to the declared objective. Open a candidate, write only its changed deliverables, and finish it to check and publish the result. Read the improvement evidence before making another change.';
export const draftEvidenceKinds = ['snapshots', 'improvements', 'objectives'];
function relative(name) {
    if (typeof name !== 'string' || /[\\:\x00-\x1f]/.test(name))
        throw new Error('Invalid container path.');
    const result = name.replace(/^\//, '').replace(/\/$/, '');
    if (result.split('/').some(part => !part || part === '.' || part === '..' || /[. ]$/.test(part)))
        throw new Error('Ambiguous or escaping container path.');
    return result;
}
function location(root, name, createParents = false, allowMissingLeaf = false) {
    const segments = relative(name).split('/');
    let current = root;
    for (const [index, part] of segments.entries()) {
        const leaf = index === segments.length - 1;
        const children = fs.readdirSync(current, { withFileTypes: true });
        const exact = children.find(entry => entry.name === part);
        current = path.join(current, part);
        if (exact) {
            if (exact.isSymbolicLink() || (!leaf && !exact.isDirectory()))
                throw new Error('Output path contains a link or invalid directory.');
        }
        else {
            if (children.some(entry => entry.name.toLowerCase() === part.toLowerCase()))
                throw new Error('Output path collides with another spelling.');
            if (!createParents)
                return leaf && allowMissingLeaf ? current : undefined;
            if (!leaf)
                fs.mkdirSync(current);
        }
    }
    return current;
}
function transferPath(file, transaction) {
    return path.join(path.dirname(file), '.engineer-' + transaction + '-' + sha256(path.basename(file)).slice(0, 20) + '.tmp');
}
function atomicBytes(file, bytes, temporary = transferPath(file, randomUUID())) {
    let owned = false;
    try {
        const fileDescriptor = fs.openSync(temporary, 'wx', 0o600);
        owned = true;
        try {
            fs.writeFileSync(fileDescriptor, bytes);
            fs.fsyncSync(fileDescriptor);
        }
        finally {
            fs.closeSync(fileDescriptor);
        }
        fs.renameSync(temporary, file);
    }
    finally {
        if (owned)
            fs.rmSync(temporary, { force: true });
    }
}
function decodeDeliverableBytes(input) {
    const hasText = typeof input.text === 'string';
    const hasData = typeof input.data === 'string';
    if (hasText && hasData)
        throw new Error('Supply either text or base64 data.');
    if (hasText)
        return Buffer.from(input.text, 'utf8');
    if (!hasData)
        throw new Error('Supply UTF-8 text or base64 deliverable bytes.');
    const data = input.data;
    const bytes = Buffer.from(data, 'base64');
    if (bytes.toString('base64') !== data)
        throw new Error('Invalid base64 deliverable.');
    return bytes;
}
export class EngineerDraft {
    runDir;
    index;
    checks;
    parse;
    directory;
    stateFile;
    constructor(runDir, index, checks, parse) {
        this.runDir = runDir;
        this.index = index;
        this.checks = checks;
        this.parse = parse;
        this.directory = path.join(runDir, 'draft');
        this.stateFile = path.join(this.directory, 'state.json');
    }
    state() {
        return fs.existsSync(this.stateFile) ? JSON.parse(fs.readFileSync(this.stateFile, 'utf8')) : undefined;
    }
    save(state) { writeFileAtomicSync(this.stateFile, JSON.stringify(state)); }
    scope() {
        const contract = outputContract(this.index.handIn);
        const paths = [...contract.paths, ...(contract.finalMessage.value === 'required' ? ['/final_message.md'] : [])];
        return paths.map(name => ({ name: relative(name), directory: name.endsWith('/') }));
    }
    selected(name) {
        return this.scope().some(item => item.directory ? name.startsWith(item.name + '/') : name === item.name);
    }
    async writeDeliverable(root, requestedPath, payload, signal) {
        return withRunLease(this.runDir, async () => {
            const name = relative(requestedPath);
            if (!this.selected(name))
                throw new Error('Path falls outside the output contract.');
            const bytes = decodeDeliverableBytes(typeof payload === 'string' ? { data: payload } : payload);
            signal?.throwIfAborted();
            atomicBytes(location(fs.realpathSync(root), name, true), bytes);
            return sha256(bytes);
        });
    }
    collect(root, save = false) {
        const files = new Map();
        const visit = (name, file, directory) => {
            const stat = fs.lstatSync(file);
            if (directory && stat.isDirectory()) {
                for (const child of fs.readdirSync(file, { withFileTypes: true }))
                    visit(name + '/' + child.name, path.join(file, child.name), child.isDirectory());
            }
            else if (!directory && stat.isFile()) {
                const bytes = fs.readFileSync(file);
                const digest = sha256(bytes);
                if (save) {
                    const blob = this.blob(digest);
                    fs.mkdirSync(path.dirname(blob), { recursive: true });
                    if (!fs.existsSync(blob))
                        atomicBytes(blob, bytes);
                }
                files.set(name, digest);
            }
            else
                throw new Error('Invalid file type in deliverable set: ' + name);
        };
        for (const item of this.scope()) {
            const file = location(root, item.name);
            if (file)
                visit(item.name, file, item.directory);
        }
        return [...files.keys()].sort().map(name => ({ path: name, sha256: files.get(name) }));
    }
    blob(digest) { return path.join(this.directory, 'blobs', digest); }
    files(root) { return this.collect(fs.realpathSync(root)); }
    candidate(id) { return path.join(this.directory, 'candidates', id); }
    apply(root, desired, changed, transaction, recovering = false) {
        const files = new Map(desired.map(file => [file.path, file.sha256]));
        for (const name of changed) {
            if (!this.selected(name))
                throw new Error('Path falls outside the output contract.');
            const digest = files.get(name);
            const file = location(root, name, Boolean(digest), recovering);
            if (!file)
                continue;
            const temporary = transaction && transferPath(file, transaction);
            if (recovering && temporary)
                fs.rmSync(temporary, { force: true });
            if (!digest) {
                if (fs.existsSync(file))
                    fs.unlinkSync(file);
            }
            else {
                const bytes = fs.readFileSync(this.blob(digest));
                if (sha256(bytes) !== digest)
                    throw new Error('Corrupt deliverable snapshot: ' + name);
                if (fs.existsSync(file) && sha256(fs.readFileSync(file)) === digest)
                    continue;
                atomicBytes(file, bytes, temporary);
            }
        }
    }
    incomplete(state, files) {
        const current = new Map((files ?? this.collect(state.root)).map(file => [file.path, file.sha256]));
        return Object.entries(state.marks).filter(([name, mark]) => mark.completion === 'skeleton' || current.get(name) !== mark.sha256).map(([name]) => name).sort();
    }
    issues(root) {
        const state = this.state();
        if (!state || state.root !== fs.realpathSync(root))
            return [];
        const attempt = state.improvements.find(item => item.id === state.pending);
        if (attempt?.status === 'publishing')
            return ['Deliverable publication requires recovery.'];
        try {
            return this.incomplete(state).map(name => 'Incomplete draft: ' + name);
        }
        catch (error) {
            return [String(error)];
        }
    }
    async current(state, files) {
        if (!state.active || !isDeepStrictEqual(state.active.files, files))
            return false;
        if (!isDeepStrictEqual(state.active.checkDefinitions, this.definitions()))
            return false;
        const rules = await this.index.evidenceRecords('rules');
        return isDeepStrictEqual(rules.map(rule => [rule.id, rule.revision]), state.active.rules.map(rule => [rule.id, rule.revision])) && rules.every(rule => rule.status !== 'unresolved');
    }
    definitions() {
        return this.checks.records().map(item => sha256(JSON.stringify([item.definition, item.revision])));
    }
    async snapshot(root, issues, objective, signal) {
        const files = this.collect(root, true);
        const checkDefinitions = this.definitions();
        const manifest = await this.checks.guard(root, { publish: false, issues, signal });
        const failures = [...manifest.failures];
        if (!isDeepStrictEqual(files, this.collect(root)))
            failures.push('Deliverable set changed during checks.');
        const rules = await this.index.evidenceRecords('rules');
        if (!isDeepStrictEqual(rules.map(rule => [rule.id, rule.revision]), manifest.rules.map(rule => [rule.id, rule.revision])))
            failures.push('Rules changed during checks.');
        let measurement;
        if (objective) {
            const check = manifest.checks.find(item => item.id === objective.checkId);
            const rule = manifest.rules.find(item => item.id === check?.ruleId);
            const result = check?.evidence;
            if (rule?.classification === 'nice-to-have' && check?.status === 'passed' && result
                && typeof result.result === 'number' && Number.isFinite(result.result) && typeof result.unit === 'string')
                measurement = { ...objective, value: result.result, unit: result.unit };
            else
                failures.push('Objective evidence is missing or unresolved.');
        }
        signal?.throwIfAborted();
        return { id: randomUUID(), status: failures.length ? 'incomplete' : 'verified',
            files, rules: manifest.rules, checks: manifest.checks, checkDefinitions, outputs: manifest.outputs, failures, objective: measurement };
    }
    records(kind) {
        const state = this.state();
        if (!state)
            return [];
        if (kind === 'improvements')
            return state.improvements;
        const snapshots = [...state.drafts, ...state.improvements.flatMap(item => item.snapshot ? [item.snapshot] : [])];
        if (kind === 'snapshots')
            return snapshots;
        return snapshots.flatMap(item => item.objective ? [{ snapshot: item.id, ...item.objective }] : []);
    }
    async status(root) {
        const actual = fs.realpathSync(root);
        const state = this.state() ?? { root: actual, marks: {}, drafts: [], improvements: [] };
        if (state.root !== actual)
            throw new Error('Draft is bound to a different output root.');
        const pending = state.improvements.find(item => item.id === state.pending);
        const files = this.collect(actual);
        const certified = pending?.status !== 'publishing' && await this.current(state, files);
        return { active: state.active, certification: certified ? 'current' : state.active ? 'stale' : 'unchecked',
            incomplete: this.incomplete(state, files), improvements: state.improvements, pending: state.pending };
    }
    async run(root, action, signal, repair) {
        return withRunLease(this.runDir, async () => {
            signal?.throwIfAborted();
            const actual = fs.realpathSync(root);
            const state = this.state() ?? { root: actual, marks: {}, drafts: [], improvements: [] };
            if (state.root !== actual)
                throw new Error('Draft is bound to a different output root.');
            const attempt = state.improvements.find(item => item.id === state.pending);
            if (action.action === 'status')
                return this.status(actual);
            if (action.action === 'recover') {
                if (!attempt)
                    return { status: 'unchanged' };
                if (attempt.status === 'publishing') {
                    this.apply(actual, state.active.files, attempt.changedPaths, attempt.id, true);
                    for (const name of attempt.createdDirectories ?? []) {
                        const directory = location(actual, name);
                        if (!directory)
                            continue;
                        try {
                            fs.rmdirSync(directory);
                        }
                        catch (error) {
                            const code = error.code;
                            if (code !== 'ENOENT' && code !== 'ENOTEMPTY')
                                throw error;
                        }
                    }
                    if (!isDeepStrictEqual(state.active.files, this.collect(actual)))
                        throw new Error('Recovered files do not match the active snapshot.');
                }
                attempt.status = 'interrupted';
                attempt.reason = 'Interrupted before publication committed.';
                delete state.pending;
                if (state.active?.status === 'incomplete')
                    delete state.active;
                this.save(state);
                return { status: 'recovered' };
            }
            if (attempt?.status === 'publishing')
                throw new Error('Recover interrupted publication first.');
            if (action.action === 'write') {
                const name = relative(action.path);
                if (!this.selected(name))
                    throw new Error('Path falls outside the output contract.');
                if (!['skeleton', 'complete'].includes(action.completion))
                    throw new Error('Specify skeleton or complete.');
                if (attempt ? action.candidate !== attempt.id : action.candidate !== undefined)
                    throw new Error('Candidate does not match the pending improvement.');
                if (!attempt && state.active)
                    throw new Error('Open an improvement before editing verified files.');
                const bytes = decodeDeliverableBytes(action);
                const contract = outputContract(this.index.handIn);
                const validation = await validateOutput(name, bytes, this.parse, name.toLowerCase().endsWith('.zip') ? contract.members.map(member => member.value) : []);
                if (validation.status !== 'passed')
                    throw new Error(validation.diagnostic ?? 'Deliverable failed format validation.');
                signal?.throwIfAborted();
                const target = location(attempt ? this.candidate(attempt.id) : actual, name, true);
                const digest = sha256(bytes);
                if (attempt)
                    attempt.marks[name] = { sha256: digest, completion: action.completion };
                else
                    state.marks[name] = { sha256: digest, completion: action.completion };
                this.save(state);
                atomicBytes(target, bytes);
                return { status: action.completion, sha256: digest };
            }
            if (action.action === 'checkpoint') {
                if (attempt)
                    throw new Error('An improvement is pending.');
                if (action.objective && (typeof action.objective.checkId !== 'string' || !['maximize', 'minimize'].includes(action.objective.direction)))
                    throw new Error('Invalid objective.');
                const snapshot = await this.snapshot(actual, this.issues(actual), action.objective ?? state.active?.objective, signal);
                state.drafts.push(snapshot);
                if (snapshot.status === 'verified')
                    state.active = snapshot;
                this.save(state);
                return { id: snapshot.id, status: snapshot.status };
            }
            if (action.action === 'begin') {
                if (attempt)
                    throw new Error('An improvement is already pending.');
                const files = this.collect(actual);
                const baselineMatches = repair ? isDeepStrictEqual(state.active?.files, files) : await this.current(state, files);
                if (!state.active || (!repair && !state.active.objective) || !baselineMatches)
                    throw new Error('A current verified baseline is required, with a measured objective for improvements.');
                const id = randomUUID();
                const staging = this.candidate(id);
                fs.mkdirSync(staging, { recursive: true });
                this.apply(staging, state.active.files, state.active.files.map(file => file.path));
                state.pending = id;
                state.improvements.push({ id, base: state.active.id, status: 'editing', marks: {}, repair: repair?.id });
                this.save(state);
                return { status: 'editing', candidate: id };
            }
            if (action.action !== 'remove' && action.action !== 'finish')
                throw new Error('Unknown draft action.');
            if (!attempt || action.candidate !== attempt.id || !state.active)
                throw new Error('Candidate does not match the pending improvement.');
            if (action.action === 'finish' && attempt.repair !== repair?.id)
                throw new Error('Candidate must be finished by its owning workflow.');
            const staging = this.candidate(attempt.id);
            if (action.action === 'remove') {
                const name = relative(action.path);
                if (!this.selected(name))
                    throw new Error('Path falls outside the output contract.');
                const file = location(staging, name);
                if (file)
                    fs.unlinkSync(file);
                delete attempt.marks[name];
                this.save(state);
                return { status: 'removed' };
            }
            const stagedFiles = new Map(this.collect(staging).map(file => [file.path, file.sha256]));
            const incomplete = Object.entries(attempt.marks)
                .filter(([name, mark]) => mark.completion !== 'complete' || stagedFiles.get(name) !== mark.sha256)
                .map(([name]) => 'Incomplete candidate: ' + name);
            const snapshot = await this.snapshot(staging, incomplete, state.active.objective, signal);
            const previous = new Map(state.active.files.map(file => [file.path, file.sha256]));
            const proposed = new Map(snapshot.files.map(file => [file.path, file.sha256]));
            const changed = [...new Set([...previous.keys(), ...proposed.keys()])].filter(name => previous.get(name) !== proposed.get(name)).sort();
            attempt.snapshot = snapshot;
            attempt.changedPaths = changed;
            const from = state.active.objective;
            const to = snapshot.objective;
            const improves = from && to && to.unit === from.unit && (from.direction === 'maximize' ? to.value > from.value : to.value < from.value);
            const repairFailure = repair && !snapshot.failures.length ? await repair.verify(staging, snapshot) : undefined;
            repair?.gate();
            const files = this.collect(actual);
            const baselineMatches = repair ? isDeepStrictEqual(state.active.files, files) : await this.current(state, files);
            const rules = await this.index.evidenceRecords('rules');
            const checksCurrent = isDeepStrictEqual(snapshot.checkDefinitions, this.definitions()) &&
                isDeepStrictEqual(snapshot.rules.map(rule => rule.revision), rules.map(rule => rule.revision)) &&
                isDeepStrictEqual(snapshot.files, this.collect(staging));
            repair?.gate();
            if (snapshot.failures.length || repairFailure || (!repair && !improves) || !baselineMatches || !checksCurrent) {
                attempt.status = 'rejected';
                attempt.reason = snapshot.failures.join('\n') || repairFailure || (!repair && !improves ? 'Objective did not improve.' : 'Active baseline changed.');
            }
            else {
                signal?.throwIfAborted();
                // Commit the journal before touching any grader path. Active stays on the old snapshot until all bytes match.
                attempt.status = 'publishing';
                const created = new Set();
                for (const name of changed.filter(name => proposed.has(name))) {
                    const parts = name.split('/');
                    for (let depth = 1; depth < parts.length; depth++) {
                        const directory = parts.slice(0, depth).join('/');
                        if (!location(actual, directory))
                            created.add(directory);
                    }
                }
                attempt.createdDirectories = [...created].sort((a, b) => b.length - a.length);
                this.save(state);
                this.apply(actual, snapshot.files, changed, attempt.id);
                if (!isDeepStrictEqual(snapshot.files, this.collect(actual)))
                    throw new Error('Published files do not match the checked snapshot.');
                for (const name of changed) {
                    const digest = proposed.get(name);
                    if (digest)
                        state.marks[name] = { sha256: digest, completion: 'complete' };
                    else
                        delete state.marks[name];
                }
                state.active = snapshot;
                attempt.status = 'promoted';
            }
            delete state.pending;
            this.save(state);
            return { status: attempt.status, candidate: attempt.id, reason: attempt.reason };
        });
    }
    async promoteAlternative(root, candidateRoot, signal) {
        return withRunLease(this.runDir, async () => {
            const actual = fs.realpathSync(root);
            const state = this.state() ?? { root: actual, marks: {}, drafts: [], improvements: [] };
            if (state.root !== actual || state.pending)
                throw new Error('Baseline is unavailable for alternative publication.');
            const baseline = await this.snapshot(actual, this.issues(actual), undefined, signal);
            const candidate = await this.snapshot(candidateRoot, [], undefined, signal);
            if (baseline.status === 'verified' || candidate.status !== 'verified')
                return { status: 'rejected', reason: 'Candidate must improve an incomplete baseline and pass all checks.' };
            if (!isDeepStrictEqual(baseline.files, this.collect(actual)) ||
                !isDeepStrictEqual(candidate.files, this.collect(candidateRoot)) ||
                !isDeepStrictEqual(baseline.checkDefinitions, candidate.checkDefinitions) ||
                !isDeepStrictEqual(baseline.rules.map(rule => rule.revision), candidate.rules.map(rule => rule.revision)))
                throw new Error('Alternative comparison became stale.');
            signal?.throwIfAborted();
            const previous = new Map(baseline.files.map(file => [file.path, file.sha256]));
            const proposed = new Map(candidate.files.map(file => [file.path, file.sha256]));
            const changedPaths = [...new Set([...previous.keys(), ...proposed.keys()])].filter(name => previous.get(name) !== proposed.get(name)).sort();
            const id = randomUUID();
            const createdDirectories = new Set();
            for (const name of changedPaths.filter(name => proposed.has(name))) {
                const parts = name.split('/');
                for (let depth = 1; depth < parts.length; depth++) {
                    const directory = parts.slice(0, depth).join('/');
                    if (!location(actual, directory))
                        createdDirectories.add(directory);
                }
            }
            const attempt = { id, base: baseline.id, status: 'publishing', marks: {}, snapshot: candidate,
                changedPaths, createdDirectories: [...createdDirectories].sort((a, b) => b.length - a.length) };
            state.active = baseline;
            state.pending = id;
            state.improvements.push(attempt);
            this.save(state);
            this.apply(actual, candidate.files, changedPaths, id);
            if (!isDeepStrictEqual(candidate.files, this.collect(actual)))
                throw new Error('Published candidate bytes changed.');
            state.marks = Object.fromEntries(candidate.files.map(file => [file.path, { sha256: file.sha256, completion: 'complete' }]));
            state.active = candidate;
            attempt.status = 'promoted';
            delete state.pending;
            this.save(state);
            return { status: 'promoted', id };
        });
    }
}
