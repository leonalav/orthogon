import path from 'node:path';
import { runEngineerHelper } from './pdf.js';
import { physicalPositions } from './text.js';
const scriptKinds = {
    '.ts': 'TS', '.tsx': 'TSX', '.mts': 'TS', '.cts': 'TS',
    '.js': 'JS', '.jsx': 'JSX', '.mjs': 'JS', '.cjs': 'JS',
};
const otherSourceExtensions = new Set([
    '.c', '.cc', '.cpp', '.cxx', '.h', '.hh', '.hpp', '.cs', '.go', '.java', '.kt',
    '.m', '.php', '.r', '.rb', '.rs', '.sh', '.sql', '.swift',
]);
export function isSourceExtension(extension) {
    return extension === '.py' || Object.hasOwn(scriptKinds, extension) || otherSourceExtensions.has(extension);
}
export async function analyzeSource(relativePath, bytes, text, lines) {
    const extension = path.extname(relativePath).toLowerCase();
    if (extension === '.py' || extension === '.json') {
        const python = extension === '.py';
        try {
            const result = await runEngineerHelper('source.py', bytes, [python ? 'python' : 'json']);
            return JSON.parse(result.toString('utf8'));
        }
        catch {
            return { diagnostics: [{ message: python ? 'Python syntax outline unavailable. Check ENGINEER_PDF_PYTHON.'
                            : 'JSON syntax validation unavailable. Check ENGINEER_PDF_PYTHON.' }] };
        }
    }
    if (!Object.hasOwn(scriptKinds, extension)) {
        return { diagnostics: [{ message: 'Syntax outline unsupported for this source format.' }] };
    }
    const ts = await import('typescript').catch(() => undefined);
    if (!ts)
        return { diagnostics: [{ message: 'TypeScript syntax outline unavailable. Check the installed typescript package.' }] };
    try {
        return typescriptOutline(ts, relativePath, text, lines, scriptKinds[extension]);
    }
    catch {
        return { diagnostics: [{ message: 'JavaScript or TypeScript syntax outline failed. Exact lines remain available.' }] };
    }
}
function typescriptOutline(ts, relativePath, text, lines, kind) {
    const file = ts.createSourceFile(relativePath, text, ts.ScriptTarget.Latest, false, ts.ScriptKind[kind]);
    const positionAt = physicalPositions(lines);
    // createSourceFile supplies parseDiagnostics on its source tree. Use syntax
    // only, so project imports, compiler configuration and plugins stay unloaded.
    const parseDiagnostics = file.parseDiagnostics;
    if (parseDiagnostics.length) {
        const { line, column } = positionAt(parseDiagnostics[0].start);
        return { diagnostics: [{ message: 'JavaScript or TypeScript syntax error (TS' + parseDiagnostics[0].code + ').',
                    locator: { line, startColumn: column } }] };
    }
    const symbols = [];
    function visit(node, scope) {
        let name;
        let kind;
        if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)
            || ts.isTypeAliasDeclaration(node) || ts.isEnumDeclaration(node) || ts.isModuleDeclaration(node)
            || ts.isMethodDeclaration(node) || ts.isMethodSignature(node)
            || ts.isGetAccessorDeclaration(node) || ts.isSetAccessorDeclaration(node)) {
            name = node.name?.getText(file);
            kind = ts.isFunctionDeclaration(node) ? 'function' : ts.isClassDeclaration(node) ? 'class'
                : ts.isInterfaceDeclaration(node) ? 'interface' : ts.isTypeAliasDeclaration(node) ? 'type'
                    : ts.isEnumDeclaration(node) ? 'enum' : ts.isModuleDeclaration(node) ? 'namespace'
                        : ts.isGetAccessorDeclaration(node) ? 'getter' : ts.isSetAccessorDeclaration(node) ? 'setter' : 'method';
        }
        else if (ts.isConstructorDeclaration(node)) {
            name = 'constructor';
            kind = 'constructor';
        }
        if (name && kind) {
            const start = positionAt(node.getStart(file));
            const end = positionAt(node.getEnd());
            symbols.push({ name, kind, scope, lines: [start.line, end.line],
                startColumn: start.column, endColumn: end.column });
            scope = [...scope, name];
        }
        ts.forEachChild(node, child => visit(child, scope));
    }
    visit(file, []);
    return { symbols, diagnostics: [] };
}
