import assert from 'node:assert/strict';
import test from 'node:test';
import {
  parseInlineTokens,
  parseMarkdownBlocks,
} from '../src/ui/components/MarkdownText.js';

test('parseInlineTokens handles bold, italic, code, strike, links, nested bold+code, and preserves snake_case', () => {
  const nested = parseInlineTokens('Project in **`A:\\orthogon`** uses *Ink* and ~~old~~ [docs](https://example.com).');
  assert.equal(nested[1].type, 'bold');
  if (nested[1].type === 'bold') {
    assert.equal(nested[1].children[0].type, 'code');
    if (nested[1].children[0].type === 'code') {
      assert.equal(nested[1].children[0].text, 'A:\\orthogon');
    }
  }
  assert.ok(nested.some((t) => t.type === 'italic'));
  assert.ok(nested.some((t) => t.type === 'strike'));
  assert.ok(nested.some((t) => t.type === 'link' && t.label === 'docs'));

  // snake_case identifiers must NOT be turned into italics
  const snake = parseInlineTokens('Call my_long_variable_name and _real italic_ here.');
  assert.equal(snake[0].type, 'text');
  if (snake[0].type === 'text') {
    assert.ok(snake[0].text.includes('my_long_variable_name'));
  }
  assert.ok(snake.some((t) => t.type === 'italic'));
});

test('parseMarkdownBlocks parses headings, lists, blockquotes, tables, and closed/unclosed code fences', () => {
  const md = [
    '### What it does',
    '',
    '- **React & Ink** UI',
    '1. First step',
    '> Helpful note',
    '',
    '| Mode | Access |',
    '| --- | --- |',
    '| CODE | Read/Write |',
    '',
    '```ts',
    'const x = 1;',
  ].join('\n');

  const blocks = parseMarkdownBlocks(md);
  assert.equal(blocks[0].type, 'heading');
  if (blocks[0].type === 'heading') {
    assert.equal(blocks[0].level, 3);
  }
  assert.ok(blocks.some((b) => b.type === 'bullet'));
  assert.ok(blocks.some((b) => b.type === 'ordered' && b.marker === '1.'));
  assert.ok(blocks.some((b) => b.type === 'blockquote'));
  assert.ok(blocks.some((b) => b.type === 'table' && b.headers.length === 2 && b.rows.length === 1));
  const codeBlock = blocks.find((b) => b.type === 'code');
  assert.ok(codeBlock && codeBlock.type === 'code' && codeBlock.lang === 'ts' && codeBlock.lines[0] === 'const x = 1;');
});
