import { runRoleSession } from '../orchestrator/roleRunner.js';
import { FileStateCache } from '../tools/fileState.js';
import { ToolRegistry } from '../tools/registry.js';
import { countEngineerTokens } from './pagination.js';
export function runEngineerSession(index, root, prompt, tools, role, effort, options, task = index.handIn.task) {
    const registry = new ToolRegistry();
    for (const tool of options.taskTool ? [...tools, options.taskTool] : tools)
        registry.register(options.gate ? { ...tool, execute: async (input, context) => {
                options.gate();
                options.beforeTool?.(tool.name, input);
                const cap = options.evidenceTokens ?? 3000;
                const budget = typeof input.budget === 'number' ? Math.min(cap, input.budget) : cap;
                const result = await tool.execute(Object.hasOwn(tool.inputSchema.properties ?? {}, 'budget') ? { ...input, budget } : input, context);
                options.gate();
                if (!result.isError)
                    await options.afterTool?.(tool.name, input);
                if (countEngineerTokens(result.output) <= cap)
                    return result;
                return { ...result, output: '{"error":"Tool response exceeds the evidence limit."}', isError: true };
            } } : tool);
    return runRoleSession({
        config: options.config, binding: options.binding, llmRunner: options.llmRunner,
        attemptBudget: options.attemptBudget, maxSteps: options.maxSteps, pleInference: options.pleInference,
        role, effort, registry, workspaceCwd: root, fileState: new FileStateCache(),
        systemPrompt: prompt + '\n\n' + index.promptPrefix, userPrompt: task,
        signal: options.signal ?? new AbortController().signal,
    });
}
export function bindOutputRoot(tools, root) {
    return tools.map(tool => {
        const properties = tool.inputSchema.properties;
        if (!properties || !Object.hasOwn(properties, 'root'))
            return tool;
        const { root: _root, ...scoped } = properties;
        const required = tool.inputSchema.required?.filter(name => name !== 'root');
        return { ...tool, inputSchema: { ...tool.inputSchema, properties: scoped, required },
            execute: (input, context) => tool.execute({ ...input, root }, context) };
    });
}
