/**
 * CDP 特权层(chrome.debugger):白名单暴露可信输入原语与只读页面采集。
 *
 * 动机:合成事件(WheelEvent/MouseEvent/KeyboardEvent)无 isTrusted,浏览器默认
 * 行为(滚动/导航)不响应,校验 isTrusted 的页面监听器也会拒绝。CDP Input.*
 * 产生与真实鼠标/键盘等价的可信输入(Playwright 底层同机制)。
 *
 * 边界:白名单仅 Input 域输入方法与只读截图、帧树、可访问性树及其子会话管理;
 * 按需 attach,60s 闲置自动 detach,不留常驻附加;
 * 附加失败(chrome:// 页、已有调试器、DevTools 占用)返回 not_dispatched,由上层降级。
 *
 * 三态契约:not_dispatched = 确认未调用任何输入命令(可安全换路径重试);
 *  dispatched = 全部命令返回成功;partial_or_unknown = 已调用过输入命令但结果
 *  未确认(含 attach 后命令 reject、序列中途断开),禁止换路径重发。
 *  只有 attach 前置阶段失败才是 not_dispatched——命令一旦发出,失败一律按未确认。
 *
 * 序列一致性:每个多命令序列捕获 detach 代次;用户在序列执行中主动解除调试后,
 * 后续命令直接失败而不自动重新附加。
 */
import { browser } from 'wxt/browser';
import {
  cdpAxNodesToA11yNodes,
  extractCrossOriginFrames,
  type CdpFrameTreeNode,
  type CdpRawAxNode,
  type CrossOriginFrameTree,
} from './cdpAxTree';

/** 领取连接租约(当前 detach 代次):多命令序列共享同一租约,中途断开则后续命令全部失败 */
export function cdpLease(): number {
  return detachEpoch;
}

/**
 * 浏览器输入互斥(操作级):多会话可并发生成,但 CDP 输入是共享资源(单连接/单焦点)。
 * 完整 click/fill/scroll 操作必须串行执行,避免并发会话在序列中途切换连接或交错输入。
 * 锁内应重新领取 cdpLease()(attach 发生在锁内)。
 */
let inputLockChain: Promise<unknown> = Promise.resolve();

export function withCdpInputLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = inputLockChain.then(fn, fn);
  inputLockChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/** 输入派发状态(见文件头三态契约) */
export type InputDispatchState = 'not_dispatched' | 'dispatched' | 'partial_or_unknown';

/** CDP 白名单=单一来源:sessionsType 与运行时校验都读它,新增方法必须在此登记 */
export const CDP_ALLOWED_METHODS = [
  'Input.dispatchMouseEvent',
  'Input.synthesizeScrollGesture',
  'Input.insertText',
  'Input.dispatchKeyEvent',
  'Page.captureScreenshot',
  'Page.getFrameTree',
  'Accessibility.getFullAXTree',
  'Target.setAutoAttach',
  'Target.detachFromTarget',
] as const;
export type CdpMethod = (typeof CDP_ALLOWED_METHODS)[number];

function isAllowedMethod(method: string): method is CdpMethod {
  return (CDP_ALLOWED_METHODS as readonly string[]).includes(method);
}

/** 单命令发送结果:not_attached = 附加前置失败(未发命令);aborted = 停止信号在首个 Input 前生效(仍未发命令);sent = 成功;failed = 已尝试发送但未确认 */
type SendResult = 'not_attached' | 'aborted' | 'sent' | 'failed';

let attachedTabId: number | null = null;
let detachTimer: ReturnType<typeof setTimeout> | null = null;
let listenersInstalled = false;
/** detach 代次:每次连接断开(用户解除调试/DevTools/tab 关闭)+1;序列中途断开则后续命令失败 */
let detachEpoch = 0;

function clearAttachState(): void {
  attachedTabId = null;
  detachEpoch++;
  if (detachTimer) {
    clearTimeout(detachTimer);
    detachTimer = null;
  }
}

