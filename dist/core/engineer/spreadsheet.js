import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { sha256 } from './pagination.js';
import { runEngineerHelper } from './pdf.js';
export const workbookAdapter = async ({ bytes, relativePath }) => {
    const extension = path.extname(relativePath).slice(1).toLowerCase();
    const result = JSON.parse((await runEngineerHelper('workbook.py', bytes, [extension])).toString('utf8'));
    const sheetOrder = new Map(result.spreadsheet?.sheets.map((sheet, position) => [sheet.name, position]));
    result.records.sort((a, b) => {
        const first = a.locator;
        const second = b.locator;
        return sheetOrder.get(first.sheet) - sheetOrder.get(second.sheet)
            || first.row - second.row || first.column - second.column;
    });
    for (const { name, expression, sheet } of result.spreadsheet?.names ?? []) {
        const parsed = parseRange(expression.replace(/^=/, ''), result.spreadsheet, sheet);
        const locator = parsed.sheet ? cellLocator(parsed.sheet, parsed.firstRow, parsed.firstColumn) : undefined;
        result.records.push({ kind: 'cell', field: 'name', locator, text: name + ' = ' + expression });
    }
    return result;
};
function parseCsv(text, delimiter) {
    const rows = [];
    let row = [];
    let offset = 0;
    let line = 1;
    while (offset < text.length) {
        const start = offset;
        const firstLine = line;
        let value;
        if (text[offset] === '"') {
            offset++;
            let closed = false;
            const parts = [];
            while (offset < text.length) {
                const quote = text.indexOf('"', offset);
                if (quote < 0)
                    break;
                parts.push(text.slice(offset, quote));
                offset = quote + 1;
                if (text[offset] !== '"') {
                    closed = true;
                    break;
                }
                parts.push('"');
                offset++;
            }
            if (!closed || (offset < text.length && ![delimiter, '\r', '\n'].includes(text[offset]))) {
                throw new Error('Invalid quoted CSV field on physical line ' + firstLine + '.');
            }
            value = parts.join('');
            line += value.match(/\r\n|\r|\n/g)?.length ?? 0;
        }
        else {
            while (offset < text.length && ![delimiter, '\r', '\n'].includes(text[offset]))
                offset++;
            value = text.slice(start, offset);
        }
        row.push({ raw: text.slice(start, offset), value, line: firstLine, endLine: line });
        if (text[offset] === delimiter) {
            offset++;
            if (offset === text.length)
                row.push({ raw: '', value: '', line, endLine: line });
            continue;
        }
        rows.push(row);
        row = [];
        if (text[offset++] === '\r' && text[offset] === '\n')
            offset++;
        line++;
    }
    if (row.length)
        rows.push(row);
    return rows;
}
function csvDialect(text) {
    const candidates = [',', ';', '\t', '|'].flatMap(delimiter => {
        try {
            const rows = parseCsv(text, delimiter);
            const frequencies = new Map();
            for (const row of rows) {
                if (row.length > 1)
                    frequencies.set(row.length, (frequencies.get(row.length) ?? 0) + 1);
            }
            let score = 0;
            let width = 0;
            for (const [columns, count] of frequencies) {
                if (count > score || (count === score && columns > width)) {
                    score = count;
                    width = columns;
                }
            }
            return [{ rows, delimiter, score, width }];
        }
        catch {
            return [];
        }
    });
    const selected = candidates.sort((a, b) => b.score - a.score || b.width - a.width)[0];
    if (!selected)
        throw new Error('Invalid CSV quoting. Re-export the original as UTF-8 CSV.');
    return selected;
}
export const csvAdapter = ({ bytes }) => {
    const prefix = bytes.subarray(0, 3).toString('hex');
    const encoding = prefix.startsWith('fffe') ? 'utf-16le' : prefix.startsWith('feff') ? 'utf-16be'
        : prefix === 'efbbbf' ? 'utf-8-bom' : 'utf-8';
    let text;
    try {
        text = new TextDecoder(encoding === 'utf-8-bom' ? 'utf-8' : encoding, { fatal: true }).decode(bytes);
    }
    catch {
        throw new Error('Invalid CSV encoding. Re-export as UTF-8 or BOM-marked UTF-16.');
    }
    const { rows, delimiter } = csvDialect(text);
    const sheet = { name: 'CSV', visibility: 'visible', rows: rows.length,
        columns: rows.reduce((max, row) => Math.max(max, row.length), 0), hiddenRows: [], mergedRanges: [], comments: [] };
    const records = [];
    for (const [r, fields] of rows.entries()) {
        for (const [c, { raw, value, line, endLine }] of fields.entries()) {
            const locator = { ...cellLocator(sheet, r + 1, c + 1), sourceLine: line, sourceEndLine: endLine };
            records.push({ kind: 'cell', locator, field: 'value', text: value, state: 'literal', valueType: 'string' });
            records.push({ kind: 'cell', locator, field: 'source', text: raw });
        }
    }
    const lines = text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
    if (lines.length && encoding !== 'utf-8')
        lines[0] = '\uFEFF' + lines[0];
    for (const [line, value] of lines.entries()) {
        records.push({ kind: 'text', locator: { line: line + 1 }, field: 'source', text: value });
    }
    return { status: 'extracted', spreadsheet: { format: 'csv', sheets: [sheet], names: [], encoding, delimiter },
        lineCount: lines.length, sheetCount: 1, records, diagnostics: [] };
};
function columnName(column) {
    let name = '';
    for (; column > 0; column = Math.floor((column - 1) / 26)) {
        name = String.fromCharCode(65 + (column - 1) % 26) + name;
    }
    return name;
}
function cellLocator(sheet, row, column) {
    return { sheet: sheet.name, address: columnName(column) + row, row, column,
        visibility: sheet.visibility, rowHidden: sheet.hiddenRows.includes(row) };
}
function coordinates(value) {
    const match = /^\$?([A-Z]{1,3})\$?([1-9]\d{0,6})$/i.exec(value);
    if (!match)
        return;
    const row = Number(match[2]);
    let column = 0;
    for (const letter of match[1].toUpperCase())
        column = column * 26 + letter.charCodeAt(0) - 64;
    if (column <= 16_384 && row <= 1_048_576)
        return [row, column];
}
function parseRange(value, book, defaultSheet) {
    if (typeof value !== 'string')
        return { error: 'INVALID_RANGE' };
    const match = /^(?:('(?:[^']|'')+'|[^!'\s]+)!)?([^:!]+)(?::([^:!]+))?$/.exec(value.trim());
    if (!match)
        return { error: 'INVALID_RANGE' };
    const name = match[1]?.replace(/^'|'$/g, '').replace(/''/g, "'") ?? defaultSheet;
    const sheet = name === undefined && book.sheets.length === 1 ? book.sheets[0] : book.sheets.find(s => s.name === name);
    if (!sheet)
        return { error: name === undefined ? 'INVALID_RANGE' : 'UNKNOWN_SHEET' };
    const first = coordinates(match[2]);
    const last = coordinates(match[3] ?? match[2]);
    if (!first || !last || first[0] > last[0] || first[1] > last[1])
        return { error: 'INVALID_RANGE' };
    return { sheet, firstRow: first[0], firstColumn: first[1], lastRow: last[0], lastColumn: last[1] };
}
export function selectCells(records, range, book) {
    if (!book)
        return { error: 'INVALID_RANGE' };
    const selection = parseRange(range, book);
    if ('error' in selection)
        return { error: selection.error };
    const { sheet, firstRow, firstColumn, lastRow, lastColumn } = selection;
    if (sheet.status === 'failed')
        return { error: 'UNAVAILABLE_SHEET' };
    if ((lastRow - firstRow + 1) * (lastColumn - firstColumn + 1) > 100_000)
        return { error: 'RANGE_TOO_LARGE' };
    const stride = 16_384;
    const cells = new Map();
    for (const [index, record] of records.entries()) {
        const locator = record.locator;
        if (!locator || !('sheet' in locator) || locator.sheet !== sheet.name || record.field === 'name'
            || locator.row < firstRow || locator.row > lastRow || locator.column < firstColumn || locator.column > lastColumn)
            continue;
        const address = (locator.row - 1) * stride + locator.column;
        const items = cells.get(address) ?? [];
        items.push([index, record]);
        cells.set(address, items);
    }
    const entries = [];
    for (let row = firstRow; row <= lastRow; row++) {
        for (let column = firstColumn; column <= lastColumn; column++) {
            const coordinate = (row - 1) * stride + column;
            const items = cells.get(coordinate) ?? [];
            if (!items.some(([, record]) => record.field === 'value')) {
                entries.push([records.length + coordinate, { kind: 'cell', locator: cellLocator(sheet, row, column),
                        field: 'value', text: '', state: 'blank', valueType: 'blank' }]);
            }
            entries.push(...items);
        }
    }
    return { entries };
}
export async function recalculateWorkbook(runDir, file, output) {
    const unavailable = (diagnostic) => ({ status: 'unavailable', diagnostic });
    if (file.spreadsheet?.format !== 'xlsx' || !file.sha256 || path.extname(output).toLowerCase() !== '.xlsx') {
        return unavailable('Select an indexed XLSX and a new .xlsx output path. XLSM recalculation and macro preservation are unavailable.');
    }
    const temporary = path.join(path.dirname(output), '.engineer-' + randomUUID() + '.tmp');
    try {
        const source = await fs.readFile(path.join(runDir, file.id + '.source'));
        if (sha256(source) !== file.sha256)
            return unavailable('Source digest mismatch. Set up a new engineering run.');
        const bytes = await runEngineerHelper('workbook.py', source, ['recalculate'], 120_000);
        if (bytes.subarray(0, 5).toString() !== 'XLSX\n') {
            const response = JSON.parse(bytes.toString('utf8'));
            return unavailable(response.diagnostics[0].message);
        }
        await fs.writeFile(temporary, bytes.subarray(5), { flag: 'wx', mode: 0o600 });
        await fs.link(temporary, output);
        return { status: 'recalculated', output, inputSha256: file.sha256, outputSha256: sha256(bytes.subarray(5)) };
    }
    catch (error) {
        if (error.code === 'EEXIST')
            return unavailable('Output already exists. Choose a new .xlsx path.');
        return unavailable(error instanceof Error ? error.message : 'Local recalculator failed.');
    }
    finally {
        await fs.rm(temporary, { force: true }).catch(() => { });
    }
}
