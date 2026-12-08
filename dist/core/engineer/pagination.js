import { createHash } from 'node:crypto';
import { get_encoding } from 'tiktoken';
export const DEFAULT_READ_TOKENS = 3000;
const MIN_READ_TOKENS = 16;
let encoding;
export function countEngineerTokens(serialized) {
    return (encoding ??= get_encoding('cl100k_base')).encode_ordinary(serialized).length;
}
export function sha256(input) {
    return createHash('sha256').update(input).digest('hex');
}
export function failure(error) {
    return JSON.stringify({ error });
}
function union(boxes) {
    return boxes.reduce((a, b) => [
        Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3]),
    ], [...boxes[0]]);
}
export function locate(record, start, end) {
    const locator = record.locator;
    if (!locator)
        return;
    if ('line' in locator && record.kind !== 'diagnostic')
        return { ...locator, startColumn: start + 1, endColumn: end + 1 };
    if (!record.spans || (start === 0 && end === record.text.length))
        return locator;
    const boxes = record.spans.filter(span => span.end > start && span.start < end).map(span => span.box);
    return boxes.length ? { ...locator, box: union(boxes) } : locator;
}
function item(slice, start, end) {
    const word = slice.record.word;
    return {
        fileId: slice.fileId, record: slice.recordIndex, kind: slice.record.kind,
        source: slice.record.source,
        field: slice.record.field, state: slice.record.state, valueType: slice.record.valueType,
        word: word?.edits ? { ...word, edits: word.edits.filter(edit => edit.start < end && edit.end > start) } : word,
        locator: locate(slice.record, start, end), offset: start, text: slice.record.text.slice(start, end),
    };
}
function makePointer(key, index, offset) {
    const cursor = [key, index.toString(36), offset.toString(36)].join('.');
    return cursor + '.' + sha256(cursor).slice(0, 12);
}
function splitSurrogate(text, position) {
    return /[\uD800-\uDBFF]/.test(text.charAt(position - 1)) && /[\uDC00-\uDFFF]/.test(text.charAt(position));
}
export function paginate(slices, key, continuation, budget = DEFAULT_READ_TOKENS) {
    if (typeof budget !== 'number' || !Number.isSafeInteger(budget) || budget < MIN_READ_TOKENS) {
        return failure('INVALID_BUDGET');
    }
    let index = 0;
    let offset = slices[0]?.start ?? 0;
    if (continuation !== undefined) {
        const parsed = typeof continuation === 'string'
            ? /^([a-f0-9]{24})\.([0-9a-z]{1,11})\.([0-9a-z]{1,11})\.[a-f0-9]{12}$/.exec(continuation) : null;
        if (!parsed)
            return failure('INVALID_POINTER');
        index = Number.parseInt(parsed[2], 36);
        offset = Number.parseInt(parsed[3], 36);
        if (!Number.isSafeInteger(index) || !Number.isSafeInteger(offset)
            || makePointer(parsed[1], index, offset) !== continuation)
            return failure('INVALID_POINTER');
        if (parsed[1] !== key)
            return failure('STALE_POINTER');
        const slice = slices[index];
        if (!slice || offset < slice.start || offset > slice.end
            || (offset === slice.end && slice.start !== slice.end)
            || splitSurrogate(slice.record.text, offset))
            return failure('INVALID_POINTER');
    }
    const items = [];
    function response(nextIndex, nextOffset, extra) {
        return JSON.stringify({
            items: extra ? [...items, extra] : items,
            continuation: nextIndex < slices.length ? makePointer(key, nextIndex, nextOffset) : undefined,
        });
    }
    let serialized = response(index, offset);
    while (index < slices.length) {
        const slice = slices[index];
        const nextOffset = slices[index + 1]?.start ?? 0;
        // A long uninterrupted word can take quadratic time to tokenize. Bound the
        // candidate size separately from the exact JSON token count.
        const probeEnd = Math.min(slice.end, offset + Math.min(budget, 3000) * 4);
        if (probeEnd === slice.end) {
            const result = item(slice, offset, slice.end);
            const full = response(index + 1, nextOffset, result);
            if (countEngineerTokens(full) <= budget) {
                items.push(result);
                serialized = full;
                index++;
                offset = nextOffset;
                continue;
            }
        }
        if (items.length)
            return serialized;
        // Find a fitting Unicode boundary. Check the full JSON, including the next pointer.
        let low = offset + 1;
        let high = Math.min(probeEnd, slice.end - 1);
        let best;
        while (low <= high) {
            const probe = low + Math.floor((high - low) / 2);
            const end = splitSurrogate(slice.record.text, probe) ? probe + 1 : probe;
            if (end >= slice.end) {
                high = probe - 1;
                continue;
            }
            const partial = response(index, end, item(slice, offset, end));
            if (countEngineerTokens(partial) <= budget) {
                best = partial;
                low = end + 1;
            }
            else {
                high = splitSurrogate(slice.record.text, probe) ? probe - 1 : end - 1;
            }
        }
        return best ?? failure('BUDGET_TOO_SMALL');
    }
    return serialized;
}
