/** Fail-closed read-only check for a tool call. */
export function isToolReadOnly(tool, input) {
    try {
        return tool.isReadOnly ? tool.isReadOnly(input) === true : false;
    }
    catch {
        return false;
    }
}
/** Fail-closed concurrency-safety check for a tool call. */
export function isToolConcurrencySafe(tool, input) {
    try {
        return tool.isConcurrencySafe ? tool.isConcurrencySafe(input) === true : false;
    }
    catch {
        return false;
    }
}
