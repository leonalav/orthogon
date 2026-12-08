import type { LlmMessage } from '../llm.js';
import { CODER_SYSTEM_PROMPT } from './prompts.js';

export const CODER_ASSIGNMENT_HEADING = '## Current Coder Assignment\n';

/** Rebuild from state.json, never from a possibly trimmed old assignment. */
export function setCoderAssignment(messages: LlmMessage[], content: string): void {
  const body = messages.filter((message, i) => !(i === 0 && message.role === 'system') &&
    !(message.role === 'user' && (
      message.content.startsWith(CODER_ASSIGNMENT_HEADING) ||
      /^## (?:Verification Failed \(Attempt|Verification Retry|Continuation Context \(Resumed After Interruption\))/.test(message.content) ||
      (message.content.startsWith('## Immutable workspaceEnv') && message.content.includes('## Assigned Phase (')) ||
      message.content.startsWith('## Overall Goal\n') && message.content.includes('## Assigned Phase (')
    )));
  messages.splice(0, messages.length, { role: 'system', content: CODER_SYSTEM_PROMPT },
    { role: 'user', content: CODER_ASSIGNMENT_HEADING + content }, ...body);
}
