import { spawn } from 'node:child_process';
import { AsyncLocalStorage } from 'node:async_hooks';
import { fileURLToPath } from 'node:url';
const timeoutMs = 120_000;
const maxOutputBytes = 256 * 1024 * 1024;
const helperScope = new AsyncLocalStorage();
export function inEngineerHelperScope(signal, work) {
    return helperScope.run(signal, work);
}
export function runEngineerHelper(script, bytes, args, timeout = timeoutMs, signal) {
    const scope = helperScope.getStore();
    if (scope)
        signal = signal ? AbortSignal.any([scope, signal]) : scope;
    const helper = fileURLToPath(new URL('../../../scripts/engineer/' + script, import.meta.url));
    return new Promise((resolve, reject) => {
        signal?.throwIfAborted();
        const python = process.env.ENGINEER_PDF_PYTHON || (process.platform === 'win32' ? 'python' : 'python3');
        const child = spawn(python, ['-B', helper, ...args], {
            stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true, signal,
        });
        const chunks = [];
        let received = 0;
        const stop = (message) => {
            child.kill();
            reject(new Error(message));
        };
        const timer = setTimeout(() => stop('Local reader timed out. Try a smaller source or region.'), timeout);
        child.stdout.on('data', (chunk) => {
            received += chunk.length;
            if (received > maxOutputBytes)
                stop('Local reader exceeded its output limit. Try a smaller source or region.');
            else
                chunks.push(chunk);
        });
        child.stdin.on('error', error => {
            if (error.code !== 'EPIPE')
                stop('Could not send bytes to the local reader. Check the Python installation.');
        });
        child.on('error', () => {
            clearTimeout(timer);
            if (signal?.aborted) {
                reject(signal.reason);
                return;
            }
            reject(new Error('Cannot start the local reader. Set ENGINEER_PDF_PYTHON to the Python executable with the engineering requirements installed.'));
        });
        child.on('close', code => {
            clearTimeout(timer);
            if (code !== 0) {
                reject(new Error('Local reader exited early (' + script + '). Check the Python installation or re-export the source.'));
                return;
            }
            resolve(Buffer.concat(chunks));
        });
        child.stdin.end(bytes);
    });
}
export function createPdfAdapter(options = {}) {
    return async ({ bytes }) => {
        const result = await runEngineerHelper('pdf_extract.py', bytes, [JSON.stringify(options)]);
        try {
            return JSON.parse(result.toString('utf8'));
        }
        catch {
            throw new Error('PDF helper returned invalid extraction data. Check the installed parser and re-export the PDF.');
        }
    };
}
