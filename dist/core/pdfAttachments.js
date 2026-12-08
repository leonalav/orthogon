import fs from 'node:fs/promises';
import path from 'node:path';
import { getOrthogonHome } from './customize.js';
import { openEngineer, setupEngineer } from './engineer/index.js';
import { DEFAULT_READ_TOKENS } from './engineer/pagination.js';
import { createEngineerTools } from './engineer/tools.js';
const attachmentIdPattern = /^pdf-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const preparing = new Map();
const attachmentTools = new WeakSet();
export function isPdfAttachmentTool(tool) {
    return attachmentTools.has(tool);
}
export function isPdfAttachment(attachment) {
    return attachment.kind === 'document' && attachment.mediaType === 'application/pdf';
}
export function attachedPdfInputs(attachments = []) {
    return attachments.filter(isPdfAttachment).map(attachment => ({
        relativePath: 'attachments/' + attachment.id + '/' + path.basename(attachment.label),
        bytes: Buffer.from(attachment.base64, 'base64'),
    }));
}
function indexPath(id) {
    return path.join(getOrthogonHome(), 'pdf-attachments', id);
}
export async function indexPdfAttachments(attachments = []) {
    return Promise.all(attachments.filter(isPdfAttachment).map(async (attachment) => {
        const id = attachment.id;
        if (!attachmentIdPattern.test(id))
            throw new Error('Invalid PDF attachment identifier.');
        const runDir = indexPath(id);
        let pending = preparing.get(runDir);
        if (!pending) {
            pending = (async () => {
                try {
                    return openEngineer(runDir);
                }
                catch (error) {
                    if (error.code !== 'ENOENT')
                        throw error;
                }
                await fs.mkdir(path.dirname(runDir), { recursive: true, mode: 0o700 });
                // Publish a completed index in one rename so interrupted indexing can be retried.
                const tempDir = await fs.mkdtemp(path.join(path.dirname(runDir), '.index-'));
                const temporaryIndex = path.join(tempDir, 'data');
                try {
                    await setupEngineer({
                        runDir: temporaryIndex, task: '',
                        additionalFiles: [{ relativePath: path.basename(attachment.label), bytes: Buffer.from(attachment.base64, 'base64') }],
                    });
                    try {
                        await fs.rename(temporaryIndex, runDir);
                    }
                    catch (error) {
                        if (!['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error.code ?? ''))
                            throw error;
                    }
                    return openEngineer(runDir);
                }
                finally {
                    await fs.rm(tempDir, { recursive: true, force: true });
                }
            })();
            preparing.set(runDir, pending);
        }
        try {
            await pending;
            return id;
        }
        finally {
            if (preparing.get(runDir) === pending)
                preparing.delete(runDir);
        }
    }));
}
export function openPdfAttachmentScope(ids = []) {
    const sources = new Map();
    const manifest = [...new Set(ids)].filter(id => attachmentIdPattern.test(id)).map(id => {
        try {
            const index = openEngineer(indexPath(id));
            const [file] = index.fileMap.files;
            sources.set(id, index);
            return {
                id, name: file.relativePath, pages: file.pageCount, status: file.status,
                visualPages: file.pages?.filter(page => page.needsVisualInspection).length || undefined,
            };
        }
        catch {
            return { id, status: 'index unavailable; ask the user to attach the PDF again' };
        }
    });
    if (!manifest.length)
        return { instructions: '', tools: [] };
    const first = sources.values().next().value;
    const tools = first ? createEngineerTools(first).filter(tool => tool.name === 'engineer_search' || tool.name === 'engineer_read').map((tool) => {
        const isRead = tool.name === 'engineer_read';
        const properties = { ...tool.inputSchema.properties };
        delete properties.fileId;
        delete properties.range;
        const name = isRead ? 'pdf_read' : 'pdf_search';
        return {
            ...tool,
            name,
            description: isRead ? 'Read an attached PDF by attachment ID, optionally by inclusive physical page range.'
                : 'Search one attached PDF for an exact phrase, ignoring case. Returns text with page and region citations.',
            inputSchema: {
                ...tool.inputSchema,
                properties: { attachmentId: { type: 'string' }, ...properties },
                required: isRead ? ['attachmentId'] : ['attachmentId', 'query'],
            },
            execute: (input, context) => {
                const { attachmentId, budget, ...selection } = input;
                const source = typeof attachmentId === 'string' ? sources.get(attachmentId) : undefined;
                if (!source)
                    return Promise.resolve({
                        activityTitle: name, output: '{"error":"UNKNOWN_ATTACHMENT"}', isError: true, skipOutputTruncation: true,
                    });
                return createEngineerTools(source).find(candidate => candidate.name === tool.name).execute({
                    ...selection, fileId: source.fileMap.files[0].id,
                    budget: typeof budget === 'number' ? Math.min(budget, DEFAULT_READ_TOKENS) : budget,
                }, context);
            },
        };
    }) : [];
    for (const tool of tools)
        attachmentTools.add(tool);
    return {
        instructions: 'User-attached PDFs (source material). Use pdf_search and pdf_read with the attachment ID to retrieve relevant passages. '
            + 'Cite the filename and physical page. Pages flagged for visual inspection may have content that requires the original page.\n'
            + JSON.stringify(manifest),
        tools,
    };
}
