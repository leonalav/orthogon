export function physicalLines(text) {
    return text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
}
export function physicalPositions(lines) {
    const offsets = [0];
    let length = 0;
    for (const line of lines) {
        length += line.length;
        if (line.endsWith('\n') || line.endsWith('\r'))
            offsets.push(length);
    }
    return (position) => {
        let first = 0;
        let last = offsets.length;
        while (last - first > 1) {
            const middle = Math.floor((first + last) / 2);
            if (offsets[middle] <= position)
                first = middle;
            else
                last = middle;
        }
        return { line: first + 1, column: position - offsets[first] + 1 };
    };
}
