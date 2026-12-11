import { storage } from 'wxt/utils/storage';
import {
  looksSensitive,
  MEMORY_MAX_ENTRIES,
  normalizeMemoryText,
  sanitizeMemories,
  type Memory,
} from './memoryFormat';

const memoriesItem = storage.defineItem<unknown[]>('local:memories', { fallback: [] });
type MemoryError = { ok: false; error: string };
type MemoryResult = { ok: true; memory: Memory; duplicate?: boolean } | MemoryError;
type MemoryWriteResult = { ok: true } | MemoryError;

// Serialize read-modify-write operations in this extension context. Chrome storage has no CAS.
let memoryWriteQueue: Promise<unknown> = Promise.resolve();
function serializeMemoryWrite<T>(work: () => Promise<T>): Promise<T | MemoryError> {
  const run = memoryWriteQueue.then(work).catch((): MemoryError => ({
    ok: false,
    error: 'Could not update memory storage. Try again.',
  }));
  memoryWriteQueue = run;
  return run;
}

export async function listMemories(): Promise<Memory[]> {
  return sanitizeMemories(await memoriesItem.getValue());
}

function checkMemoryText(text: string): { ok: true; text: string } | MemoryError {
  const normalized = normalizeMemoryText(text);
  if (!normalized) return { ok: false, error: 'Provide a non-empty memory entry.' };
  if (looksSensitive(text) || looksSensitive(normalized)) {
    return { ok: false, error: 'This entry may contain sensitive data. Remove it from the text before saving.' };
  }
  return { ok: true, text: normalized };
}

export function addMemory(input: { text: string; source: Memory['source'] }): Promise<MemoryResult> {
  return serializeMemoryWrite(async (): Promise<MemoryResult> => {
    const checked = checkMemoryText(input.text);
    if (!checked.ok) return checked;

    const existing = await listMemories();
    const duplicate = existing.find((memory) => memory.text === checked.text);
    if (duplicate) return { ok: true, memory: duplicate, duplicate: true };
    if (existing.length >= MEMORY_MAX_ENTRIES) {
      return { ok: false, error: `Memory is full (${MEMORY_MAX_ENTRIES} entries). Remove an entry before adding another.` };
    }

    const now = Date.now();
    const memory: Memory = {
      id: crypto.randomUUID(),
      text: checked.text,
      createdAt: now,
      updatedAt: now,
      source: input.source,
    };
    await memoriesItem.setValue([memory, ...existing]);
    return { ok: true, memory };
  });
}

export function updateMemory(id: string, text: string): Promise<MemoryResult> {
  return serializeMemoryWrite(async (): Promise<MemoryResult> => {
    const checked = checkMemoryText(text);
    if (!checked.ok) return checked;

    const existing = await listMemories();
    const current = existing.find((memory) => memory.id === id);
    if (!current) return { ok: false, error: 'Memory entry was not found. Refresh the list and try again.' };
    if (current.text === checked.text) return { ok: true, memory: current };
    if (existing.some((memory) => memory.text === checked.text)) {
      return { ok: false, error: 'Another memory entry already has that text. Use different text or remove the duplicate.' };
    }

    const memory = { ...current, text: checked.text, updatedAt: Math.max(current.updatedAt, Date.now()) };
    await memoriesItem.setValue(existing.map((entry) => entry.id === id ? memory : entry));
    return { ok: true, memory };
  });
}

export function deleteMemory(id: string, expectedText?: string): Promise<MemoryResult> {
  return serializeMemoryWrite(async (): Promise<MemoryResult> => {
    const existing = await listMemories();
    const memory = existing.find((entry) => entry.id === id && (expectedText === undefined || entry.text === expectedText));
    if (!memory) return { ok: false, error: 'Memory entry was not found or has changed. Check the id or exact text and try again.' };
    await memoriesItem.setValue(existing.filter((entry) => entry.id !== id));
    return { ok: true, memory };
  });
}

export function clearMemories(): Promise<MemoryWriteResult> {
  return replaceAllMemories([]);
}

export function replaceAllMemories(memories: readonly unknown[]): Promise<MemoryWriteResult> {
  return serializeMemoryWrite(async (): Promise<MemoryWriteResult> => {
    await memoriesItem.setValue(sanitizeMemories(memories));
    return { ok: true };
  });
}

export function subscribeMemories(listener: (memories: Memory[]) => void): () => void {
  return memoriesItem.watch((value) => listener(sanitizeMemories(value)));
}
