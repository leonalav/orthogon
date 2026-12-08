import assert from 'node:assert/strict';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import React from 'react';
import { render } from 'ink';
import { createEmptyConfig } from '../src/core/config.js';
import { ConfigureScreen } from '../src/ui/screens/ConfigureScreen.js';
import {
  createTerminalInputBridge,
  TerminalInputContext,
} from '../src/ui/terminalInput.js';

function stripAnsi(s: string): string {
  return s.replace(/\x1b\[[0-9;?]*[a-zA-Z]/g, '');
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 40));

test('ConfigureScreen accepts bracketed paste in endpoint and API key fields', async () => {
  const stdout = new PassThrough() as PassThrough & { columns: number; rows: number };
  stdout.columns = 100;
  stdout.rows = 30;
  const stdin = new PassThrough() as PassThrough & {
    isTTY: boolean;
    setRawMode: () => void;
    ref: () => void;
    unref: () => void;
  };
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  stdin.ref = () => {};
  stdin.unref = () => {};

  let output = '';
  stdout.on('data', (chunk: Buffer) => {
    output += chunk.toString('utf8');
  });

  const bridge = createTerminalInputBridge(
    stdin as unknown as NodeJS.ReadStream,
    stdout as unknown as NodeJS.WriteStream,
  );
  const instance = render(
    React.createElement(
      TerminalInputContext.Provider,
      { value: bridge },
      React.createElement(ConfigureScreen, {
        config: createEmptyConfig(),
        termCols: 100,
        termRows: 30,
        onSaveProvider: () => {},
        onCancel: () => {},
      }),
    ),
    {
      stdin: bridge.inkStdin,
      stdout: stdout as unknown as NodeJS.WriteStream,
      debug: true,
      exitOnCtrlC: false,
    },
  );

  try {
    await tick();
    for (let i = 0; i < 5; i++) {
      stdin.write('\x1b[B');
      await tick();
    }
    stdin.write('\r');
    await tick();

    const endpoint = 'https://pasted.example.test/v1';
    stdin.write(`\x1b[200~${endpoint}\x1b[201~`);
    await tick();
    assert.ok(stripAnsi(output).includes(endpoint), 'pasted endpoint was discarded');

    stdin.write('\r');
    await tick();
    stdin.write('\x1b[200~sk-pasted-secret\r\n\x1b[201~');
    await tick();
    stdin.write('\t');
    await tick();
    assert.ok(stripAnsi(output).includes('sk-pasted-secret'), 'pasted API key was discarded');
  } finally {
    instance.unmount();
    bridge.dispose();
  }
});