function installLifecycleListeners(): void {
  if (listenersInstalled) return;
  listenersInstalled = true;
  // 仅当前附加目标被接管/断开时同步状态;其他 tab 的 detach 事件与本连接无关
  browser.debugger.onDetach.addListener((source) => {
    if (attachedTabId !== null && source.tabId === attachedTabId) clearAttachState();
  });
  browser.tabs.onRemoved.addListener((tabId) => {
    if (attachedTabId === tabId) clearAttachState();
  });
}

async function ensureAttached(tabId: number, signal?: AbortSignal): Promise<boolean> {
  installLifecycleListeners();
  if (attachedTabId === tabId) return true;
  // 停止信号在 attach 等待前已生效:不做任何附加(更不会派发输入)
  if (signal?.aborted) return false;
  try {
    if (attachedTabId !== null) {
      await browser.debugger.detach({ tabId: attachedTabId }).catch(() => {});
      attachedTabId = null;
    }
    if (signal?.aborted) return false;
    await browser.debugger.attach({ tabId }, '1.3');
    attachedTabId = tabId;
    return true;
  } catch {
    return false;
  }
}

function scheduleDetach(idleMs: number): void {
  if (detachTimer) clearTimeout(detachTimer);
  const timer = setTimeout(() => {
    detachTimer = null;
    const tabId = attachedTabId;
    if (tabId !== null) {
      attachedTabId = null;
      detachEpoch++;
      void browser.debugger.detach({ tabId }).catch(() => {});
    }
  }, idleMs);
  // Node 测试/长生命周期宿主:闲置计时器不得阻止进程退出(浏览器里没有 unref)
  (timer as unknown as { unref?: () => void }).unref?.();
  detachTimer = timer;
}

/**
 * 发送单条白名单 CDP 命令(不自动重附加:epoch 不匹配直接失败)。
 * 失败仅表示本条未确认成功——连接可能仍存活,因此不清附加状态,由 60s 闲置统一 detach。
 * signal:在**首个 Input 命令发出前**生效(含 attach 等待期间)——返回 'aborted',由序列函数
 * 映射为 not_dispatched(未派发任何输入)。一旦已有命令发出,后续 signal 不影响已派发事实。
 */
async function sendCommand(
  tabId: number,
  method: CdpMethod,
  params: Record<string, unknown>,
  epoch?: number,
  signal?: AbortSignal,
): Promise<SendResult> {
  if (!isAllowedMethod(method)) return 'failed';
  if (epoch !== undefined && epoch !== detachEpoch) return 'failed';
  if (signal?.aborted) return 'aborted';
  const attached = await ensureAttached(tabId, signal);
  if (!attached) return signal?.aborted ? 'aborted' : 'not_attached';
  // attach 等待期间被停止:此刻仍无任何 Input 派发 → 如实按未派发处理。
  // 但连接已经 attach 成功,必须留闲置回收(否则已取消的首次 attach 会永久挂住调试器)。
  if (signal?.aborted) {
    scheduleDetach(60_000);
    return 'aborted';
  }
  try {
    await browser.debugger.sendCommand({ tabId }, method, params);
    scheduleDetach(60_000);
    return 'sent';
  } catch {
    return 'failed';
  }
}

/**
 * 可信滚动手势:CDP Input.synthesizeScrollGesture 生成连续的平滑滚动流
 * (浏览器按 speed 插值出滚动帧,页面收到与真实触控板一致的输入)。
 * ⚠ CDP 方向语义与 wheel 相反:yDistance 正 = 向上滚,负 = 向下(调用方取反);
 * gestureSourceType 显式 'mouse'(桌面滚轮语义)。
 */
