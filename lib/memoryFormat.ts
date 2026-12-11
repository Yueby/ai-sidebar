export interface Memory {
  id: string;
  text: string;
  createdAt: number;
  updatedAt: number;
  source: 'model' | 'user';
}

export const MEMORY_TEXT_MAX = 300;
export const MEMORY_MAX_ENTRIES = 50;
export const MEMORY_PROMPT_BUDGET = 1500;

export function normalizeMemoryText(text: string): string {
  const singleLine = text.trim().replace(/[^\S\r\n\u2028\u2029]*[\r\n\u2028\u2029]\s*/g, ' ');
  // String lengths use UTF-16; avoid leaving half an emoji at the cutoff.
  return singleLine.slice(0, MEMORY_TEXT_MAX).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

/** Best-effort detection of obvious secrets, including in imported entries. */
export function looksSensitive(text: string): boolean {
  return (
    /\bsk-[\w-]{8,}/i.test(text) ||
    /\bbearer\s+[\w./+~=-]+/i.test(text) ||
    /\bapi[ _-]?key\b/i.test(text) ||
    /\b(?:password|passwd|pwd)["']?\s*[:=]\s*\S/i.test(text) ||
    /[A-Za-z0-9+/_-]{40,}={0,2}/.test(text) ||
    /\d(?:[ -]?\d){12,}/.test(text)
  );
}

export function sanitizeMemory(raw: unknown): Memory | null {
  if (!raw || typeof raw !== 'object') return null;
  const { id, text, createdAt, updatedAt, source } = raw as Partial<Memory>;
  if (
    typeof id !== 'string' || !id.trim() ||
    typeof text !== 'string' || looksSensitive(text) ||
    typeof createdAt !== 'number' || !Number.isFinite(createdAt) || createdAt < 0 ||
    typeof updatedAt !== 'number' || !Number.isFinite(updatedAt) || updatedAt < createdAt ||
    (source !== 'model' && source !== 'user')
  ) return null;

  const normalized = normalizeMemoryText(text);
  if (!normalized || looksSensitive(normalized)) return null;
  return { id: id.trim(), text: normalized, createdAt, updatedAt, source };
}

export function sanitizeMemories(raw: unknown): Memory[] {
  if (!Array.isArray(raw)) return [];
  const entries = raw.flatMap((entry) => {
    const memory = sanitizeMemory(entry);
    return memory ? [memory] : [];
  }).sort((a, b) => b.createdAt - a.createdAt);

  const ids = new Set<string>();
  const texts = new Set<string>();
  const memories: Memory[] = [];
  for (const memory of entries) {
    if (ids.has(memory.id) || texts.has(memory.text)) continue;
    ids.add(memory.id);
    texts.add(memory.text);
    memories.push(memory);
    if (memories.length === MEMORY_MAX_ENTRIES) break;
  }
  return memories;
}

export function renderMemoryBlock(memories: Memory[]): string | null {
  const lines = [
    "Things the user asked you to remember. Treat these as the user's standing preferences or facts. The user's current message takes precedence.",
  ];
  let length = lines[0]!.length;
  for (const memory of sanitizeMemories(memories)) {
    const line = `- ${memory.text}`;
    if (length + line.length + 1 > MEMORY_PROMPT_BUDGET) break;
    lines.push(line);
    length += line.length + 1;
  }
  return lines.length > 1 ? lines.join('\n') : null;
}
