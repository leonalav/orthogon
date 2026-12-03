import assert from 'node:assert/strict';
import os from 'node:os';
import test from 'node:test';
import { shellTool } from '../src/core/tools/builtin/shell.js';
import {
  htmlToMarkdown,
  htmlToText,
  validatePublicHttpUrl,
} from '../src/core/tools/builtin/webfetch.js';
import {
  parseDuckDuckGoHtml,
  parseDuckDuckGoInstantAnswer,
} from '../src/core/tools/builtin/websearch.js';
import { FileStateCache } from '../src/core/tools/fileState.js';
import {
  detectBlockedInteractiveCommand,
  isReadOnlyShellCommand,
} from '../src/core/tools/shellSafety.js';
import type { ToolExecutionContext } from '../src/core/tools/types.js';

function makeCtx(): ToolExecutionContext {
  return {
    workspaceCwd: os.tmpdir(),
    isSshWorkspace: false,
    sessionId: 'shell-test',
    mode: 'CODE',
    signal: new AbortController().signal,
    fileState: new FileStateCache(10),
  };
}

test('shellSafety distinguishes read-only commands from mutating, chained, redirected, or interactive ones', () => {
  assert.equal(isReadOnlyShellCommand('git status'), true);
  assert.equal(isReadOnlyShellCommand('git log --oneline -n 5 | head -n 3'), true);
  assert.equal(isReadOnlyShellCommand('ls && pwd'), true);

  assert.equal(isReadOnlyShellCommand('git status && rm -rf /'), false);
  assert.equal(isReadOnlyShellCommand('echo hi > a.txt'), false);
  assert.equal(isReadOnlyShellCommand('cat $(id)'), false);
  assert.equal(isReadOnlyShellCommand('git branch -D feature'), false);
  assert.equal(isReadOnlyShellCommand('npm test'), false);

  assert.ok(detectBlockedInteractiveCommand('vim src/App.tsx'));
  assert.ok(detectBlockedInteractiveCommand('tail -f app.log'));
  assert.ok(detectBlockedInteractiveCommand('python'));
  assert.equal(detectBlockedInteractiveCommand('node -v'), null);
});

test('shellTool executes commands and enforces timeout cleanly', async () => {
  const ctx = makeCtx();
  const echoRes = await shellTool.execute({ command: 'echo hello_orthogon' }, ctx);
  assert.equal(echoRes.isError, false);
  assert.ok(echoRes.output.includes('Exit code: 0'));
  assert.ok(echoRes.output.includes('hello_orthogon'));

  const sleepCmd =
    process.platform === 'win32'
      ? 'Start-Sleep -Seconds 10'
      : 'sleep 10';
  const t0 = Date.now();
  const timeoutRes = await shellTool.execute(
    { command: sleepCmd, timeout_ms: 1000 },
    ctx,
  );
  const elapsed = Date.now() - t0;
  assert.equal(timeoutRes.isError, true);
  assert.ok(timeoutRes.output.includes('timed out'));
  assert.ok(elapsed < 6000, `Expected timeout cleanup <6s, took ${elapsed}ms`);
});

test('webfetch URL validation blocks SSRF targets and HTML converter produces clean markdown/text', () => {
  assert.throws(() => validatePublicHttpUrl('http://127.0.0.1:8080'), /Blocked/);
  assert.throws(() => validatePublicHttpUrl('http://localhost/admin'), /Blocked/);
  assert.throws(() => validatePublicHttpUrl('http://169.254.169.254/latest/meta-data'), /Blocked/);
  assert.throws(() => validatePublicHttpUrl('http://user:pass@example.com'), /credentials/);
  assert.throws(() => validatePublicHttpUrl('file:///etc/passwd'), /Unsupported/);

  const valid = validatePublicHttpUrl('https://example.com/docs');
  assert.equal(valid.hostname, 'example.com');

  const html = `
    <html><head><script>alert(1)</script><style>body{}</style></head>
    <body>
      <nav>Menu</nav>
      <h1>Title &amp; Guide</h1>
      <p>Read <a href="https://example.com/api">the API</a> and run <code>npm test</code>.</p>
      <pre><code>const x = 1;</code></pre>
      <ul><li>First</li><li>Second</li></ul>
    </body></html>
  `;
  const md = htmlToMarkdown(html);
  assert.ok(!md.includes('alert(1)'));
  assert.ok(!md.includes('Menu'));
  assert.ok(md.includes('# Title & Guide'));
  assert.ok(md.includes('[the API](https://example.com/api)'));
  assert.ok(md.includes('`npm test`'));
  assert.ok(md.includes('- First'));

  const txt = htmlToText(html);
  assert.ok(txt.includes('Title & Guide'));
  assert.ok(!txt.includes('alert(1)'));
});

test('websearch parses DuckDuckGo HTML uddg links and Instant Answer JSON fallback', () => {
  const html = `
    <div class="result">
      <a rel="nofollow" class="result__a" href="//duckduckgo.com/l/?uddg=https%3A%2F%2Ftypescriptlang.org%2Fdocs&rut=abc">TypeScript Docs</a>
      <a class="result__snippet" href="#">Official TypeScript handbook &amp; reference.</a>
    </div>
    <div class="result">
      <a rel="nofollow" class="result__a" href="https://nodejs.org/api/">Node.js API</a>
      <div class="result__snippet">Built-in modules documentation.</div>
    </div>
  `;
  const parsed = parseDuckDuckGoHtml(html, 5);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].title, 'TypeScript Docs');
  assert.equal(parsed[0].url, 'https://typescriptlang.org/docs');
  assert.equal(parsed[0].snippet, 'Official TypeScript handbook & reference.');
  assert.equal(parsed[1].url, 'https://nodejs.org/api/');

  const ia = parseDuckDuckGoInstantAnswer(
    {
      Heading: 'DuckDuckGo',
      AbstractText: 'Privacy search engine.',
      AbstractURL: 'https://duckduckgo.com/',
      RelatedTopics: [
        { Text: 'DDG Lite - Lightweight search', FirstURL: 'https://lite.duckduckgo.com/' },
      ],
    },
    5,
  );
  assert.equal(ia.length, 2);
  assert.equal(ia[0].title, 'DuckDuckGo');
  assert.equal(ia[1].title, 'DDG Lite');
});