export async function synthesizeTrustedScrollGesture(
  tabId: number,
  x: number,
  y: number,
  xDistance: number,
  yDistance: number,
  speed = 800,
  lease?: number,
  signal?: AbortSignal,
): Promise<InputDispatchState> {
  const epoch = lease ?? detachEpoch;
  const result = await sendCommand(
    tabId,
    'Input.synthesizeScrollGesture',
    {
      x: Math.round(x),
      y: Math.round(y),
      xDistance: Math.round(xDistance),
      yDistance: Math.round(yDistance),
      speed,
      gestureSourceType: 'mouse',
    },
    epoch,
    signal,
  );
  if (result === 'not_attached' || result === 'aborted') return 'not_dispatched';
  return result === 'sent' ? 'dispatched' : 'partial_or_unknown';
}

/**
 * 发送配套释放命令(mouseReleased / keyUp):这是**必要清理**而不是新业务动作。
 * - 不检查 abort:业务取消不得截断已按下输入的配对释放(否则页面停在按下态);
 * - 不重新 attach、不重发主命令:只在当前 lease 且连接仍指向同一 tab 时发一条;
 * - 失败只影响结果分类(partial),不降级重试。
 */
async function sendReleaseCommand(
  tabId: number,
  method: CdpMethod,
  params: Record<string, unknown>,
  epoch: number,
): Promise<SendResult> {
  if (!isAllowedMethod(method)) return 'failed';
  if (epoch !== detachEpoch || attachedTabId !== tabId) return 'failed';
  try {
    await browser.debugger.sendCommand({ tabId }, method, params);
    scheduleDetach(60_000);
    return 'sent';
  } catch {
    return 'failed';
  }
}

/**
 * 可信点击:CDP Input.dispatchMouseEvent(mouseMoved + mousePressed + mouseReleased),
 * 坐标 = viewport CSS 像素。与真实鼠标等价(含页面校验 isTrusted 的监听器)。
 * 仅附加前置失败视为未派发;任何命令发出后的失败按未确认(mouseMoved 也可能触发 hover 副作用)。
 */
export async function dispatchTrustedMouseClick(
  tabId: number,
  x: number,
  y: number,
  lease?: number,
  signal?: AbortSignal,
): Promise<InputDispatchState> {
  const epoch = lease ?? detachEpoch;
  const cx = Math.round(x);
  const cy = Math.round(y);
  const moved = await sendCommand(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy }, epoch, signal);
  // 首命令前(含 attach 等待期)被停止:确实未派发任何输入 → not_dispatched
  if (moved === 'not_attached' || moved === 'aborted') return 'not_dispatched';
  // 首命令之后:已派发过输入,任何后续失败一律 partial(绝不降级重发)
  if (moved !== 'sent') return 'partial_or_unknown';
  const pressed = await sendCommand(
    tabId,
    'Input.dispatchMouseEvent',
    { type: 'mousePressed', x: cx, y: cy, button: 'left', buttons: 1, clickCount: 1 },
    epoch,
    signal,
  );
  if (pressed !== 'sent') return 'partial_or_unknown';
  // 释放是必要清理:业务 abort 不得截断它(只在原 lease / 已连接同一 tab 时发,不新 attach)
  const released = await sendReleaseCommand(
    tabId,
    'Input.dispatchMouseEvent',
    { type: 'mouseReleased', x: cx, y: cy, button: 'left', buttons: 0, clickCount: 1 },
    epoch,
  );
  return released === 'sent' ? 'dispatched' : 'partial_or_unknown';
}

/** 可信文本插入:CDP Input.insertText(需先聚焦,由调用方以可信点击完成)。生成可信 beforeinput/input。 */
export async function insertTrustedText(
  tabId: number,
  text: string,
  lease?: number,
  signal?: AbortSignal,
): Promise<InputDispatchState> {
  const epoch = lease ?? detachEpoch;
  const result = await sendCommand(tabId, 'Input.insertText', { text }, epoch, signal);
  if (result === 'not_attached' || result === 'aborted') return 'not_dispatched';
  return result === 'sent' ? 'dispatched' : 'partial_or_unknown';
}

