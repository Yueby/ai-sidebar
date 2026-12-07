import type { Browser } from 'wxt/browser';
import {
  SELECTION_ACTION_MESSAGE,
  SELECTION_ACTION_STORAGE_KEY,
  sanitizeSelectionAction,
  type PendingSelectionAction,
  type SelectionActionKind,
} from '@/lib/selectionActions';

const ROOT_MENU_ID = 'ai-sidebar-selection-root';
const SELECTION_MENUS = [
  { kind: 'explain', en: 'Explain selection', zh: '解释选中内容' },
  { kind: 'translate', en: 'Translate selection', zh: '翻译选中内容' },
  { kind: 'summarize', en: 'Summarize selection', zh: '总结选中内容' },
  { kind: 'ask', en: 'Ask AI about selection…', zh: '向 AI 提问…' },
] as const;

async function registerSelectionMenus() {
  const menus = browser.contextMenus;
  if (!menus) return;
  await menus.removeAll();

  function create(properties: Browser.contextMenus.CreateProperties) {
    return new Promise<void>((resolve, reject) => {
      menus.create(properties, () => {
        const error = browser.runtime.lastError;
        if (error) reject(new Error(error.message));
        else resolve();
      });
    });
  }

  const language = browser.i18n?.getUILanguage?.().toLowerCase().startsWith('zh') ? 'zh' : 'en';
  await create({ id: ROOT_MENU_ID, title: 'AI Sidebar', contexts: ['selection'] });
  await Promise.all(SELECTION_MENUS.map(({ kind, ...labels }) => create({
    id: `ai-sidebar-${kind}`,
    parentId: ROOT_MENU_ID,
    title: labels[language],
    contexts: ['selection'],
  })));
}

async function deliverSelectionAction(action: PendingSelectionAction, tab?: Browser.tabs.Tab) {
  // Chrome requires open() to run while the menu click or content button still has user activation.
  if (tab?.windowId !== undefined) {
    void browser.sidePanel?.open({ windowId: tab.windowId }).catch(console.error);
  }
  const storage = browser.storage.session ?? browser.storage.local;
  await storage.set({ [SELECTION_ACTION_STORAGE_KEY]: action }).catch(console.error);
  await browser.runtime.sendMessage({ type: SELECTION_ACTION_MESSAGE, action }).catch(() => {});
}

function selectionAction(kind: SelectionActionKind, text: unknown, tab?: Browser.tabs.Tab, pageUrl = tab?.url) {
  return sanitizeSelectionAction({
    id: crypto.randomUUID(),
    kind,
    text,
    tabId: tab?.id,
    windowId: tab?.windowId,
    pageTitle: tab?.title,
    pageUrl,
    createdAt: Date.now(),
  });
}

export default defineBackground(() => {
  // 点击工具栏图标即打开侧边栏(Chromium 116+)
  void browser.sidePanel?.setPanelBehavior({ openPanelOnActionClick: true }).catch(console.error);

  let registeringMenus: Promise<void> | undefined;
  function refreshSelectionMenus() {
    registeringMenus ??= registerSelectionMenus().catch(console.error).finally(() => {
      registeringMenus = undefined;
    });
  }
  browser.runtime.onInstalled.addListener(refreshSelectionMenus);
  browser.runtime.onStartup.addListener(refreshSelectionMenus);

  browser.contextMenus?.onClicked.addListener((info, tab) => {
    const menu = SELECTION_MENUS.find(({ kind }) => info.menuItemId === `ai-sidebar-${kind}`);
    if (!menu) return;
    const action = selectionAction(menu.kind, info.selectionText, tab, info.frameUrl ?? info.pageUrl);
    if (action) void deliverSelectionAction(action, tab);
  });

  browser.runtime.onMessage.addListener((message, sender) => {
    if (message?.type !== SELECTION_ACTION_MESSAGE || message.fromContent !== true || !sender.tab) return;
    const action = selectionAction(message.kind, message.text, sender.tab);
    if (action) void deliverSelectionAction(action, sender.tab);
  });
});
