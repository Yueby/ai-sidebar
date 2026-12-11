import './helpers/browser-stub';
import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import React, { act } from 'react';
import { createRequire } from 'node:module';
import { IDBObjectStore } from 'fake-indexeddb';

import { useAppStore } from '../entrypoints/sidepanel/store';
import {
  dropPendingDraftSave,
  clearPendingDraftSaves,
} from '../entrypoints/sidepanel/store/sessionSlice';
import {
  clearApprovalModeState,
  isApprovalModeDirty,
} from '../entrypoints/sidepanel/store/settingsSlice';
import { DEFAULT_SETTINGS } from '../lib/providers';
import { sanitizeSettings, settingsItem, createSession } from '../lib/storage';
import { buildSyncBundle, serializeSyncBundle, parseSyncBlob, decryptSyncBlob } from '../lib/syncPayload';
import {
  saveSession,
  listSessions,
  replaceAllSessions,
  deleteSession,
} from '../lib/sessionStore';
import {
  requestGate,
  setGateHandler,
  setGatePolicyReader,
  clearSessionGateState,
} from '../lib/gate';
import type { Session, SessionApprovalMode } from '../lib/types';
import type { GateRequest, GateResponse } from '../lib/gate';

const req = createRequire(import.meta.url);
const wxtReq = createRequire(req.resolve('wxt'));
const linkedom = wxtReq('linkedom') as {
  parseHTML(html: string): { document: any; window: any };
  Node: any;
  Element: any;
  HTMLElement: any;
  HTMLInputElement: any;
  HTMLButtonElement: any;
};

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: any) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function interceptPuts(options: { hold?: number; fail?: number[]; abort?: number[] } = {}) {
  const original = IDBObjectStore.prototype.put;
  const started = deferred<void>();
  const rows: Array<{ id: string; jsonl: string }> = [];
  let released = false;
  IDBObjectStore.prototype.put = function (...args: Parameters<typeof original>) {
    rows.push(args[0]);
    const n = rows.length;
    if (options.fail?.includes(n)) throw new Error(`injected put failure ${n}`);
    const request = original.apply(this, args);
    if (options.abort?.includes(n)) {
      const tx = this.transaction;
      request.addEventListener('success', () => tx.abort());
    }
    if (n === options.hold) {
      const tx = this.transaction;
      const name = this.name;
      const keepAlive = () => {
        if (released) return;
        const read = tx.objectStore(name).get('__keep_alive__');
        read.addEventListener('success', keepAlive);
      };
      request.addEventListener('success', keepAlive);
      started.resolve();
    }
    return request;
  };
  return {
    rows,
    started: started.promise,
    release() { released = true; },
    restore() { released = true; IDBObjectStore.prototype.put = original; },
  };
}

// Setup linkedom DOM environment for React rendering
function setupDOM() {
  const { window, document } = linkedom.parseHTML(
    '<!doctype html><html><body><div id="root"></div></body></html>',
  );
  const g = globalThis as any;
  g.window = window;
  g.document = document;
  try {
    Object.defineProperty(g, 'navigator', {
      value: window.navigator,
      configurable: true,
      writable: true,
    });
  } catch {
    // Node.js already has navigator
  }
  g.HTMLElement = linkedom.HTMLElement;
  g.Element = linkedom.Element;
  g.Node = linkedom.Node;
  g.Text = window.Text;
  g.HTMLInputElement = linkedom.HTMLInputElement;
  g.HTMLButtonElement = linkedom.HTMLButtonElement;
  g.customElements = window.customElements;
  g.requestAnimationFrame = (cb: any) => setTimeout(cb, 0);
  g.cancelAnimationFrame = (id: any) => clearTimeout(id);
  g.IS_REACT_ACT_ENVIRONMENT = true;
  window.location = new URL('https://test.example/');
  g.location = window.location;
  // linkedom 没有布局；仅提供浮层定位需要的样式表面，不据此验证浏览器视觉。
  const styles = {
    display: 'block', position: 'static', direction: 'ltr',
    overflow: 'visible', overflowX: 'visible', overflowY: 'visible',
    transform: 'none', perspective: 'none', filter: 'none', backdropFilter: 'none',
    contain: '', containerType: 'normal', width: '0px', height: '0px',
    animationName: 'none', animationDuration: '0s', transitionDuration: '0s',
    transitionProperty: 'none', getPropertyValue: (_name: string) => '',
  };
  window.getComputedStyle = () => styles;
  g.getComputedStyle = window.getComputedStyle;
  for (const name of ['KeyboardEvent', 'FocusEvent', 'MouseEvent', 'PointerEvent']) {
    if (typeof window[name] !== 'function') window[name] = class extends window.Event {};
    g[name] = window[name];
  }
  return { window, document };
}

