import path from 'node:path';
import { readArtifactText, writeJsonArtifact } from './stateStore.js';
const MAX_OBSERVATIONS = 12;
const MAX_EXCERPT = 1_600;
const INSPECTION_TOOLS = new Set(['read', 'glob', 'grep', 'lsp']);
export function createPlanningEvidence(workspace, runDir) {
    const artifact = 'plan_observations';
    const evidence = new Map();
    try {
        const saved = JSON.parse(readArtifactText(workspace, path.join(runDir, 'artifacts', `${artifact}.json`)));
        if (Array.isArray(saved))
            for (const row of saved.slice(-MAX_OBSERVATIONS)) {
                if (typeof row?.source === 'string' && typeof row?.content === 'string')
                    evidence.set(row.source, row);
            }
    }
    catch { /* older runs have no observed evidence */ }
    let dirty = false;
    return {
        collect(messages) {
            let batch = new Map();
            for (const msg of messages) {
                if (msg.role !== 'tool') {
                    batch = msg.role === 'assistant' ? new Map(msg.toolCalls?.map((call) => [call.id, call])) : new Map();
                    continue;
                }
                const call = batch.get(msg.toolCallId);
                if (!call || msg.isError || !INSPECTION_TOOLS.has(call.name) || msg.toolName !== call.name ||
                    !msg.content.trim() || /^\[(?:Earlier|File content unchanged)|unchanged since/i.test(msg.content))
                    continue;
                const source = `${call.name} ${JSON.stringify(call.arguments)}`.slice(0, 240);
                const content = msg.content.length > MAX_EXCERPT ? msg.content.slice(0, MAX_EXCERPT) + '\n[Excerpt; read for the omitted context.]' : msg.content;
                if (evidence.get(source)?.content === content)
                    continue;
                evidence.delete(source);
                evidence.set(source, { source, content });
                if (evidence.size > MAX_OBSERVATIONS)
                    evidence.delete(evidence.keys().next().value);
                dirty = true;
            }
            if (dirty) {
                writeJsonArtifact(workspace, runDir, artifact, [...evidence.values()]);
                dirty = false;
            }
        },
        latest() { return [...evidence.values()].reverse(); },
    };
}