/** 可信按键:CDP Input.dispatchKeyEvent(rawKeyDown + keyUp)。命令发出后的失败一律按未确认。 */
export async function dispatchTrustedKey(
  tabId: number,
  key: string,
  code: string,
  virtualKeyCode: number,
  modifiers: 0 | 1 | 2 | 4 | 8 = 0,
  lease?: number,
  signal?: AbortSignal,
): Promise<InputDispatchState> {
  const epoch = lease ?? detachEpoch;
  const base = { key, code, modifiers, windowsVirtualKeyCode: virtualKeyCode, nativeVirtualKeyCode: virtualKeyCode };
  const down = await sendCommand(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', ...base }, epoch, signal);
  if (down === 'not_attached' || down === 'aborted') return 'not_dispatched';
  if (down !== 'sent') return 'partial_or_unknown';
  // 同 click:keyUp 是必要清理,业务 abort 不得截断
  const up = await sendReleaseCommand(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base }, epoch);
  return up === 'sent' ? 'dispatched' : 'partial_or_unknown';
}

/**
 * 后台标签截图:CDP Page.captureScreenshot 不要求目标 tab 处于活动态
 * (扩展 API captureVisibleTab 只能截活动标签,这是浏览器限制)。
 * 返回 data URL(PNG)供统一编码管线(imageFetch)消费;失败返回 null 由上层降级。
 * 只读命令,不改页面状态;与输入原语共用 attach 生命周期与 60s 闲置 detach。
 *
 * 与输入原语共用同一 CDP 操作锁:截图会 attach/detach,若与另一会话的输入序列并发,
 * detach 会打断正在进行的 click/fill(命令已发出而未确认)。
 */
export async function captureScreenshotViaCdp(
  tabId: number,
  lease?: number,
  signal?: AbortSignal,
): Promise<string | null> {
  return withCdpInputLock(async () => {
    const epoch = lease ?? detachEpoch;
    const method: CdpMethod = 'Page.captureScreenshot';
    if (!isAllowedMethod(method) || epoch !== detachEpoch) return null;
    if (signal?.aborted) return null;
    const attached = await ensureAttached(tabId, signal);
    if (!attached) return null;
    // attach 成功但已取消:不留永久附加(闲置回收),也不发只读命令
    if (signal?.aborted) {
      scheduleDetach(60_000);
      return null;
    }
    try {
      const result = (await browser.debugger.sendCommand({ tabId }, method, {
        format: 'png',
        // 只取可见视口,与 captureVisibleTab 语义对齐(全页截图会把长页面压成不可读小图)
        captureBeyondViewport: false,
      })) as { data?: string } | undefined;
      scheduleDetach(60_000);
      const data = result?.data;
      return typeof data === 'string' && data.length > 0 ? `data:image/png;base64,${data}` : null;
    } catch {
      return null;
    }
  });
}

async function readFrameAxTree(
  target: Parameters<typeof browser.debugger.sendCommand>[0],
  frame: Omit<CrossOriginFrameTree, 'nodes' | 'error'>,
  params: { frameId?: string },
): Promise<CrossOriginFrameTree> {
  const method: CdpMethod = 'Accessibility.getFullAXTree';
  if (!isAllowedMethod(method)) {
    return { ...frame, nodes: [], error: 'Chrome could not read this frame’s accessibility tree. Use open_page to read its URL separately.' };
  }
  try {
    const result = await browser.debugger.sendCommand(target, method, params) as
      { nodes?: CdpRawAxNode[] } | undefined;
    return { ...frame, nodes: cdpAxNodesToA11yNodes(result?.nodes ?? []) };
  } catch {
    return { ...frame, nodes: [], error: 'Chrome could not read this frame’s accessibility tree. Use open_page to read its URL separately.' };
  }
}