test.after(() => {
  setGateHandler(null);
  clearSessionGateState();
  clearApprovalModeState();
  setGatePolicyReader(null);
});

test('M3: gateSlice 四类回应缺少/空/错误 requestId 时直接 no-op，门控与请求保持 pending', async () => {
  clearSessionGateState();
  useAppStore.getState().resetGates();

  const session = createSession('M3 real gate');
  const sessionId = session.id;
  useAppStore.getState().setSessions([session]);
  useAppStore.getState().setLoaded(true);
  let settledResponse: GateResponse | undefined;

  // 使用真实 requestGate -> 通过 setGateHandler 触发 production pushGate
  const gatePromise = requestGate(
    {
      kind: 'confirm',
      toolName: 'execute_js',
      label: 'JS 脚本',
      summary: '执行测试脚本',
    },
    sessionId,
  ).then((res) => {
    settledResponse = res;
    return res;
  });

  // gate 在微任务中调用真实 UI handler，等待该微任务后检查卡片。
  await Promise.resolve();
  const activeGate = useAppStore.getState().gates[sessionId];
  assert.ok(activeGate, '门控卡片必须存在于 store');
  const realRequestId = activeGate.request.requestId;
  assert.ok(typeof realRequestId === 'string' && realRequestId.length > 0);

  // 1. 缺失 requestId 的 approveGate: 必须 no-op，不能清除卡片或 settle 门控
  (useAppStore.getState() as any).approveGate(sessionId, undefined, true);
  assert.ok(useAppStore.getState().gates[sessionId], '缺失 ID 时卡片依然 pending');
  assert.equal(settledResponse, undefined, '门控未被 settle');

  // 2. 空字符串 requestId 的 denyGate
  (useAppStore.getState() as any).denyGate(sessionId, '');
  assert.ok(useAppStore.getState().gates[sessionId]);
  assert.equal(settledResponse, undefined);

  // 3. 空白字符 requestId 的 answerGate
  (useAppStore.getState() as any).answerGate(sessionId, '   ', 'some answer');
  assert.ok(useAppStore.getState().gates[sessionId]);
  assert.equal(settledResponse, undefined);

  // 4. 错误 requestId 的 cancelGate
  (useAppStore.getState() as any).cancelGate(sessionId, 'wrong-id-999');
  assert.ok(useAppStore.getState().gates[sessionId]);
  assert.equal(settledResponse, undefined);

  // 5. 使用正确的 requestId 进行审批
  useAppStore.getState().approveGate(sessionId, realRequestId, true);
  const response = await gatePromise;

  assert.equal(useAppStore.getState().gates[sessionId], undefined, '卡片已收起');
  assert.ok(response.kind === 'confirm');
  assert.equal(response.approved, true);
});

test('模式变更冲销: dismissConfirmGates 仅撤销 confirm，ask_user 卡与其它会话保留', async () => {
  clearSessionGateState();
  useAppStore.getState().resetGates();

  let confirmRes: GateResponse | undefined;
  let askRes: GateResponse | undefined;

  // Session A: 挂起 confirm
  useAppStore.getState().pushGate(
    {
      kind: 'confirm',
      requestId: 'req-confirm-a',
      toolName: 'click_element',
      label: '点击',
      summary: '点击测试',
    },
    (res) => {
      confirmRes = res;
    },
    'session-a',
  );

  // Session B: 挂起 ask_user
  useAppStore.getState().pushGate(
    {
      kind: 'ask',
      requestId: 'req-ask-b',
      question: '请确认',
    },
    (res) => {
      askRes = res;
    },
    'session-b',
  );

  assert.ok(useAppStore.getState().gates['session-a']);
  assert.ok(useAppStore.getState().gates['session-b']);

  // 冲销 Session A 的 confirm 门控
  useAppStore.getState().dismissConfirmGates('session-a');

  // Session A confirm 被取消并收卡
  assert.equal(useAppStore.getState().gates['session-a'], undefined);
  assert.equal(confirmRes?.kind, 'confirm');
  assert.equal((confirmRes as any)?.approved, false);

  // Session B ask 未受影响
  assert.ok(useAppStore.getState().gates['session-b']);
  assert.equal(askRes, undefined);
});

