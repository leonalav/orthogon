import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import React, { useContext, useEffect } from 'react';

export interface TerminalMouseEvent {
  button: number;
  col: number;
  row: number;
  pressed: boolean;
}

/**
 * Decodes X11/SGR mouse wheel events (`button` bit 6 set: 64 = wheel up, 65 = wheel down,
 * preserving modifier bits like Ctrl=16 / Shift=4 / Meta=8).
 */
export function getMouseWheelDirection(ev: TerminalMouseEvent): 'up' | 'down' | null {
  if (!ev.pressed) return null;
  if ((ev.button & 64) === 0) return null;
  const dir = ev.button & 3;
  if (dir === 0) return 'up';
  if (dir === 1) return 'down';
  return null;
}

export interface TerminalInputParserCallbacks {
  onPaste: (text: string) => void;
  onMouse: (ev: TerminalMouseEvent) => void;
  onPassthrough: (chunk: string) => void;
}

const PASTE_START = '\x1b[200~';
const PASTE_END = '\x1b[201~';
const SGR_MOUSE_PREFIX = '\x1b[<';

function longestSuffixPrefixMatch(haystack: string, needle: string): number {
  const maxCheck = Math.min(haystack.length, needle.length - 1);
  for (let len = maxCheck; len >= 1; len--) {
    if (haystack.endsWith(needle.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

/**
 * Stateful streaming parser extracting Bracketed Paste (`\x1b[200~...\x1b[201~`)
 * and SGR Mouse (`\x1b[<btn;col;rowM|m`) sequences across arbitrary chunk boundaries,
 * passing all remaining bytes through untouched.
 */
export function createTerminalInputParser(callbacks: TerminalInputParserCallbacks): {
  feed: (chunk: string) => void;
  flush: () => void;
} {
  let buffer = '';
  let inPaste = false;
  let pasteAccum = '';

  const emitPassthrough = (text: string) => {
    if (text.length > 0) callbacks.onPassthrough(text);
  };

  const feed = (chunk: string): void => {
    buffer += chunk;

    while (buffer.length > 0) {
      if (inPaste) {
        const endIdx = buffer.indexOf(PASTE_END);
        if (endIdx >= 0) {
          pasteAccum += buffer.slice(0, endIdx);
          buffer = buffer.slice(endIdx + PASTE_END.length);
          inPaste = false;
          const normalized = pasteAccum.replace(/\r\n?/g, '\n');
          pasteAccum = '';
          if (normalized.length > 0) {
            callbacks.onPaste(normalized);
          }
          continue;
        }
        // Hold back partial PASTE_END suffix in case it spans next chunk
        const hold = longestSuffixPrefixMatch(buffer, PASTE_END);
        if (hold > 0) {
          pasteAccum += buffer.slice(0, buffer.length - hold);
          buffer = buffer.slice(buffer.length - hold);
        } else {
          pasteAccum += buffer;
          buffer = '';
        }
        break;
      }

      const escIdx = buffer.indexOf('\x1b');
      if (escIdx < 0) {
        emitPassthrough(buffer);
        buffer = '';
        break;
      }
      if (escIdx > 0) {
        emitPassthrough(buffer.slice(0, escIdx));
        buffer = buffer.slice(escIdx);
      }

      // Now buffer starts with '\x1b'
      if (buffer.startsWith(PASTE_START)) {
        buffer = buffer.slice(PASTE_START.length);
        inPaste = true;
        pasteAccum = '';
        continue;
      }

      if (buffer.startsWith(SGR_MOUSE_PREFIX)) {
        const match = buffer.match(/^\x1b\[<(\d+);(\d+);(\d+)([Mm])/);
        if (match) {
          const button = Number.parseInt(match[1], 10);
          const col = Number.parseInt(match[2], 10);
          const row = Number.parseInt(match[3], 10);
          const pressed = match[4] === 'M';
          buffer = buffer.slice(match[0].length);
          callbacks.onMouse({ button, col, row, pressed });
          continue;
        }
        // Incomplete SGR mouse sequence? Wait if plausible prefix and short
        if (buffer.length < 24 && /^\x1b\[<[\d;]*$/.test(buffer)) {
          break;
        }
      }

      // Check if buffer could be a partial PASTE_START or SGR_MOUSE_PREFIX
      if (
        (buffer.length < PASTE_START.length && PASTE_START.startsWith(buffer)) ||
        (buffer.length < SGR_MOUSE_PREFIX.length && SGR_MOUSE_PREFIX.startsWith(buffer))
      ) {
        break;
      }

      // Regular escape sequence (e.g. arrow key \x1b[A or Esc alone): emit the '\x1b' byte + non-held remainder
      const nextEsc = buffer.indexOf('\x1b', 1);
      if (nextEsc < 0) {
        emitPassthrough(buffer);
        buffer = '';
        break;
      }
      emitPassthrough(buffer.slice(0, nextEsc));
      buffer = buffer.slice(nextEsc);
    }
  };

  const flush = (): void => {
    if (inPaste) {
      pasteAccum += buffer;
      buffer = '';
      inPaste = false;
      const normalized = pasteAccum.replace(/\r\n?/g, '\n');
      pasteAccum = '';
      if (normalized.length > 0) callbacks.onPaste(normalized);
      return;
    }
    if (buffer.length > 0) {
      emitPassthrough(buffer);
      buffer = '';
    }
  };

  return { feed, flush };
}

export interface TerminalInputBridge {
  inkStdin: NodeJS.ReadStream;
  onPaste: (listener: (text: string) => void) => () => void;
  onMouse: (listener: (ev: TerminalMouseEvent) => void) => () => void;
  enableBracketedPaste: () => void;
  setMouseTracking: (enabled: boolean) => void;
  dispose: () => void;
}

export function createTerminalInputBridge(
  realStdin: NodeJS.ReadStream,
  realStdout: NodeJS.WriteStream,
): TerminalInputBridge {
  const emitter = new EventEmitter();
  const proxy = new PassThrough() as PassThrough & {
    isTTY?: boolean;
    setRawMode?: (mode: boolean) => NodeJS.ReadStream;
    ref?: () => NodeJS.ReadStream;
    unref?: () => NodeJS.ReadStream;
  };
  proxy.isTTY = realStdin.isTTY;
  proxy.setRawMode = (mode: boolean) => {
    if (typeof realStdin.setRawMode === 'function') {
      realStdin.setRawMode(mode);
    }
    return proxy as unknown as NodeJS.ReadStream;
  };

  proxy.ref = () => {
    if (typeof realStdin.ref === 'function') realStdin.ref();
    return proxy as unknown as NodeJS.ReadStream;
  };
  proxy.unref = () => {
    if (typeof realStdin.unref === 'function') realStdin.unref();
    return proxy as unknown as NodeJS.ReadStream;
  };
  const origResume = proxy.resume.bind(proxy);
  const origPause = proxy.pause.bind(proxy);
  proxy.resume = () => {
    realStdin.resume();
    return origResume();
  };
  proxy.pause = () => {
    realStdin.pause();
    return origPause();
  };

  const parser = createTerminalInputParser({
    onPaste: (text) => emitter.emit('paste', text),
    onMouse: (ev) => emitter.emit('mouse', ev),
    onPassthrough: (chunk) => {
      proxy.write(chunk);
    },
  });

  const handleData = (raw: Buffer | string) => {
    const str = Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw);
    parser.feed(str);
  };
  realStdin.on('data', handleData);

  let bracketedEnabled = false;
  let mouseEnabled = false;

  const writeTty = (seq: string) => {
    if (!realStdout.isTTY) return;
    try {
      realStdout.write(seq);
    } catch {
      // ignore TTY write errors on teardown
    }
  };

  const enableBracketedPaste = () => {
    if (!realStdout.isTTY || bracketedEnabled) return;
    bracketedEnabled = true;
    writeTty('\x1b[?2004h');
  };

  const setMouseTracking = (enabled: boolean) => {
    if (!realStdout.isTTY || mouseEnabled === enabled) return;
    mouseEnabled = enabled;
    writeTty(enabled ? '\x1b[?1000h\x1b[?1006h' : '\x1b[?1000l\x1b[?1006l');
  };

  const dispose = () => {
    realStdin.off('data', handleData);
    parser.flush();
    if (mouseEnabled) {
      mouseEnabled = false;
      writeTty('\x1b[?1000l\x1b[?1006l');
    }
    if (bracketedEnabled) {
      bracketedEnabled = false;
      writeTty('\x1b[?2004l');
    }
    emitter.removeAllListeners();
  };

  return {
    inkStdin: proxy as unknown as NodeJS.ReadStream,
    onPaste: (listener) => {
      emitter.on('paste', listener);
      return () => emitter.off('paste', listener);
    },
    onMouse: (listener) => {
      emitter.on('mouse', listener);
      return () => emitter.off('mouse', listener);
    },
    enableBracketedPaste,
    setMouseTracking,
    dispose,
  };
}

/**
 * Wrap multi-line Ink TTY updates in DEC Synchronized Output (`\x1b[?2026h` ... `\x1b[?2026l`)
 * so terminals batch the erase + redraw into a single atomic paint with zero flicker.
 */
export function createSynchronizedStdout(stdout: NodeJS.WriteStream): NodeJS.WriteStream {
  if (!stdout.isTTY) return stdout;
  const origWrite = stdout.write.bind(stdout);
  return new Proxy(stdout, {
    get(target, prop, receiver) {
      if (prop === 'write') {
        return (
          chunk: string | Uint8Array,
          encodingOrCb?: BufferEncoding | ((err?: Error | null) => void),
          cb?: (err?: Error | null) => void,
        ): boolean => {
          const text =
            typeof chunk === 'string'
              ? chunk
              : Buffer.from(chunk).toString(
                  typeof encodingOrCb === 'string' ? encodingOrCb : 'utf8',
                );
          const shouldSync =
            text.length > 0 &&
            (text.includes('\n') || text.includes('\x1b[2K') || text.includes('\x1b[1A'));
          const wrapped = shouldSync ? `\x1b[?2026h${text}\x1b[?2026l` : text;
          if (typeof encodingOrCb === 'function') {
            return origWrite(wrapped, encodingOrCb);
          }
          if (encodingOrCb !== undefined) {
            return origWrite(wrapped, encodingOrCb, cb);
          }
          return origWrite(wrapped);
        };
      }
      const val = Reflect.get(target, prop, receiver);
      return typeof val === 'function' ? val.bind(target) : val;
    },
  });
}

export const TerminalInputContext = React.createContext<TerminalInputBridge | null>(null);

export function useTerminalPaste(
  handler: (text: string) => void,
  isActive = true,
): void {
  const bridge = useContext(TerminalInputContext);
  useEffect(() => {
    if (!bridge || !isActive) return;
    return bridge.onPaste(handler);
  }, [bridge, handler, isActive]);
}

export function useTerminalMouse(
  handler: (ev: TerminalMouseEvent) => void,
  isActive = true,
): void {
  const bridge = useContext(TerminalInputContext);
  useEffect(() => {
    if (!bridge || !isActive) return;
    return bridge.onMouse(handler);
  }, [bridge, handler, isActive]);
}
