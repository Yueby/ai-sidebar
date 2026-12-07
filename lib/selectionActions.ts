export const SELECTION_ACTION_MESSAGE = 'ai-sidebar/selection-action' as const;
export const SELECTION_ACTION_STORAGE_KEY = 'ai-sidebar:pendingSelectionAction' as const;
export const SELECTION_TOOLBAR_STORAGE_KEY = 'selectionToolbarEnabled' as const;
export const SELECTION_ACTION_TTL_MS = 60_000;
export const MAX_SELECTION_CHARS = 4000;

export type SelectionActionKind = 'explain' | 'translate' | 'summarize' | 'ask';

export interface PendingSelectionAction {
  id: string;
  kind: SelectionActionKind;
  text: string;
  tabId?: number;
  windowId?: number;
  pageTitle?: string;
  pageUrl?: string;
  createdAt: number;
}

export function sanitizeSelectionAction(raw: unknown, now = Date.now()): PendingSelectionAction | null {
  if (!raw || typeof raw !== 'object') return null;
  const { id, kind, text, tabId, windowId, pageTitle, pageUrl, createdAt } = raw as Partial<PendingSelectionAction>;
  if (typeof id !== 'string' || !id.trim()) return null;
  if (kind !== 'explain' && kind !== 'translate' && kind !== 'summarize' && kind !== 'ask') return null;
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt) || now - createdAt > SELECTION_ACTION_TTL_MS) return null;
  if (typeof text !== 'string') return null;
  const trimmed = text.trim();
  if (!trimmed) return null;

  let clipped = trimmed;
  if (trimmed.length > MAX_SELECTION_CHARS) {
    clipped = trimmed.slice(0, MAX_SELECTION_CHARS - 1).replace(/[\uD800-\uDBFF]$/, '') + '…';
  }

  const action: PendingSelectionAction = { id, kind, text: clipped, createdAt };
  if (Number.isInteger(tabId)) action.tabId = tabId;
  if (typeof windowId === 'number' && Number.isInteger(windowId)) action.windowId = windowId;
  if (typeof pageTitle === 'string') action.pageTitle = pageTitle;
  if (typeof pageUrl === 'string') action.pageUrl = pageUrl;
  return action;
}

const PROMPT_INTRO = {
  en: {
    explain: 'Explain the following selected text:',
    translate: 'Translate the following selected text into English:',
    summarize: 'Summarize the following selected text:',
    ask: 'Selected text:',
  },
  zh: {
    explain: '请解释以下选中的内容：',
    translate: '请将以下选中的内容翻译成中文：',
    summarize: '请总结以下选中的内容：',
    ask: '选中的内容：',
  },
};

export function buildSelectionPrompt(action: PendingSelectionAction, uiLocale = 'en', aiLanguage?: string | null): { prompt: string; autoSend: boolean } {
  const language = uiLocale.toLowerCase().startsWith('zh') ? 'zh' : 'en';
  const quoted = action.text.split(/\r\n?|\n/).map((line) => `> ${line}`).join('\n');
  const autoSend = action.kind !== 'ask';
  const targetLanguage = aiLanguage?.trim();
  const intro = action.kind === 'translate' && targetLanguage
    ? `Translate the following selected text into ${targetLanguage}:`
    : PROMPT_INTRO[language][action.kind];
  const prompt = `${intro}\n\n${quoted}`;
  return { prompt: autoSend ? prompt : `${prompt}\n\n`, autoSend };
}

export function shouldShowSelectionToolbar(selectionText: string, isEditableTarget: boolean, isPickerActive: boolean): boolean {
  const length = selectionText.trim().length;
  return !isEditableTarget && !isPickerActive && length >= 2 && length <= MAX_SELECTION_CHARS;
}