test('全局持久化 approvalMode: 落盘 settings、跨所有现有与新建会话生效、WebDAV 往返保留', async () => {
  clearApprovalModeState();
  clearSessionGateState();
  await replaceAllSessions([]);
  useAppStore.getState().setSettings({ ...DEFAULT_SETTINGS, approvalMode: 'ask' });
  await settingsItem.setValue({ ...DEFAULT_SETTINGS, approvalMode: 'ask' });

  const sessA = createSession('global-a');
  const sessB = createSession('global-b');
  useAppStore.getState().setSessions([sessA, sessB]);
  useAppStore.getState().setLoaded(true);

  // sanitizeSettings 校验
  assert.equal(sanitizeSettings({ ...DEFAULT_SETTINGS, approvalMode: 'full' }).approvalMode, 'full');
  assert.equal(sanitizeSettings({ ...DEFAULT_SETTINGS, approvalMode: 'invalid' }).approvalMode, 'ask');
  assert.equal(sanitizeSettings({}).approvalMode, 'ask');

  // 开启全局完全访问
  const ok = await useAppStore.getState().setApprovalMode('full');
  assert.equal(ok, true);
  assert.equal(useAppStore.getState().settings.approvalMode, 'full');
  assert.equal((await settingsItem.getValue()).approvalMode, 'full');

  // 现有会话 A/B 及新建会话 C 均自动批准(审批模式是全局设置,与会话无关)
  const sessC = createSession('global-new');
  useAppStore.getState().setSessions([sessA, sessB, sessC]);

  let handlerCalls = 0;
  setGateHandler(async () => {
    handlerCalls++;
    return { kind: 'confirm', approved: false };
  });
  const confirmReq: GateRequest = {
    kind: 'confirm',
    toolName: 'execute_js',
    label: '执行 JS',
    summary: 'run',
  };
  const resA = await requestGate(confirmReq, sessA.id);
  const resB = await requestGate(confirmReq, sessB.id);
  const resC = await requestGate(confirmReq, sessC.id);
  assert.equal(resA.kind === 'confirm' && resA.approved, true);
  assert.equal(resB.kind === 'confirm' && resB.approved, true);
  assert.equal(resC.kind === 'confirm' && resC.approved, true);
  assert.equal(handlerCalls, 0, '全局 full 模式下现有与新建会话均免弹窗');

  // WebDAV 快照往返保留全局 approvalMode
  const bundle = await buildSyncBundle(useAppStore.getState().settings, sessA.id);
  const parsed = await parseSyncBlob(await serializeSyncBundle(bundle));
  assert.equal(parsed.kind, 'bundle');
  if (parsed.kind === 'bundle') {
    assert.equal(sanitizeSettings(parsed.bundle.settings).approvalMode, 'full');
  }
  const encrypted = await serializeSyncBundle(bundle, 'pw');
  const decrypted = await decryptSyncBlob(encrypted, 'pw');
  assert.equal(sanitizeSettings(decrypted.settings).approvalMode, 'full');

  // 清理回默认 ask
  assert.equal(await useAppStore.getState().setApprovalMode('ask'), true);
});

