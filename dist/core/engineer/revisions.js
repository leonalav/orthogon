import { sha256 } from './pagination.js';
const revisionPattern = /(?:^|[\s._-])((?:rev(?:ision)?[ ._-]*|addendum[ ._-]+)([a-z]|\d+))(?=$|[\s._-])/i;
function candidate(file) {
    const extension = /\.[^/.]+$/.exec(file.relativePath)?.[0] ?? '';
    const stem = extension ? file.relativePath.slice(0, -extension.length) : file.relativePath;
    const basenameIndex = stem.lastIndexOf('/') + 1;
    const basename = stem.slice(basenameIndex);
    const match = revisionPattern.exec(basename);
    const titleRevision = file.titleBlock?.revision;
    const metadataRevision = file.revision;
    const revision = match?.[2] ?? titleRevision ?? metadataRevision;
    const family = (match ? basename.replace(match[0], ' ') : basename).replace(/[\s._-]+/g, ' ').trim();
    const value = match?.[1] ?? revision;
    const source = match ? 'filename' : titleRevision ? 'title-block' : 'metadata';
    const normalized = revision?.trim().replace(/^(?:rev(?:ision)?|addendum)[ ._-]+/i, '');
    const order = normalized && /^\d+$/.test(normalized) ? Number(normalized)
        : normalized && /^[a-z]$/i.test(normalized) ? normalized.toLowerCase().charCodeAt(0) - 96 : undefined;
    return { family: stem.slice(0, basenameIndex) + family.toLowerCase() + extension.toLowerCase(),
        order, addendum: /^addendum/i.test(match?.[1] ?? ''), value, source };
}
export function findRevisionHints(files) {
    const candidates = files.map(file => ({ file, ...candidate(file) }));
    const groups = new Map();
    for (const entry of candidates) {
        const group = groups.get(entry.family);
        if (group)
            group.push(entry);
        else
            groups.set(entry.family, [entry]);
    }
    const hints = [];
    for (const group of groups.values()) {
        for (const newer of group) {
            const order = newer.order;
            if (order === undefined || !newer.value)
                continue;
            const previous = group.filter(older => older.file.id !== newer.file.id && (!older.value || (older.order !== undefined && (newer.addendum && !older.addendum || newer.addendum === older.addendum && older.order < order)))).sort((a, b) => Number(b.addendum) - Number(a.addendum) || (b.order ?? -1) - (a.order ?? -1))[0];
            if (!previous)
                continue;
            const evidence = [{ fileId: newer.file.id, source: newer.source, value: newer.value }];
            if (previous.value)
                evidence.push({ fileId: previous.file.id, source: previous.source, value: previous.value });
            hints.push({ olderFileId: previous.file.id, newerFileId: newer.file.id, evidence });
        }
    }
    return hints;
}
export function linkMailThreads(files) {
    const messages = files.flatMap(file => file.email ? [{ file, mail: file.email }] : []);
    const byMessageId = new Map();
    for (const message of messages) {
        const id = message.mail.messageId;
        if (id)
            byMessageId.set(id, byMessageId.has(id) ? null : message);
    }
    const groups = new Map();
    function root(id) {
        const visited = [];
        while (groups.has(id)) {
            visited.push(id);
            id = groups.get(id);
        }
        for (const entry of visited)
            groups.set(entry, id);
        return id;
    }
    const key = (message) => message.mail.messageId && byMessageId.get(message.mail.messageId) === message ? message.mail.messageId : message.file.id;
    const hints = [];
    for (const message of messages) {
        const { file, mail } = message;
        const links = [...mail.references, ...mail.inReplyTo].filter(id => id !== mail.messageId && byMessageId.get(id) !== null);
        for (const id of links) {
            const first = root(key(message));
            const second = root(id);
            if (first !== second)
                groups.set(first < second ? second : first, first < second ? first : second);
        }
        const inReplyTo = mail.inReplyTo.filter(id => id !== mail.messageId);
        const parentId = inReplyTo.at(-1) ?? mail.references.filter(id => id !== mail.messageId).at(-1);
        const parent = parentId ? byMessageId.get(parentId) : undefined;
        if (!parent || !parentId)
            continue;
        mail.parentFileId = parent.file.id;
        const earlier = parent.mail.sent.iso;
        const later = mail.sent.iso;
        if (earlier && later && Date.parse(earlier) < Date.parse(later)) {
            hints.push({ olderFileId: parent.file.id, newerFileId: file.id, evidence: [
                    { source: 'email-reply', fileId: file.id, value: parentId,
                        locator: { mimePart: '1', header: inReplyTo.length ? 'In-Reply-To' : 'References' } },
                    { source: 'email-date', fileId: parent.file.id, value: earlier, locator: parent.mail.sent.locator },
                    { source: 'email-date', fileId: file.id, value: later, locator: mail.sent.locator },
                ] });
        }
    }
    for (const message of messages)
        message.mail.threadId = sha256('mail:' + root(key(message))).slice(0, 24);
    return hints;
}
