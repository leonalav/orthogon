import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { locate, paginate, sha256 } from './pagination.js';
import { normalizeQuantity } from './units.js';
export const CHECK_METHODS = 'Start checkMethod with one supported method: recalculate (calculation), cross-file (agreement), formula, geometry, look-up (exact source quote), schedule (clocked work slots), schema, or read-through. Include a colon and explanation if needed. For schedule rules cite the source facts for count, duration, earliest and latest times, or staffing; use actual clocked rows rather than claimed totals.';
export const READ_FILES_PROMPT = 'Read the files. Inspect the file map and revision hints. Mark every deciding source and read it in full, following each continuation. Record every requirement, value and exception as exact facts at its source locator. Confirm each deciding visual region independently. Resolve precedence clause by clause, including unchanged clauses. Write the Rules list with stable IDs, evidence and check methods. Treat safety, code and feasibility as must-pass. ' + CHECK_METHODS;
export const OMISSIONS_PROMPT = 'Review the file map, deciding-source coverage, exact facts and Rules list in a separate omissions pass. Look specifically for missing requirements and exceptions, incomplete reads, failed pages, unresolved visual regions, and misleading revision hints. Amend affected rules with exact evidence and a reason. Verify each rule has a valid fact and usable check method. ' + CHECK_METHODS;
function equalLocator(a, b) {
    return isDeepStrictEqual(JSON.parse(JSON.stringify(a ?? null)), JSON.parse(JSON.stringify(b ?? null)));
}
function quantityOccurs(quote, quantity) {
    const escape = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp('(?:^|[^\\d.\\w+\\-])' + escape(quantity.value) + '\\s*' + escape(quantity.unit) + '(?:$|[^\\w²³/])', 'u').test(quote);
}
function canonical(value) {
    if (Array.isArray(value))
        return value.map(canonical);
    if (value && typeof value === 'object')
        return Object.fromEntries(Object.entries(value)
            .filter(([, child]) => child !== undefined).sort(([a], [b]) => a.localeCompare(b))
            .map(([key, child]) => [key, canonical(child)]));
    return value;
}
function atomic(file, value) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const temporary = file + '.' + randomUUID() + '.tmp';
    try {
        fs.writeFileSync(temporary, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
        fs.renameSync(temporary, file);
    }
    finally {
        fs.rmSync(temporary, { force: true });
    }
}
function load(file) {
    try {
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    }
    catch (error) {
        if (error.code !== 'ENOENT')
            throw error;
    }
}
export class RunEvidence {
    snapshot;
    files;
    records;
    visual;
    directory;
    constructor(runDir, snapshot, files, records, visual) {
        this.snapshot = snapshot;
        this.files = files;
        this.records = records;
        this.visual = visual;
        this.directory = path.join(runDir, 'evidence');
    }
    file(kind, id) { return path.join(this.directory, kind, sha256(id) + '.json'); }
    list(kind) {
        const directory = path.join(this.directory, kind);
        if (!fs.existsSync(directory))
            return [];
        return fs.readdirSync(directory).filter(name => name.endsWith('.json')).sort()
            .map(name => load(path.join(directory, name)));
    }
    governing(fileId, reason) {
        if (!this.files.some(file => file.id === fileId) || typeof reason !== 'string' || !reason.trim())
            throw new Error('Select an indexed governing file and explain why it governs.');
        const selection = { fileId, reason };
        atomic(this.file('governing', fileId), selection);
        return selection;
    }
    recordRead(fileId, serialized) {
        const response = JSON.parse(serialized);
        if (!response.items?.length)
            return serialized;
        const receipts = response.items.map(({ record, offset, text }) => ({ record, offset, length: text.length }));
        atomic(this.file('reads', JSON.stringify([fileId, receipts])), { fileId, receipts });
        return serialized;
    }
    recordSweep(result) {
        atomic(this.file('sweeps', result.fileId), { fileId: result.fileId, regions: result.coverage.flatMap(page => page.regions) });
    }
    async coverage() {
        const reads = this.list('reads');
        const sweeps = this.list('sweeps');
        return Promise.all(this.list('governing').map(async (selection) => {
            const file = this.files.find(item => item.id === selection.fileId);
            const read = new Map();
            for (const { receipts } of reads.filter(entry => entry.fileId === file.id)) {
                for (const { record, offset, length } of receipts) {
                    const intervals = read.get(record) ?? [];
                    intervals.push([offset, offset + length]);
                    read.set(record, intervals);
                }
            }
            const unread = [];
            const covered = [];
            for (const [record, source] of this.records(file.id).entries()) {
                const intervals = read.get(record) ?? [];
                intervals.sort((a, b) => a[0] - b[0]);
                const merged = [];
                for (const interval of intervals) {
                    const prior = merged.at(-1);
                    if (prior && interval[0] <= prior[1])
                        prior[1] = Math.max(prior[1], interval[1]);
                    else
                        merged.push(interval);
                }
                const gaps = [];
                let end = 0;
                for (const interval of merged) {
                    if (end < interval[0])
                        gaps.push([end, interval[0]]);
                    end = interval[1];
                }
                if (end < source.text.length || !merged.length)
                    gaps.push([end, source.text.length]);
                if (gaps.length)
                    unread.push({ record, locator: source.locator, ranges: gaps });
                if (merged.length)
                    covered.push({ record, locator: source.locator, ranges: merged });
            }
            const failed = file.diagnostics;
            const records = this.records(file.id);
            const regions = sweeps.find(sweep => sweep.fileId === file.id)?.regions ??
                (file.image ? [{ status: 'unresolved', locator: { box: [0, 0, file.image.width, file.image.height] } }]
                    : (file.pages ?? []).filter(page => page.needsVisualInspection).map(page => ({ status: 'unresolved', locator: { page: page.page } })));
            const visual = await Promise.all(regions.map(async (region) => ('evidenceId' in region && typeof region.evidenceId === 'string')
                ? { ...region, status: await this.visual(region.evidenceId).then(result => result.status, () => 'unresolved') } : region));
            const ocrBinaryOnly = Boolean(file.image) && file.status === 'partial' && failed.length > 0 &&
                failed.every(item => /Install Tesseract/i.test(item.message)) &&
                visual.length > 0 && visual.every(region => region.status === 'corroborated') &&
                unread.every(item => records[item.record]?.kind === 'diagnostic');
            return { id: file.id, ...selection, sha256: file.sha256, unread, covered, failed, visual,
                status: ((!unread.length && file.status === 'extracted' && !failed.length && visual.every(region => region.status === 'corroborated')) || ocrBinaryOnly)
                    ? 'complete' : 'incomplete' };
        }));
    }
    async verify(input) {
        const file = this.files.find(file => file.id === input.fileId);
        const normalized = input.quantity && normalizeQuantity(input.quantity);
        let diagnostic;
        if (!file?.sha256 || file.sha256 !== input.sha256)
            diagnostic = 'Source digest mismatch.';
        else if (typeof input.quote !== 'string' || !input.quote.trim())
            diagnostic = 'An exact nonempty quote is required.';
        else if (input.visualId) {
            try {
                const visual = await this.visual(input.visualId);
                if (visual.status !== 'corroborated' || visual.cropId !== input.cropId || !visual.observations.some(observation => observation.fileId === input.fileId && observation.cropId === input.cropId && observation.text === input.quote
                    && equalLocator(observation.locator, input.locator) && (!input.quantity ||
                    (observation.value === input.quantity.value && observation.units === input.quantity.unit))))
                    diagnostic = 'Visual evidence is uncorroborated or mismatched.';
            }
            catch {
                diagnostic = 'Visual evidence unavailable.';
            }
        }
        else {
            const records = (() => { try {
                return this.records(file.id);
            }
            catch {
                return [];
            } })();
            const record = records[input.record ?? -1];
            const offset = input.offset ?? -1;
            const end = offset + input.quote.length;
            if (!record || !Number.isSafeInteger(offset) || offset < 0 || !['text', 'cell'].includes(record.kind)
                || record.text.slice(offset, end) !== input.quote || !equalLocator(locate(record, offset, end), input.locator))
                diagnostic = 'Quote does not match the exact cited location.';
            else if (record.source === 'ocr')
                diagnostic = 'OCR evidence requires independent visual corroboration.';
            else if (['missing-cache', 'cached-error'].includes(record.state ?? ''))
                diagnostic = 'Cell value is unavailable.';
        }
        if (input.quantity) {
            let exactQuantity = !!normalized && typeof input.quote === 'string' && quantityOccurs(input.quote, input.quantity);
            if (!input.visualId && input.unitCitation && file) {
                const unit = input.unitCitation;
                const record = (() => { try {
                    return this.records(file.id)[unit.record];
                }
                catch {
                    return undefined;
                } })();
                const end = unit.offset + unit.quote.length;
                const valueLocation = input.locator;
                const unitLocation = record?.locator;
                const related = !('sheet' in valueLocation) || (!!unitLocation && 'sheet' in unitLocation && valueLocation.sheet === unitLocation.sheet
                    && (valueLocation.row === unitLocation.row || valueLocation.column === unitLocation.column));
                exactQuantity = input.quote.trim() === input.quantity.value && unit.quote === input.quantity.unit
                    && related && !!record && ['text', 'cell'].includes(record.kind) && record.source !== 'ocr'
                    && Number.isSafeInteger(unit.offset) && unit.offset >= 0 && record.text.slice(unit.offset, end) === unit.quote
                    && equalLocator(locate(record, unit.offset, end), unit.locator);
            }
            if (!normalized || !exactQuantity)
                diagnostic ??= 'Quantity or units unresolved at citation.';
        }
        const id = sha256(JSON.stringify([this.snapshot, canonical(input)])).slice(0, 24);
        return { ...input, id, snapshot: this.snapshot, normalized, status: diagnostic ? 'unresolved' : 'verified', diagnostic };
    }
    async saveFact(input, signal) {
        const fact = await this.verify(input);
        signal?.throwIfAborted();
        atomic(this.file('facts', fact.id), { input, fact });
        return fact;
    }
    async saveRule(input, signal) {
        signal?.throwIfAborted();
        if (!/^[a-zA-Z0-9_-]{1,100}$/.test(input.id) || !input.requirement?.trim() || !input.reason?.trim()
            || !Array.isArray(input.factIds) || !['must-pass', 'nice-to-have'].includes(input.classification))
            throw new Error('Invalid rule definition.');
        if (input.alternatives && (!Array.isArray(input.alternatives.interpretations) ||
            input.alternatives.interpretations.length !== 2 ||
            input.alternatives.interpretations.some(value => typeof value !== 'string' || !value.trim()) ||
            new Set(input.alternatives.interpretations.map(value => value.trim().toLowerCase())).size !== 2 ||
            !input.alternatives.reason?.trim() || !Array.isArray(input.alternatives.factIds) ||
            !input.alternatives.factIds.length || input.alternatives.factIds.some(id => !input.factIds.includes(id)))) {
            throw new Error('Alternatives require two distinct interpretations, a reason and governing rule facts.');
        }
        const file = this.file('rules', input.id);
        const history = load(file) ?? [];
        if (!isDeepStrictEqual(history.at(-1), input))
            atomic(file, [...history, input]);
        return (await this.rules()).find(rule => rule.id === input.id);
    }
    async rules() {
        const facts = await this.facts();
        return this.list('rules').map(history => {
            const rule = history.at(-1);
            const references = [...rule.factIds, ...(rule.precedence?.factIds ?? [])];
            const valid = rule.factIds.length > 0 && references.every(id => facts.some(fact => fact.id === id && fact.status === 'verified'));
            const method = typeof rule.checkMethod === 'string' && /^(recalculate|look[ -]?up|schema|read-through|cross-file|geometry|formula|schedule)(?:\b|:)/i.test(rule.checkMethod.trim());
            const precedence = !rule.precedence || (rule.precedence.status === 'resolved' && rule.precedence.rationale.trim()
                && new Set(rule.precedence.factIds).size >= 2);
            return { ...rule, history, revision: sha256(JSON.stringify(history)), evidence: references,
                status: valid && method && precedence ? 'unchecked' : 'unresolved' };
        });
    }
    facts() { return Promise.all(this.list('facts').map(saved => this.verify(saved.input ?? saved))); }
    async listRecords(kind) {
        if (kind === 'coverage')
            return this.coverage();
        if (kind === 'rules')
            return this.rules();
        if (kind === 'facts')
            return this.facts();
        throw new Error('Unknown run evidence collection.');
    }
    async read(kind, options) {
        const values = await this.listRecords(kind);
        const slices = values.map((value, recordIndex) => {
            const text = JSON.stringify(value);
            return { fileId: kind, recordIndex, record: { kind: 'text', text }, start: 0, end: text.length };
        });
        return paginate(slices, sha256(JSON.stringify([this.snapshot, kind, values])).slice(0, 24), options.continuation, options.budget);
    }
}