test('全局 approvalMode 并发守卫: 在途 full 期间降档 ask + 存储失败 dirty 重试 + updateSettings 不回滚 + 全局冲销仅撤 confirm', async () => {
  clearApprovalModeState();
  clearSessionGateState();
  useAppStore.getState().resetGates();
  useAppStore.getState().setSettings({ ...DEFAULT_SETTINGS, approvalMode: 'ask' });
  await settingsItem.setValue({ ...DEFAULT_SETTINGS, approvalMode: 'ask' });

  // 1. 拦截 browser.storage.local.set：挂起第一次写入（full），期间降档为 ask
  const origSet = browser.storage.local.set;
  const firstStarted = deferred<void>();
  const firstRelease = deferred<void>();
  let setCount = 0;
  browser.storage.local.set = async (items: Record<string, unknown>) => {
    setCount++;
    if (setCount === 1) {
      firstStarted.resolve();
      await firstRelease.promise;
    }
    return origSet(items);
  };

  try {
    const fullPromise = useAppStore.getState().setApprovalMode('full');
    await firstStarted.promise;
    assert.equal(useAppStore.getState().settings.approvalMode, 'ask', 'full 未落盘前 store 仍为 ask');

    const askPromise = useAppStore.getState().setApprovalMode('ask');
    firstRelease.resolve();

    const [fullOk, askOk] = await Promise.all([fullPromise, askPromise]);
    assert.equal(fullOk, false, '被降档撤销的在途 full 返回 false');
    assert.equal(askOk, true, 'ask 落盘成功');
    assert.equal(useAppStore.getState().settings.approvalMode, 'ask');
    assert.equal((await settingsItem.getValue()).approvalMode, 'ask');

    // 2. full 落盘后，updateSettings 仅改主题（携带旧 ask 闭包）不会把进行中的 full 覆盖回 ask
    assert.equal(await useAppStore.getState().setApprovalMode('full'), true);
    await useAppStore.getState().updateSettings({ ...useAppStore.getState().settings, appearance: 'dark' });
    assert.equal(useAppStore.getState().settings.approvalMode, 'full');
    assert.equal((await settingsItem.getValue()).approvalMode, 'full');
    assert.equal((await settingsItem.getValue()).appearance, 'dark');

    // 3. 降档 ask 写盘失败 -> 内存立刻切 ask + 标记 dirty -> 恢复后 retry 成功
    let failNext = true;
    browser.storage.local.set = async (items: Record<string, unknown>) => {
      if (failNext) {
        failNext = false;
        throw new Error('injected storage write failure');
      }
      return origSet(items);
    };

    let confirmA: GateResponse | undefined;
    let confirmB: GateResponse | undefined;
    let askC: GateResponse | undefined;
    useAppStore.getState().pushGate(
      { kind: 'confirm', requestId: 'g-c-a', toolName: 'click_element', label: 'c', summary: 'a' },
      (r) => { confirmA = r; },
      's-a',
    );
    useAppStore.getState().pushGate(
      { kind: 'confirm', requestId: 'g-c-b', toolName: 'execute_js', label: 'j', summary: 'b' },
      (r) => { confirmB = r; },
      's-b',
    );
    useAppStore.getState().pushGate(
      { kind: 'ask', requestId: 'g-a-c', question: 'q' },
      (r) => { askC = r; },
      's-c',
    );

    const failedAsk = await useAppStore.getState().setApprovalMode('ask');
    assert.equal(failedAsk, false);
    assert.equal(useAppStore.getState().settings.approvalMode, 'ask', '即便写盘失败，内存立即降为 ask');
    assert.equal(isApprovalModeDirty(), true, '写盘失败后标记 dirty');
    assert.equal(useAppStore.getState().gates['s-a'], undefined, '全局降档冲销会话 A confirm');
    assert.equal(useAppStore.getState().gates['s-b'], undefined, '全局降档冲销会话 B confirm');
    assert.equal(confirmA?.kind === 'confirm' && confirmA.approved, false);
    assert.equal(confirmB?.kind === 'confirm' && confirmB.approved, false);
    assert.ok(useAppStore.getState().gates['s-c'], 'ask_user 卡不受模式切换影响');
    assert.equal(askC, undefined);

    const retryOk = await useAppStore.getState().setApprovalMode('ask');
    assert.equal(retryOk, true, 'dirty 重试不被幂等早返回吞掉');
    assert.equal(isApprovalModeDirty(), false, '重试成功后清除 dirty');
    assert.equal((await settingsItem.getValue()).approvalMode, 'ask');
  } finally {
    browser.storage.local.set = origSet;
    useAppStore.getState().resetGates();
  }
});

