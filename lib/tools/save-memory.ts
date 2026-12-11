import { Type } from '@earendil-works/pi-ai';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { MEMORY_TEXT_MAX, normalizeMemoryText } from '../memoryFormat';
import { addMemory, deleteMemory, listMemories } from '../memoryStore';
import { toolLabel } from '../toolLabels';
import type { ToolRisk } from '../types';

const SAVE_MEMORY_PARAMS = Type.Object({
  action: Type.Union([Type.Literal('add'), Type.Literal('remove')]),
  text: Type.Optional(Type.String({
    description: `For add, one standalone sentence up to ${MEMORY_TEXT_MAX} characters. For remove without an id, copy the exact text of the entry.`,
  })),
  id: Type.Optional(Type.String({ description: 'For remove, the id of the entry, if known.' })),
});

export function createSaveMemoryToolDefinition(_sessionId?: string): AgentTool<typeof SAVE_MEMORY_PARAMS> & { risk: ToolRisk } {
  const result = (text: string) => ({ content: [{ type: 'text' as const, text }], details: null });
  return {
    name: 'save_memory',
    label: toolLabel('save_memory'),
    risk: 'safe',
    description:
      'Remember or forget information across conversations. Store only durable facts or preferences the user stated or explicitly asked you to remember. Never store credentials, tokens, personal identifiers, health or financial details, third-party information, or transient task state. Keep each entry to one standalone sentence. Tell the user in one line what you recorded or removed.',
    parameters: SAVE_MEMORY_PARAMS,
    execute: async (_toolCallId, args) => {
      if (args.action === 'add') {
        const saved = await addMemory({ text: args.text ?? '', source: 'model' });
        if (!saved.ok) return result(saved.error);
        const status = saved.duplicate ? 'Already remembered' : 'Remembered';
        return result(`${status}: ${saved.memory.text} (id: ${saved.memory.id})`);
      }
      if (args.action !== 'remove') return result('Choose a memory action: add or remove.');

      let id = args.id?.trim();
      let expectedText: string | undefined;
      if (!id) {
        expectedText = normalizeMemoryText(args.text ?? '');
        if (!expectedText) return result('Provide the id or exact text of the memory entry to remove.');
        try {
          id = (await listMemories()).find((memory) => memory.text === expectedText)?.id;
        } catch {
          return result('Could not read memory storage. Try again.');
        }
        if (!id) return result('No memory entry matches that text. Use its exact text or id.');
      }
      const removed = await deleteMemory(id, expectedText);
      return result(removed.ok ? `Forgot: ${removed.memory.text}` : removed.error);
    },
  };
}
