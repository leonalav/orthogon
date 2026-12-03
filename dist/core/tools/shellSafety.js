const INTERACTIVE_EDITORS_AND_PAGERS = new Set([
    'vim',
    'vi',
    'nvim',
    'nano',
    'emacs',
    'pico',
    'less',
    'more',
    'top',
    'htop',
    'btop',
    'man',
    'watch',
    'tmux',
    'screen',
]);
const BARE_REPLS = new Set([
    'python',
    'python3',
    'node',
    'irb',
    'pry',
    'bash',
    'sh',
    'zsh',
    'fish',
    'powershell',
    'pwsh',
    'cmd',
]);
const SAFE_READ_COMMANDS = new Set([
    'ls',
    'dir',
    'pwd',
    'echo',
    'printf',
    'cat',
    'type',
    'head',
    'tail',
    'wc',
    'sort',
    'uniq',
    'rg',
    'grep',
    'findstr',
    'where',
    'which',
    'tree',
    'stat',
    'get-childitem',
    'get-content',
    'select-string',
    'get-location',
    'test-path',
    'gci',
    'gc',
    'sls',
    'gl',
]);
const SAFE_GIT_SUBCOMMANDS = new Set([
    'status',
    'diff',
    'log',
    'show',
    'rev-parse',
    'ls-files',
    'blame',
    'branch',
    'tag',
    'describe',
]);
const UNSAFE_GIT_BRANCH_FLAGS = new Set([
    '-d',
    '-D',
    '-m',
    '-M',
    '-c',
    '-C',
    '--delete',
    '--move',
    '--copy',
]);
const UNSAFE_GIT_TAG_FLAGS = new Set(['-d', '-a', '-s', '-f', '--delete', '--annotate', '--sign']);
function stripQuotes(token) {
    if ((token.startsWith('"') && token.endsWith('"')) ||
        (token.startsWith("'") && token.endsWith("'"))) {
        return token.slice(1, -1);
    }
    return token;
}
function tokenizeSimpleSegment(seg) {
    const tokens = [];
    let cur = '';
    let quote = null;
    for (let i = 0; i < seg.length; i++) {
        const ch = seg[i];
        if (quote) {
            if (ch === quote) {
                quote = null;
            }
            cur += ch;
        }
        else if (ch === '"' || ch === "'") {
            quote = ch;
            cur += ch;
        }
        else if (/\s/.test(ch)) {
            if (cur.length > 0) {
                tokens.push(stripQuotes(cur));
                cur = '';
            }
        }
        else {
            cur += ch;
        }
    }
    if (cur.length > 0)
        tokens.push(stripQuotes(cur));
    return tokens;
}
function hasUnsafeShellOperators(cmd) {
    let quote = null;
    for (let i = 0; i < cmd.length; i++) {
        const ch = cmd[i];
        if (quote) {
            if (ch === '\\' && quote === '"') {
                i++;
                continue;
            }
            if (ch === quote) {
                quote = null;
            }
            else if (quote === '"' && (ch === '`' || (ch === '$' && cmd[i + 1] === '('))) {
                return true;
            }
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            continue;
        }
        if (ch === '>' || ch === '<' || ch === ';' || ch === '`' || ch === '\n' || ch === '\r') {
            return true;
        }
        if (ch === '$' && (cmd[i + 1] === '(' || cmd[i + 1] === '{')) {
            return true;
        }
        if (ch === '&') {
            if (cmd[i + 1] === '&') {
                i++; // '&&' is handled during segment splitting
                continue;
            }
            return true; // background '&' or '&>'
        }
    }
    return false;
}
function splitPipelineAndAnd(cmd) {
    const segments = [];
    let cur = '';
    let quote = null;
    for (let i = 0; i < cmd.length; i++) {
        const ch = cmd[i];
        if (quote) {
            if (ch === quote)
                quote = null;
            cur += ch;
            continue;
        }
        if (ch === '"' || ch === "'") {
            quote = ch;
            cur += ch;
            continue;
        }
        if (ch === '|') {
            if (cmd[i + 1] === '|')
                return []; // disallow '||' in read-only classifier
            if (cur.trim())
                segments.push(cur.trim());
            cur = '';
            continue;
        }
        if (ch === '&' && cmd[i + 1] === '&') {
            if (cur.trim())
                segments.push(cur.trim());
            cur = '';
            i++;
            continue;
        }
        cur += ch;
    }
    if (cur.trim())
        segments.push(cur.trim());
    return segments;
}
function isSingleSegmentReadOnly(segment) {
    const tokens = tokenizeSimpleSegment(segment);
    if (tokens.length === 0)
        return false;
    const binRaw = tokens[0];
    const bin = binRaw.replace(/^.*[/\\]/, '').toLowerCase();
    if (SAFE_READ_COMMANDS.has(bin)) {
        if (bin === 'tail' && tokens.some((t) => t === '-f' || t === '--follow')) {
            return false;
        }
        if (bin === 'sort' && tokens.some((t) => t === '-o' || t.startsWith('--output'))) {
            return false;
        }
        if (bin === 'findstr' || bin === 'grep' || bin === 'rg') {
            if (tokens.some((t) => t === '--pre' || t === '-z'))
                return false;
        }
        return true;
    }
    if (bin === 'git') {
        const sub = (tokens[1] ?? '').toLowerCase();
        if (!SAFE_GIT_SUBCOMMANDS.has(sub))
            return false;
        if (sub === 'branch') {
            return !tokens.slice(2).some((t) => UNSAFE_GIT_BRANCH_FLAGS.has(t));
        }
        if (sub === 'tag') {
            const rest = tokens.slice(2);
            if (rest.some((t) => UNSAFE_GIT_TAG_FLAGS.has(t)))
                return false;
            // Only allow `git tag` or `git tag -l ...` / `--list`
            return rest.length === 0 || rest.includes('-l') || rest.includes('--list');
        }
        return true;
    }
    // Strict version check commands
    if ((bin === 'node' || bin === 'npm' || bin === 'python' || bin === 'python3' || bin === 'tsc') &&
        tokens.length === 2 &&
        (tokens[1] === '-v' || tokens[1] === '--version')) {
        return true;
    }
    if (bin === 'npx' &&
        tokens.length === 3 &&
        tokens[1] === 'tsc' &&
        (tokens[2] === '-v' || tokens[2] === '--version')) {
        return true;
    }
    return false;
}
/** Detect interactive TUIs / hanging pagers / bare REPLs before running shell. */
export function detectBlockedInteractiveCommand(command) {
    const trimmed = command.trim();
    if (!trimmed)
        return 'Command must not be empty.';
    const segments = splitPipelineAndAnd(trimmed);
    const checkList = segments.length > 0 ? segments : [trimmed];
    for (const seg of checkList) {
        const tokens = tokenizeSimpleSegment(seg);
        if (tokens.length === 0)
            continue;
        const bin = tokens[0].replace(/^.*[/\\]/, '').toLowerCase();
        if (INTERACTIVE_EDITORS_AND_PAGERS.has(bin)) {
            return `Interactive command "${bin}" is blocked because it hangs in non-interactive agent mode.`;
        }
        if (bin === 'tail' && tokens.some((t) => t === '-f' || t === '--follow')) {
            return 'Streaming "tail -f" is blocked because it never terminates.';
        }
        if (BARE_REPLS.has(bin) && checkList.length === 1 && tokens.length === 1) {
            return `Bare interactive REPL "${bin}" is blocked. Pass -c / -e / a script file instead.`;
        }
    }
    return null;
}
/** Conservative static read-only shell command classifier. */
export function isReadOnlyShellCommand(command) {
    const trimmed = command.trim();
    if (!trimmed)
        return false;
    if (hasUnsafeShellOperators(trimmed))
        return false;
    const segments = splitPipelineAndAnd(trimmed);
    if (segments.length === 0)
        return false;
    return segments.every(isSingleSegmentReadOnly);
}