test('M4: 同 React root 真实点击菜单/选择 full/确认 -> 写盘挂起时点取消 -> 原意图被撤销,迟到 full 不生效(全局模式)', async () => {
  const { window } = setupDOM();
  const { createRoot } = await import('react-dom/client');
  const { SessionApprovalControl } = await import('../entrypoints/sidepanel/components/chat/SessionApprovalControl');
  const { i18n } = await import('#i18n');
  const container = document.getElementById('root')!;
  const root = createRoot(container);

  clearApprovalModeState();
  clearSessionGateState();
  useAppStore.getState().setSettings({ ...DEFAULT_SETTINGS, approvalMode: 'ask' });
  await settingsItem.setValue({ ...DEFAULT_SETTINGS, approvalMode: 'ask' });

  const origSet = browser.storage.local.set;
  const firstStarted = deferred<void>();
  const firstRelease = deferred<void>();
  let setCount = 0;
  browser.storage.local.set = async (items: Record<string, unknown>) => {
    setCount++;
    if (setCount === 1) {
      firstStarted.resolve();
      await firstRelease.promise;
    }
    return origSet(items);
  };
  const calls: SessionApprovalMode[] = [];
  const operations: Promise<boolean>[] = [];
  const onSetMode = (mode: SessionApprovalMode) => {
    calls.push(mode);
    const operation = useAppStore.getState().setApprovalMode(mode);
    operations.push(operation);
    return operation;
  };
  function ControlHarness() {
    const mode = useAppStore((state) => (state.settings.approvalMode === 'full' ? 'full' : 'ask'));
    return React.createElement(SessionApprovalControl, { mode, onSetMode });
  }

  try {
    await act(async () => {
      root.render(React.createElement(ControlHarness));
    });
    const triggerBtn = container.querySelector('button')!;
    assert.ok(triggerBtn, '触发按钮存在');
    await act(async () => {
      triggerBtn.click();
    });
    await new Promise((r) => setTimeout(r, 20));

    const fullItem = Array.from(document.body.querySelectorAll('[role="menuitemradio"]'))
      .find((element) => element.textContent?.trim() === i18n.t('approvalMode.full'));
    assert.ok(fullItem, '生产菜单已实际展开并包含 full 选项');
    await act(async () => {
      (fullItem as HTMLElement).click();
    });
    await new Promise((r) => setTimeout(r, 10));

    const confirmBtn = Array.from(document.body.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === i18n.t('approvalMode.dialogConfirm'));
    assert.ok(confirmBtn, '确认按钮存在');
    await act(async () => {
      (confirmBtn as any).click();
    });

    await firstStarted.promise;
    assert.deepEqual(calls, ['full'], '已派发 full 升档意图,写盘挂起');

    const cancelBtn = Array.from(document.body.querySelectorAll('button'))
      .find((button) => button.textContent?.trim() === i18n.t('approvalMode.dialogCancel'));
    assert.ok(cancelBtn, '取消按钮在 saving 期间依然存在');
    assert.equal((cancelBtn as any).disabled, false, '取消按钮绝不能被 disabled');
    await act(async () => {
      (cancelBtn as any).click();
    });
    assert.deepEqual(calls, ['full', 'ask'], '取消操作发出 ask 意图');

    let results: boolean[] = [];
    await act(async () => {
      firstRelease.resolve();
      results = await Promise.all(operations);
    });
    assert.deepEqual(results, [false, true]);
    assert.equal(useAppStore.getState().settings.approvalMode, 'ask');
    assert.equal((await settingsItem.getValue()).approvalMode, 'ask', '迟到 full 不得残留在盘面');
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(
      container.querySelector('button')?.getAttribute('aria-label'),
      i18n.t('approvalMode.ask'),
      '组件仍保持 ask 模式(触发器仅图标,以 aria-label 表达当前档位)',
    );
  } finally {
    browser.storage.local.set = origSet;
    await act(async () => root.unmount());
  }
});
