import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { createEmptyConfig } from '../config.js';
import { startEngineerRun } from './controller.js';
import { captureHandIn, outputContract } from './handIn.js';
import { paginate, sha256 } from './pagination.js';
const maxFrame = 16 * 1024 * 1024;
const maxTransfer = 10_000_000;
const isRecord = (value) => !!value && typeof value === 'object' && !Array.isArray(value);
const shellQuote = (value) => "'" + value.replaceAll("'", "'\\''") + "'";
const safeText = (value) => typeof value === 'string' && value.length > 0 &&
    !value.includes('\0') && !/[\uD800-\uDFFF]/u.test(value);
const safePath = (value) => safeText(value) && !value.includes('\\') &&
    !value.split('/').some(part => part === '..' || part === '.');
function parseTask(frame) {
    const limits = frame.limits;
    if (frame.type !== 'task' || frame.protocol !== 1 || !safeText(frame.session) ||
        !safeText(frame.instruction) || !safePath(frame.workdir) || !frame.workdir.startsWith('/') || !isRecord(limits) ||
        !Array.isArray(frame.mcp_servers))
        throw new Error('Invalid PLE task frame.');
    const agent = limits.agent_timeout_sec;
    const write = limits.max_write_bytes ?? maxTransfer;
    if (agent !== null && (typeof agent !== 'number' || !Number.isSafeInteger(agent) || agent < 1))
        throw new Error('Invalid PLE task deadline.');
    if (typeof write !== 'number' || !Number.isSafeInteger(write) || write < 1)
        throw new Error('Invalid PLE write limit.');
    const names = new Set();
    const servers = frame.mcp_servers.map(server => {
        if (!isRecord(server) || !safeText(server.name) || !safeText(server.url) ||
            server.transport !== 'streamable-http' || names.has(server.name))
            throw new Error('Invalid advertised task tool.');
        const url = new URL(server.url);
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash ||
            /[\\;]|%(?:2f|5c|3b)/i.test(url.pathname))
            throw new Error('Invalid advertised tool URL.');
        names.add(server.name);
        return { name: server.name, url: server.url };
    });
    return { instruction: frame.instruction, workdir: frame.workdir, agentTimeoutSec: agent,
        maxWriteBytes: Math.min(maxTransfer, write), servers };
}
class Channel {
    socket;
    id = 0;
    terminal = false;
    pending = new Map();
    abort = new AbortController();
    constructor(socket) {
        this.socket = socket;
    }
    send(frame) {
        if (this.terminal || this.socket.readyState !== WebSocket.OPEN)
            return;
        const data = JSON.stringify(frame);
        if (Buffer.byteLength(data) > maxFrame)
            throw new Error('PLE frame exceeds the protocol limit.');
        this.socket.send(data);
    }
    finish(frame) {
        if (this.terminal)
            return;
        this.send(frame);
        this.terminal = true;
        this.stop();
        this.socket.close();
    }
    stop() {
        this.abort.abort();
        for (const call of this.pending.values())
            call.fail(new Error('PLE session stopped.'));
        this.pending.clear();
    }
    receive(frame) {
        if (typeof frame.id !== 'string' || frame.type !== 'result')
            return;
        this.pending.get(frame.id)?.finish(frame);
    }
    request(frame, signal) {
        signal.throwIfAborted();
        this.abort.signal.throwIfAborted();
        if (this.pending.size >= 8)
            throw new Error('Too many concurrent PLE requests.');
        const id = String(++this.id);
        return new Promise((resolve, reject) => {
            const cancel = () => fail(signal.reason);
            const cleanup = () => {
                this.pending.delete(id);
                signal.removeEventListener('abort', cancel);
            };
            const fail = (error) => { cleanup(); reject(error); };
            this.pending.set(id, { fail, finish: reply => {
                    cleanup();
                    if (reply.ok === false)
                        reject(new Error('Evaluator rejected the task request.'));
                    else
                        resolve(reply);
                } });
            signal.addEventListener('abort', cancel, { once: true });
            try {
                this.send({ ...frame, id });
            }
            catch (error) {
                fail(error);
            }
        });
    }
}
function decode(value) {
    if (typeof value !== 'string')
        throw new Error('Expected evaluator bytes.');
    const bytes = Buffer.from(value, 'base64');
    if (bytes.toString('base64') !== value)
        throw new Error('Invalid evaluator Base64.');
    return bytes;
}
function mcpRpc(channel, server) {
    let serial = 0;
    const headers = { 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' };
    async function request(method, params, signal) {
        const id = method === 'notifications/initialized' ? undefined : ++serial;
        const body_b64 = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params })).toString('base64');
        const reply = await channel.request({ type: 'http', method: 'POST', url: server.url, headers, body_b64 }, signal);
        if (reply.truncated || typeof reply.status !== 'number' || reply.status < 200 || reply.status >= 300)
            throw new Error('Task MCP HTTP request failed.');
        if (isRecord(reply.headers))
            for (const [key, value] of Object.entries(reply.headers)) {
                if (key.toLowerCase() === 'mcp-session-id' && typeof value === 'string')
                    headers['Mcp-Session-Id'] = value;
            }
        if (id === undefined)
            return {};
        const text = decode(reply.body_b64).toString('utf8').trim();
        const chunks = text.startsWith('{') ? [text] : text.split(/\r?\n\r?\n/).map(block => block.split(/\r?\n/).filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')).filter(Boolean);
        for (const chunk of chunks) {
            const frame = JSON.parse(chunk);
            if (!isRecord(frame) || frame.id !== id)
                continue;
            if (!isRecord(frame.result) || frame.error)
                throw new Error('Task MCP returned a tool error.');
            return frame.result;
        }
        throw new Error('Task MCP response did not match the request.');
    }
    let initialized;
    return async (method, data, signal) => {
        initialized ??= (async () => {
            const result = await request('initialize', { protocolVersion: '2025-03-26', capabilities: {},
                clientInfo: { name: 'orthogonalis', version: '0.1.0' } }, signal);
            if (typeof result.protocolVersion !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(result.protocolVersion))
                throw new Error('Invalid negotiated MCP protocol version.');
            headers['MCP-Protocol-Version'] = result.protocolVersion;
            return request('notifications/initialized', undefined, signal);
        })().catch(error => { initialized = undefined; throw error; });
        await initialized;
        return request(method, data, signal);
    };
}
function taskTool(channel, servers) {
    if (!servers.length)
        return;
    const clients = new Map(servers.map(server => [server.name, mcpRpc(channel, server)]));
    const catalogs = new Map();
    return {
        name: 'engineer_task_tool',
        description: 'List or call tools from a task application advertised by the evaluator. Use action list before call and use only names returned by list.',
        inputSchema: { type: 'object', properties: {
                server: { type: 'string', enum: [...clients.keys()] }, action: { type: 'string', enum: ['list', 'call'] },
                name: { type: 'string' }, arguments: { type: 'object' }, continuation: { type: 'string' }, budget: { type: 'integer' },
            }, required: ['server', 'action'], additionalProperties: false },
        activityKind: 'read',
        isReadOnly: () => false,
        isConcurrencySafe: () => false,
        execute: async (input, context) => {
            const name = String(input.server);
            const rpc = clients.get(name);
            try {
                if (!rpc)
                    throw new Error('Task MCP server is not advertised.');
                let value;
                if (input.action === 'list') {
                    value = await rpc('tools/list', undefined, context.signal);
                    if (!Array.isArray(value.tools))
                        throw new Error('Invalid task tool catalog.');
                    catalogs.set(name, new Set(value.tools.filter(isRecord).map(item => String(item.name))));
                }
                else {
                    if (input.action !== 'call' || !catalogs.get(name)?.has(String(input.name)))
                        throw new Error('Task tool is not advertised.');
                    value = await rpc('tools/call', { name: input.name, arguments: input.arguments ?? {} }, context.signal);
                    if (value.isError)
                        throw new Error('Task tool reported a failure.');
                }
                const body = JSON.stringify(value);
                return { output: paginate([{ fileId: name, recordIndex: 0, record: { kind: 'text', text: body }, start: 0, end: body.length }], sha256(body).slice(0, 24), input.continuation, input.budget), activityTitle: 'Task application', skipOutputTruncation: true };
            }
            catch (error) {
                return { output: JSON.stringify({ error: error instanceof Error ? error.message : 'Task tool failed.' }),
                    activityTitle: 'Task application', isError: true };
            }
        },
    };
}
function logPle(event, data) {
    try {
        process.stderr.write(`[ple-diag] ${JSON.stringify({ event, ...data })}\n`);
    }
    catch { /* ignore stderr write failures */ }
}
function taskExecTool(channel, task) {
    return {
        name: 'engineer_task_exec',
        description: 'Run a shell command inside the task container working directory to test or validate deliverables.',
        inputSchema: {
            type: 'object',
            properties: {
                command: { type: 'string', description: 'Shell command to execute in the task working directory.' },
                timeout_sec: { type: 'integer', minimum: 1, maximum: 300, description: 'Command timeout in seconds (1-300, default 120).' },
                continuation: { type: 'string' },
                budget: { type: 'integer', minimum: 16 },
            },
            required: ['command'],
            additionalProperties: false,
        },
        activityKind: 'run',
        isReadOnly: () => false,
        isConcurrencySafe: () => false,
        execute: async (input, context) => {
            try {
                if (!safeText(input.command))
                    throw new Error('Provide a non-empty command string.');
                const rawTimeout = typeof input.timeout_sec === 'number' && Number.isFinite(input.timeout_sec) ? Math.trunc(input.timeout_sec) : 120;
                const timeout_sec = Math.max(1, Math.min(300, rawTimeout));
                const reply = await channel.request({
                    type: 'exec',
                    command: 'cd ' + shellQuote(task.workdir) + ' && ' + input.command,
                    timeout_sec,
                }, context.signal);
                const body = JSON.stringify({
                    exit_code: reply.exit_code,
                    output: String(reply.output ?? ''),
                    truncated: Boolean(reply.truncated),
                    timed_out: Boolean(reply.timed_out),
                });
                return {
                    output: paginate([{ fileId: 'exec', recordIndex: 0, record: { kind: 'text', text: body }, start: 0, end: body.length }], sha256(body).slice(0, 24), input.continuation, input.budget),
                    activityTitle: 'Task command',
                    skipOutputTruncation: true,
                };
            }
            catch (error) {
                return {
                    output: JSON.stringify({ error: error instanceof Error ? error.message : 'Task command failed.' }),
                    activityTitle: 'Task command',
                    isError: true,
                };
            }
        },
    };
}
function delivers(task) {
    const paths = outputContract(captureHandIn(task.instruction)).paths;
    return (name) => {
        const matching = paths.find(candidate => safePath(candidate) &&
            (candidate.replace(/^\//, '') === name || (candidate.endsWith('/') && name.startsWith(candidate.replace(/^\//, '')))));
        return matching && path.posix.resolve(task.workdir, matching.startsWith('/') ? '/' + name : name);
    };
}
export function startPleServer(options) {
    if (options.localModel) {
        const declaration = requireLocalModel(options.submissionYaml);
        if (options.localModel.api !== declaration || declaration !== 'openai-compatible/' + options.binding.modelRef.modelId)
            throw new Error('PLE Lab requires the declared OpenAI-compatible model.');
        const endpoint = (value) => {
            const url = new URL(value);
            if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash)
                throw new Error('Invalid PLE Lab model endpoint.');
            return url.href.replace(/\/+$/, '');
        };
        if (options.binding.provider.kind !== 'custom' ||
            endpoint(options.binding.provider.baseUrl) !== endpoint(options.localModel.approvedEndpoint))
            throw new Error('PLE Lab requires the approved endpoint.');
    }
    const server = new WebSocketServer({ port: options.port, host: options.host, maxPayload: maxFrame, perMessageDeflate: false });
    server.on('connection', socket => {
        const channel = new Channel(socket);
        let admitted = false;
        let malformed = 0;
        const written = new Map();
        const summary = () => written.size ? 'Completed files: ' + [...written.keys()].sort().join(', ') : 'No files confirmed in the task container.';
        const cancel = () => channel.finish({ type: 'done', final_message: 'Cancelled. ' + summary() });
        socket.on('close', () => channel.stop());
        socket.on('error', () => channel.stop());
        socket.on('message', (data, binary) => {
            let frame;
            try {
                if (!binary)
                    frame = JSON.parse(data.toString());
            }
            catch { /* counted below */ }
            if (!isRecord(frame)) {
                if (++malformed >= 20)
                    channel.finish({ type: 'error', message: 'Too many malformed PLE frames.' });
                return;
            }
            if (frame.type === 'cancel') {
                cancel();
                return;
            }
            if (admitted) {
                channel.receive(frame);
                return;
            }
            let task;
            try {
                task = parseTask(frame);
            }
            catch {
                channel.finish({ type: 'error', message: 'Invalid PLE task admission.' });
                return;
            }
            admitted = true;
            // Record receipt before local filesystem setup so resuming or staging never gains time.
            const received = process.hrtime.bigint();
            void run(task, received).catch(error => {
                logPle('run_error', {
                    message: error instanceof Error ? error.message : String(error),
                    written: [...written.keys()].sort(),
                });
                channel.finish({ type: 'error', message: 'Engineering run stopped before Hand-in. ' + summary() });
            });
        });
        async function run(task, received) {
            const job = path.join(options.runsRoot, randomUUID());
            const outputRoot = path.join(job, 'output');
            const runDir = path.join(job, 'run');
            await fs.mkdir(outputRoot, { recursive: true, mode: 0o700 });
            const contract = outputContract(captureHandIn(task.instruction));
            logPle('task_start', {
                workdir: task.workdir,
                timeoutSec: task.agentTimeoutSec,
                model: options.binding.modelRef.modelId,
                configuration: options.settings?.configuration ?? 'A4',
                profile: options.localModel ? 'lab' : 'contest',
                contractPaths: contract.paths,
                contractConflicts: contract.conflicts,
            });
            const locate = delivers(task);
            const acknowledged = new Set();
            let loggedTransitions = 0;
            const exec = async (command, signal) => {
                const result = await channel.request({ type: 'exec', command, timeout_sec: 30 }, signal);
                if (result.exit_code !== 0 || result.truncated || result.timed_out)
                    throw new Error('Task-container command failed.');
                return String(result.output ?? '');
            };
            const result = await startEngineerRun({
                ...options.settings,
                runDir, outputRoot, task: task.instruction, agentTimeoutSec: task.agentTimeoutSec,
                profile: options.localModel ? { kind: 'lab', defaultBinding: options.binding.alias }
                    : { kind: 'contest', binding: options.binding.alias, submissionYaml: options.submissionYaml,
                        approvedEndpoint: options.binding.provider.baseUrl },
            }, {
                config: createEmptyConfig(), bindings: [options.binding], llmRunner: options.llmRunner,
                signal: channel.abort.signal, startedAt: Number(received / 1000000n),
                prepareInputs: async (signal) => {
                    const listing = await exec('find ' + shellQuote(task.workdir) + ' -type f -size -10000001c -print0', signal);
                    const files = listing.split('\0').filter(name => safePath(name) && name.startsWith(task.workdir.replace(/\/$/, '') + '/') &&
                        !name.split('/').some(part => part.startsWith('.') && part.length > 1) &&
                        !locate(path.posix.relative(task.workdir, name)) && !locate(name.replace(/^\//, '')));
                    const inputs = [];
                    let total = 0;
                    for (let i = 0; i < files.length; i += 4) {
                        const batch = await Promise.all(files.slice(i, i + 4).map(async (name) => {
                            const reply = await channel.request({ type: 'read_file', path: name }, signal).catch(() => undefined);
                            if (!reply || reply.truncated)
                                return undefined;
                            return { relativePath: name.replace(/^\//, ''), bytes: decode(reply.content_b64) };
                        }));
                        for (const entry of batch)
                            if (entry) {
                                total += entry.bytes.length;
                                if (total > 128 * 1024 * 1024)
                                    throw new Error('Task sources exceed the local index limit.');
                                inputs.push(entry);
                            }
                    }
                    return inputs;
                },
                syncOutputs: async (files, signal) => {
                    const present = new Set();
                    for (const file of files) {
                        const destination = locate(file.path);
                        if (!destination)
                            continue;
                        present.add(destination);
                        if (written.get(destination) === file.sha256)
                            continue;
                        const bytes = await fs.readFile(path.join(outputRoot, file.path));
                        if (sha256(bytes) !== file.sha256)
                            throw new Error('Deliverable changed before publication.');
                        if (bytes.length <= task.maxWriteBytes) {
                            const reply = await channel.request({ type: 'write_file', path: destination, append: false,
                                content_b64: bytes.toString('base64') }, signal);
                            if (reply.size !== undefined && reply.size !== bytes.length)
                                throw new Error('Task deliverable size mismatch.');
                        }
                        else {
                            const temporary = '/tmp/ortho-' + randomUUID();
                            for (let offset = 0; offset < bytes.length; offset += task.maxWriteBytes)
                                await channel.request({ type: 'write_file', path: temporary, append: offset !== 0,
                                    content_b64: bytes.subarray(offset, offset + task.maxWriteBytes).toString('base64') }, signal);
                            await exec('mkdir -p -- ' + shellQuote(path.posix.dirname(destination)) + ' && mv -- ' +
                                shellQuote(temporary) + ' ' + shellQuote(destination), signal);
                        }
                        written.set(destination, file.sha256);
                    }
                    for (const name of written.keys())
                        if (!present.has(name)) {
                            await exec('rm -f -- ' + shellQuote(name), signal);
                            written.delete(name);
                        }
                },
                taskTool: taskTool(channel, task.servers),
                taskTools: [taskExecTool(channel, task)],
                onToolError: (stage, toolName, output) => {
                    logPle('tool_error', { stage, toolName, error: output.slice(0, 200) });
                },
                onModelError: info => {
                    logPle('model_error', {
                        stage: info.stage,
                        kind: info.kind,
                        ...(info.attempt !== undefined ? { attempt: info.attempt } : {}),
                        ...(info.maxRetries !== undefined ? { maxRetries: info.maxRetries } : {}),
                        ...(info.waitMs !== undefined ? { waitMs: info.waitMs } : {}),
                        ...(info.retryable !== undefined ? { retryable: info.retryable } : {}),
                        error: info.error.replace(/\s+/g, ' ').trim().slice(0, 300),
                    });
                },
                onChange: state => {
                    while (loggedTransitions < state.transitions.length) {
                        const tr = state.transitions[loggedTransitions++];
                        logPle('transition', { from: tr.from, to: tr.to, reason: tr.reason, elapsedMs: tr.elapsedMs });
                    }
                    state.spend.attempts.forEach((attempt, index) => {
                        if (!attempt.usage || acknowledged.has(index))
                            return;
                        acknowledged.add(index);
                        channel.send({ type: 'usage', model: attempt.model, input_tokens: attempt.usage.inputTokens,
                            output_tokens: attempt.usage.outputTokens + attempt.usage.reasoningTokens,
                            cache_read_tokens: attempt.usage.cacheReadTokens, cache_write_tokens: attempt.usage.cacheWriteTokens });
                    });
                },
            });
            const elapsed = Number((process.hrtime.bigint() - received) / 1000000n);
            const failures = result.manifest?.failures.length ?? result.issues.length;
            logPle('run_done', {
                elapsedMs: elapsed,
                stop: result.stop ?? null,
                issues: result.issues,
                written: [...written.keys()].sort(),
                attempts: result.spend.attempts.length,
                tokens: result.spend.tokens,
                manifestStatus: result.manifest?.status ?? null,
                manifestFailures: result.manifest?.failures ?? [],
                outputs: result.manifest?.outputs.map(o => ({ path: o.path, status: o.status, diagnostic: o.diagnostic })) ?? [],
            });
            const finalPath = '/final_message.md';
            const final = written.has(finalPath) ? await fs.readFile(path.join(outputRoot, 'final_message.md'), 'utf8') : '';
            channel.finish({ type: 'done', final_message: (final.slice(0, 20_000) + '\n' + summary() +
                    ' Hand-in: ' + failures + ' outstanding. Time: ' + Math.round(elapsed / 1000) + 's.').trim() });
        }
    });
    return server;
}
function requireLocalModel(submissionYaml) {
    const text = readFileSync(submissionYaml, 'utf8').replace(/^\uFEFF/, '');
    const declarations = text.split(/\r?\n/).filter(line => /^model_api\s*:/.test(line));
    const match = /^model_api\s*:\s*(?:(['"])(openai-compatible\/[a-z\d_./:-]+)\1|(openai-compatible\/[a-z\d_./:-]+))\s*(?:#.*)?$/i.exec(declarations[0] ?? '');
    if (declarations.length !== 1 || !match)
        throw new Error('PLE Lab requires one declared OpenAI-compatible model.');
    return match[2] ?? match[3];
}
export async function serveConfiguredPle(submissionYaml, signal, settingsFile) {
    const { MODEL_API, MODEL_NAME, MODEL_BASE_URL, MODEL_API_KEY } = process.env;
    const port = Number(process.env.PORT ?? 8765);
    const local = MODEL_API === 'openai-compatible/' + MODEL_NAME;
    if (!submissionYaml || (!local && MODEL_API !== 'google-cloud/' + MODEL_NAME) || !MODEL_NAME || !MODEL_BASE_URL || !MODEL_API_KEY ||
        !Number.isSafeInteger(port) || port < 1 || port > 65535)
        throw new Error('Supply submission.yaml and the PLE model environment.');
    const id = 'ple';
    const binding = { alias: id, modelRef: { key: id + '::' + MODEL_NAME, modelId: MODEL_NAME,
            providerId: id, providerName: 'PLE inference' }, provider: { id, name: 'PLE inference', kind: 'custom',
            baseUrl: MODEL_BASE_URL, apiKey: MODEL_API_KEY, selectedModels: [MODEL_NAME] } };
    const runsRoot = process.env.ENGINEER_PLE_RUNS_ROOT ?? path.join(os.tmpdir(), 'orthogon-ple');
    const settings = settingsFile ? JSON.parse(await fs.readFile(settingsFile, 'utf8')) : undefined;
    await fs.mkdir(runsRoot, { recursive: true, mode: 0o700 });
    const server = startPleServer({ port, host: '0.0.0.0', runsRoot, binding, submissionYaml, settings,
        localModel: local ? { api: MODEL_API, approvedEndpoint: MODEL_BASE_URL } : undefined });
    const stop = () => { for (const client of server.clients)
        client.terminate(); server.close(); };
    signal.addEventListener('abort', stop, { once: true });
    if (signal.aborted)
        stop();
    try {
        await new Promise((resolve, reject) => { server.once('close', resolve); server.once('error', reject); });
    }
    finally {
        signal.removeEventListener('abort', stop);
    }
}
