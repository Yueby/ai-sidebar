import './helpers/browser-stub';
import 'fake-indexeddb/auto';
import assert from 'node:assert/strict';
import test from 'node:test';
import { buildSystemPrompt } from '../lib/agent';
import { setGateHandler } from '../lib/gate';
import {
  looksSensitive,
  MEMORY_MAX_ENTRIES,
  MEMORY_PROMPT_BUDGET,
  MEMORY_TEXT_MAX,
  normalizeMemoryText,
  renderMemoryBlock,
  sanitizeMemories,
  sanitizeMemory,
  type Memory,
} from '../lib/memoryFormat';
import { addMemory, clearMemories, deleteMemory, listMemories, replaceAllMemories, updateMemory } from '../lib/memoryStore';
import { DEFAULT_SETTINGS } from '../lib/providers';
import { listSkills } from '../lib/skillStore';
import { buildSyncBundle, parseSyncBlob, serializeSyncBundle } from '../lib/syncPayload';
import { getTools } from '../lib/tools/registry';
import { createSaveMemoryToolDefinition } from '../lib/tools/save-memory';

function entry(index: number, text = `Preference number ${index}.`): Memory {
  return { id: `m-${index}`, text, createdAt: index, updatedAt: index, source: 'user' };
}

test('normalizes memory text and validates persisted entries', () => {
  assert.equal(normalizeMemoryText('  Prefer concise answers. \r\n Keep headings.\n '), 'Prefer concise answers. Keep headings.');
  assert.equal(normalizeMemoryText('x '.repeat(MEMORY_TEXT_MAX)).length, MEMORY_TEXT_MAX - 1);
  assert.equal(normalizeMemoryText('x'.repeat(MEMORY_TEXT_MAX - 1) + '😀').length, MEMORY_TEXT_MAX - 1);
  assert.deepEqual(sanitizeMemory({ ...entry(1), text: ' A\nB ' }), entry(1, 'A B'));
  assert.equal(sanitizeMemory({ ...entry(1), updatedAt: 0 }), null);
  assert.equal(sanitizeMemory({ ...entry(1), source: 'other' }), null);
  assert.equal(sanitizeMemory(entry(1, '   ')), null);
  assert.deepEqual(sanitizeMemories(null), []);
  assert.deepEqual(sanitizeMemories([entry(1, 'Same preference.'), null, entry(2, 'Same preference.')]), [
    entry(2, 'Same preference.'),
  ]);
});

test('flags obvious secret patterns while allowing ordinary preferences', () => {
  for (const text of [
    'Example sk-testtokenexample',
    'Authorization: Bearer fake-token',
    'api_key: example',
    '"password": "example"',
    'aB07x'.repeat(9),
    'Sample card 4111 1111 1111 1111',
  ]) {
    assert.equal(looksSensitive(text), true);
    assert.equal(sanitizeMemory(entry(1, text)), null);
  }
  assert.equal(looksSensitive('Prefer pnpm and concise answers.'), false);
  assert.equal(looksSensitive('Use dates like 2026-12-11.'), false);
});

test('renders the newest whole entries inside the prompt budget', () => {
  assert.equal(renderMemoryBlock([]), null);
  const memories = Array.from({ length: 7 }, (_, index) =>
    entry(index, `Preference ${index}. ` + 'regular text '.repeat(20)),
  );
  const block = renderMemoryBlock(memories);
  assert.ok(block);
  assert.ok(block.length <= MEMORY_PROMPT_BUDGET);
  const lines = block.split('\n').slice(1);
  assert.deepEqual(lines, memories.slice(-4).reverse().map((memory) => `- ${memory.text.trim()}`));
});

test('adds, deduplicates, edits, deletes and clears stored memory', async () => {
  await clearMemories();
  const added = await addMemory({ text: 'Prefer\n concise answers.', source: 'model' });
  assert.ok(added.ok);
  assert.equal(added.memory.source, 'model');
  assert.deepEqual(await addMemory({ text: ' Prefer concise answers. ', source: 'user' }), {
    ...added, duplicate: true,
  });
  assert.equal((await addMemory({ text: '', source: 'model' })).ok, false);
  assert.equal((await addMemory({ text: 'password = example', source: 'model' })).ok, false);
  const updated = await updateMemory(added.memory.id, 'Prefer bullets.');
  assert.ok(updated.ok);
  assert.deepEqual(await listMemories(), [updated.memory]);
  assert.equal(updated.memory.createdAt, added.memory.createdAt);
  assert.equal((await updateMemory(added.memory.id, 'Bearer example')).ok, false);
  assert.ok((await deleteMemory(added.memory.id)).ok);
  assert.equal((await deleteMemory(added.memory.id)).ok, false);
  assert.deepEqual(await listMemories(), []);
  await addMemory({ text: 'Prefer English answers.', source: 'user' });
  assert.ok((await clearMemories()).ok);
  assert.deepEqual(await listMemories(), []);
});

