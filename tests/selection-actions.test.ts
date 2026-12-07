import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_SELECTION_CHARS,
  SELECTION_ACTION_TTL_MS,
  buildSelectionPrompt,
  sanitizeSelectionAction,
  shouldShowSelectionToolbar,
  type PendingSelectionAction,
  type SelectionActionKind,
} from '../lib/selectionActions';

const now = 100_000;
const action: PendingSelectionAction = {
  id: 'selection-1',
  kind: 'explain',
  text: 'First line\nSecond line',
  tabId: 3,
  pageTitle: 'Example',
  pageUrl: 'https://example.com/',
  createdAt: now,
};

test('sanitizes a valid action and trims selection whitespace', () => {
  assert.deepEqual(sanitizeSelectionAction({ ...action, text: `  ${action.text}\n` }, now), action);
});

test('preserves integer window IDs and omits malformed ones', () => {
  assert.deepEqual(sanitizeSelectionAction({ ...action, windowId: 7 }, now), { ...action, windowId: 7 });
  for (const windowId of ['7', 7.5, Infinity]) {
    assert.deepEqual(sanitizeSelectionAction({ ...action, windowId }, now), action);
  }
});

test('clips oversized selections within the limit without splitting a surrogate pair', () => {
  const clipped = sanitizeSelectionAction({ ...action, text: 'x'.repeat(MAX_SELECTION_CHARS + 1) }, now);
  assert.equal(clipped?.text, 'x'.repeat(MAX_SELECTION_CHARS - 1) + '…');

  const prefix = 'x'.repeat(MAX_SELECTION_CHARS - 2);
  const unicode = sanitizeSelectionAction({ ...action, text: `${prefix}😀!` }, now);
  assert.equal(unicode?.text, `${prefix}…`);
});

test('rejects empty text, invalid kinds, and malformed required fields', () => {
  assert.equal(sanitizeSelectionAction({ ...action, text: ' \t\n' }, now), null);
  assert.equal(sanitizeSelectionAction({ ...action, kind: 'unknown' }, now), null);
  assert.equal(sanitizeSelectionAction({ ...action, id: '' }, now), null);
  assert.equal(sanitizeSelectionAction({ ...action, createdAt: Infinity }, now), null);
  assert.equal(sanitizeSelectionAction(null, now), null);
});

test('expires an action after one minute', () => {
  assert.deepEqual(sanitizeSelectionAction(action, now + SELECTION_ACTION_TTL_MS), action);
  assert.equal(sanitizeSelectionAction(action, now + SELECTION_ACTION_TTL_MS + 1), null);
});

const promptCases: Array<{ kind: SelectionActionKind; english: string; chinese: string }> = [
  { kind: 'explain', english: 'Explain', chinese: '请解释' },
  { kind: 'translate', english: 'into English', chinese: '翻译成中文' },
  { kind: 'summarize', english: 'Summarize', chinese: '请总结' },
  { kind: 'ask', english: 'Selected text', chinese: '选中的内容' },
];

for (const { kind, english, chinese } of promptCases) {
  test(`builds a localized ${kind} prompt with quoted lines`, () => {
    const englishPrompt = buildSelectionPrompt({ ...action, kind }, 'en-US');
    const chinesePrompt = buildSelectionPrompt({ ...action, kind }, 'ZH-HK');
    assert.ok(englishPrompt.prompt.includes(english));
    assert.ok(chinesePrompt.prompt.includes(chinese));

    for (const built of [englishPrompt, chinesePrompt]) {
      assert.equal(built.autoSend, kind !== 'ask');
      assert.ok(built.prompt.endsWith(kind === 'ask' ? '> First line\n> Second line\n\n' : '> First line\n> Second line'));
    }
  });
}

test('translates into the configured AI language and falls back to the UI locale', () => {
  const translation: PendingSelectionAction = { ...action, kind: 'translate' };
  const override = buildSelectionPrompt(translation, 'zh-CN', 'Japanese');
  assert.match(override.prompt, /^Translate the following selected text into Japanese:/);
  assert.equal(override.autoSend, true);
  assert.deepEqual(buildSelectionPrompt(translation, 'zh-CN', null), buildSelectionPrompt(translation, 'zh-CN'));
  assert.deepEqual(buildSelectionPrompt(translation, 'en', '  '), buildSelectionPrompt(translation, 'en'));
});

test('shows the toolbar only for eligible selection lengths outside editable targets and the picker', () => {
  assert.equal(shouldShowSelectionToolbar(' normal ', false, false), true);
  assert.equal(shouldShowSelectionToolbar('ab', false, false), true);
  assert.equal(shouldShowSelectionToolbar(' normal ', true, false), false);
  assert.equal(shouldShowSelectionToolbar(' normal ', false, true), false);
  assert.equal(shouldShowSelectionToolbar(' a ', false, false), false);
  assert.equal(shouldShowSelectionToolbar('x'.repeat(MAX_SELECTION_CHARS), false, false), true);
  assert.equal(shouldShowSelectionToolbar('x'.repeat(MAX_SELECTION_CHARS + 1), false, false), false);
});
