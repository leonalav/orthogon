import { ToolRegistry } from '../registry.js';
import { askUserTool } from './askUser.js';
import { editTool } from './edit.js';
import { globTool } from './glob.js';
import { grepTool } from './grep.js';
import { lspTool } from './lsp.js';
import { memoryTool } from './memory.js';
import { notebookEditTool } from './notebookEdit.js';
import { patchTool } from './patch.js';
import { readTool } from './read.js';
import { shellTool } from './shell.js';
import { skillTool } from './skill.js';
import { taskOutputTool } from './taskOutput.js';
import { taskStopTool } from './taskStop.js';
import { toolSearchTool } from './toolSearch.js';
import { webfetchTool } from './webfetch.js';
import { websearchTool } from './websearch.js';
import { worktreeCreateTool, worktreeListTool, worktreeRemoveTool } from './worktree.js';
import { writeTool } from './write.js';
/** Build a ToolRegistry populated with Orthogonalis's built-in coding tools. */
export function createDefaultToolRegistry() {
    const registry = new ToolRegistry();
    registry
        .register(readTool)
        .register(editTool)
        .register(writeTool)
        .register(patchTool)
        .register(notebookEditTool)
        .register(globTool)
        .register(grepTool)
        .register(lspTool)
        .register(shellTool)
        .register(taskOutputTool)
        .register(taskStopTool)
        .register(askUserTool)
        .register(webfetchTool)
        .register(websearchTool)
        .register(memoryTool)
        .register(skillTool)
        .register(toolSearchTool)
        .register(worktreeListTool)
        .register(worktreeCreateTool)
        .register(worktreeRemoveTool);
    return registry;
}
export { askUserTool, editTool, globTool, grepTool, lspTool, memoryTool, notebookEditTool, patchTool, readTool, shellTool, skillTool, taskOutputTool, taskStopTool, toolSearchTool, webfetchTool, websearchTool, worktreeCreateTool, worktreeListTool, worktreeRemoveTool, writeTool, };