/** 只读跨源帧采集,与截图、输入共用操作锁和连接生命周期。 */
export async function captureCrossOriginFramesAxTrees(
  tabId: number,
  signal?: AbortSignal,
): Promise<CrossOriginFrameTree[] | null> {
  return withCdpInputLock(async () => {
    if (!browser.debugger || signal?.aborted || !(await ensureAttached(tabId, signal))) return null;
    if (detachTimer) clearTimeout(detachTimer);
    detachTimer = null;
    const epoch = detachEpoch;
    const canRead = () => !signal?.aborted && epoch === detachEpoch && attachedTabId === tabId;
    const maxFrames = 8;
    try {
      const frameTreeMethod: CdpMethod = 'Page.getFrameTree';
      if (!canRead() || !isAllowedMethod(frameTreeMethod)) return null;
      const result = await browser.debugger.sendCommand({ tabId }, frameTreeMethod) as
        { frameTree?: CdpFrameTreeNode } | undefined;
      if (!result?.frameTree || !canRead()) return null;

      const trees: CrossOriginFrameTree[] = [];
      for (const frame of extractCrossOriginFrames(result.frameTree, maxFrames)) {
        if (!canRead()) return null;
        trees.push(await readFrameAxTree({ tabId }, frame, { frameId: frame.frameId }));
      }
      const events = browser.debugger.onEvent;
      if (!canRead()) return null;
      if (!events || trees.length >= maxFrames) return trees;

      const mainUrl = result.frameTree.frame.url;
      const mainOrigin = URL.canParse(mainUrl) ? new URL(mainUrl).origin : undefined;
      const childSessions = new Set<string>();
      const oopifs = new Map<string, { frameId: string; url: string }>();
      const onEvent: Parameters<typeof events.addListener>[0] = (source, method, params) => {
        if (source.tabId !== tabId || method !== 'Target.attachedToTarget') return;
        const { sessionId, targetInfo } = (params ?? {}) as {
          sessionId?: string;
          targetInfo?: { type?: string; targetId?: string; url?: string };
        };
        if (typeof sessionId !== 'string' || !sessionId.trim()) return;
        childSessions.add(sessionId);
        if (targetInfo?.type !== 'iframe' || typeof targetInfo.url !== 'string' || !URL.canParse(targetInfo.url)) return;
        const url = new URL(targetInfo.url);
        if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.origin === mainOrigin) return;
        oopifs.set(sessionId, { frameId: targetInfo.targetId || sessionId, url: targetInfo.url });
      };

      const autoAttachMethod: CdpMethod = 'Target.setAutoAttach';
      const detachMethod: CdpMethod = 'Target.detachFromTarget';
      if (!isAllowedMethod(autoAttachMethod) || !isAllowedMethod(detachMethod)) return trees;
      const autoAttachParams = { waitForDebuggerOnStart: false, flatten: true };
      events.addListener(onEvent);
      try {
        try {
          await browser.debugger.sendCommand({ tabId }, autoAttachMethod, { ...autoAttachParams, autoAttach: true });
        } catch {
          return canRead() ? trees : null;
        }
        for (const [sessionId, frame] of oopifs) {
          if (!canRead()) return null;
          if (trees.length >= maxFrames) break;
          if (trees.some((tree) => tree.frameId === frame.frameId || tree.url === frame.url)) continue;
          trees.push(await readFrameAxTree({ tabId, sessionId }, frame, {}));
        }
      } finally {
        events.removeListener(onEvent);
        await browser.debugger.sendCommand({ tabId }, autoAttachMethod, { ...autoAttachParams, autoAttach: false }).catch(() => {});
        for (const sessionId of childSessions) {
          await browser.debugger.sendCommand({ tabId }, detachMethod, { sessionId }).catch(() => {});
        }
      }
      return canRead() ? trees : null;
    } catch {
      return null;
    } finally {
      if (epoch === detachEpoch && attachedTabId === tabId) scheduleDetach(60_000);
    }
  });
}