test('serializes concurrent adds and rejects a new entry at capacity', async () => {
  await clearMemories();
  const results = await Promise.all(Array.from({ length: MEMORY_MAX_ENTRIES }, (_, index) =>
    addMemory({ text: entry(index).text, source: 'user' }),
  ));
  assert.ok(results.every((result) => result.ok));
  assert.equal((await listMemories()).length, MEMORY_MAX_ENTRIES);
  const overflow = await addMemory({ text: 'This is one too many.', source: 'model' });
  assert.deepEqual(overflow, { ok: false, error: 'Memory is full (50 entries). Remove an entry before adding another.' });
  assert.equal((await listMemories()).length, MEMORY_MAX_ENTRIES);
});

test('save_memory adds and removes without asking for approval', async () => {
  await clearMemories();
  assert.ok(getTools({}).some((tool) => tool.name === 'save_memory'));
  assert.ok(!getTools({}).some((tool) => tool.name === 'read_memory'));
  const tool = createSaveMemoryToolDefinition('memory-test');
  assert.equal(tool.risk, 'safe');
  let approvalRequests = 0;
  setGateHandler(async () => {
    approvalRequests += 1;
    throw new Error('Unexpected approval request');
  });
  const execute = async (params: Parameters<typeof tool.execute>[1]) => {
    const result = await tool.execute('memory-call', params);
    const content = result.content[0];
    assert.equal(content?.type, 'text');
    return content.text;
  };
  try {
    assert.match(await execute({ action: 'add', text: 'Use concise replies.' }), /^Remembered:/);
    assert.match(await execute({ action: 'add', text: 'Use concise replies.' }), /^Already remembered:/);
    assert.match(await execute({ action: 'add' }), /non-empty/);
    assert.match(await execute({ action: 'add', text: 'api-key = example' }), /sensitive/);
    assert.match(await execute({ action: 'remove' }), /id or exact text/);
    assert.match(await execute({ action: 'remove', id: 'missing' }), /was not found/);
    assert.match(await execute({ action: 'remove', text: 'Different text.' }), /No memory entry matches/);
    assert.match(await execute({ action: 'remove', text: 'Use concise replies.' }), /^Forgot: Use concise replies\./);
    await execute({ action: 'add', text: 'Use bullets.' });
    assert.match(await execute({ action: 'remove', id: (await listMemories())[0]!.id }), /^Forgot: Use bullets\./);
    assert.deepEqual(await listMemories(), []);
    assert.equal(approvalRequests, 0);
  } finally {
    setGateHandler(null);
  }
});

test('injects memories between the rules and skills catalog and omits an empty memory block', async () => {
  const rules = [{ id: 'r1', name: 'Example', content: 'Keep the source links.', enabled: true }];
  const skills = await listSkills();
  const baseline = buildSystemPrompt(null, rules, 'Use clear language.', skills);
  const prompt = buildSystemPrompt(null, rules, 'Use clear language.', skills, [entry(1, 'Prefer bullets.')]);
  const customPromptAt = prompt.indexOf('Use clear language.');
  const rulesAt = prompt.indexOf('Keep the source links.');
  const memoriesAt = prompt.indexOf('- Prefer bullets.');
  const skillsAt = prompt.indexOf('<available_skills>');
  assert.ok(customPromptAt >= 0 && customPromptAt < rulesAt && rulesAt < memoriesAt && memoriesAt < skillsAt);
  assert.ok(!baseline.includes('Things the user asked you to remember.'));
  assert.equal(buildSystemPrompt(null, rules, 'Use clear language.', skills, []), baseline);
  const builtin = skills.find((skill) => skill.id === 'builtin:memory');
  assert.ok(builtin);
  assert.match(builtin.content, /save_memory/);
  assert.doesNotMatch(builtin.content, /memory-notes|read_skill|save_skill/);
});

test('backup round-trips memory and preserves the distinction between absent and empty', async () => {
  const memories = [entry(1, 'Prefer terminal examples.')];
  assert.ok((await replaceAllMemories([...memories, null, entry(2, 'password = example')])).ok);
  const bundle = await buildSyncBundle(DEFAULT_SETTINGS, null);
  assert.deepEqual(bundle.memories, memories);
  const { memories: _memories, ...withoutMemories } = bundle;
  for (const snapshot of [bundle, withoutMemories, { ...bundle, memories: [] }]) {
    const parsed = await parseSyncBlob(await serializeSyncBundle(snapshot));
    assert.equal(parsed.kind, 'bundle');
    assert.deepEqual(parsed.bundle, snapshot);
  }
  const invalid = { ...bundle, memories: {} } as unknown as typeof bundle;
  assert.equal((await parseSyncBlob(await serializeSyncBundle(invalid))).kind, 'invalid');
});
