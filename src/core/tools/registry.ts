import type { LlmToolDefinition } from '../llm.js';
import type { AgentMode } from '../../ui/components/StatusBar.js';
import type { ToolDefinition } from './types.js';

/** Pluggable tool registry returning deterministically sorted tools for prompt-cache stability. */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();
  private readonly dynamicNames = new Set<string>();
  private readonly activatedDeferred = new Set<string>();

  register(tool: ToolDefinition): this {
    this.tools.set(tool.name, tool);
    return this;
  }

  withAdditionalTools(additional: readonly ToolDefinition[]): ToolRegistry {
    if (!additional.length) return this;
    const result = new ToolRegistry();
    for (const tool of this.tools.values()) result.register(tool);
    for (const name of this.activatedDeferred) result.activatedDeferred.add(name);
    for (const tool of additional) result.register(tool);
    return result;
  }

  unregister(name: string): boolean {
    this.dynamicNames.delete(name);
    this.activatedDeferred.delete(name);
    return this.tools.delete(name);
  }

  /** Replace all dynamic runtime tools (e.g. live MCP tools) while preserving built-ins. */
  replaceDynamicTools(tools: ToolDefinition[]): void {
    for (const prevName of this.dynamicNames) {
      this.tools.delete(prevName);
      this.activatedDeferred.delete(prevName);
    }
    this.dynamicNames.clear();
    for (const tool of tools) {
      if (this.tools.has(tool.name)) continue;
      this.tools.set(tool.name, tool);
      this.dynamicNames.add(tool.name);
    }
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  listAll(): ToolDefinition[] {
    return Array.from(this.tools.values()).sort((a, b) => a.name.localeCompare(b.name));
  }

  listDeferredSummary(): Array<{ name: string; description: string }> {
    return this.listAll()
      .filter((t) => t.deferred && !this.activatedDeferred.has(t.name))
      .map((t) => ({ name: t.name, description: t.description }));
  }

  searchDeferred(query: string): ToolDefinition[] {
    const q = query.trim().toLowerCase();
    const candidates = this.listAll().filter((t) => t.deferred);
    if (!q || q === '*') return candidates;
    const tokens = q.split(/\s+/).filter(Boolean);
    return candidates.filter((t) => {
      const hay = `${t.name} ${t.description}`.toLowerCase();
      return tokens.every((tok) => hay.includes(tok));
    });
  }

  activateDeferred(names: string[]): string[] {
    const newlyActivated: string[] = [];
    for (const name of names) {
      const tool = this.tools.get(name);
      if (tool && tool.deferred && !this.activatedDeferred.has(name)) {
        this.activatedDeferred.add(name);
        newlyActivated.push(name);
      }
    }
    return newlyActivated;
  }

  resetActivatedDeferred(): void {
    this.activatedDeferred.clear();
  }

  listForMode(mode: AgentMode): ToolDefinition[] {
    const all = this.listAll().filter(
      (tool) => !tool.deferred || this.activatedDeferred.has(tool.name),
    );
    if (mode === 'CODE') {
      return all;
    }
    // PLAN and ASK expose only unconditionally read-only tools (excluding shell).
    return all.filter(
      (tool) => tool.name !== 'shell' && tool.isReadOnly?.({}) === true,
    );
  }

  toLlmDefinitions(mode: AgentMode): LlmToolDefinition[] {
    return this.listForMode(mode).map((tool) => ({
      name: tool.name,
      description: tool.description,
      inputSchema: tool.inputSchema,
    }));
  }
}
