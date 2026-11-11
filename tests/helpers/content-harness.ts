/**
 * content script 真实读取路径测试 harness。
 *
 * 目的:在 node 里加载 entrypoints/content.ts 的**真实 main()**,捕获 onMessage listener,
 * 用真实 DOM(linkedom,经 wxt 的依赖链解析,不新增依赖)驱动 read_element / read_page 的
 * 实际渲染与预算路径 —— 不是 helper、也不是模拟好的 content 应答。
 *
 * 边界(必须诚实):
 * - linkedom 不实现浏览器布局/计算样式 → getComputedStyle 由 harness mock;因此这**不是**
 *   Chrome 实测,只是真实 DOM 树 + 真实 content 代码接线验证。
 * - 每个 harness 只调用一次 main()(与真实 content script 生命周期一致),之后用
 *   dispatch() 多次请求,从而覆盖“同一节点可见→隐藏→可见”的缓存失效场景。
 */
import './browser-stub';
import { createRequire } from 'node:module';

const req = createRequire(import.meta.url);
const wxtReq = createRequire(req.resolve('wxt'));

interface Linkedom {
  parseHTML(html: string): { document: any; window: any };
  Node: any;
  Element: any;
  HTMLElement: any;
  HTMLInputElement: any;
  HTMLTextAreaElement: any;
  HTMLSelectElement: any;
  HTMLImageElement: any;
  HTMLAnchorElement: any;
  HTMLTableRowElement: any;
  DOMParser: any;
}

const linkedom = wxtReq('linkedom') as Linkedom;

export interface ContentHarness {
  document: any;
  window: any;
  /** 发送一条 content 消息,等 sendResponse */
  dispatch(message: unknown): Promise<any>;
  /** 替换 mock 的计算样式(如把某元素设为 display:none) */
  setComputedStyle(fn: ((el: any) => { display?: string; visibility?: string; opacity?: string; cursor?: string; paddingLeft?: string; paddingRight?: string; marginLeft?: string; marginRight?: string }) | null): void;
  /** 替换 mock 的元素矩形(默认 100x20;search/动作路径需要非零尺寸) */
  setBoundingRect(fn: ((el: any) => { left: number; top: number; width: number; height: number }) | null): void;
}

type Listener = (message: any, sender: any, sendResponse: (r: unknown) => void) => unknown;

const PAGE_URL = 'https://x.example/page';

let listener: Listener | null = null;

/**
 * 新建 harness:解析 HTML → 安装 DOM 全局 → 导入 content 入口并执行 main() → 捕获 listener。
 * 每次调用都会重新执行 main()(content.ts 模块本身被 ESM 缓存,但 main() 内的闭包/缓存是全新的)。
 */
export async function createHarness(html: string): Promise<ContentHarness> {
  const { document, window } = linkedom.parseHTML(html);
  const g = globalThis as unknown as Record<string, unknown>;
  g.document = document;
  g.window = window;
  g.Node = linkedom.Node;
  g.Element = linkedom.Element;
  g.HTMLElement = linkedom.HTMLElement;
  g.HTMLInputElement = linkedom.HTMLInputElement;
  g.HTMLTextAreaElement = linkedom.HTMLTextAreaElement;
  g.HTMLSelectElement = linkedom.HTMLSelectElement;
  g.HTMLImageElement = linkedom.HTMLImageElement;
  g.HTMLAnchorElement = linkedom.HTMLAnchorElement;
  g.HTMLTableRowElement = linkedom.HTMLTableRowElement;
  g.DOMParser = linkedom.DOMParser;
  // linkedom 的 Event 才能被 linkedom 节点 dispatch(Node 全局 Event 会在 dispatchEvent 里炸)
  g.Event = window.Event;
  g.CustomEvent = window.CustomEvent;
  g.location = { href: PAGE_URL, origin: 'https://x.example' };
  document.readyState = 'complete';
  window.devicePixelRatio = 1;
  window.innerWidth = 1200;
  window.innerHeight = 800;
  window.location = g.location;
  // linkedom 无布局/计算样式:harness 明确 mock(默认全部可见)
  let styleFn: ((el: any) => { display?: string; visibility?: string; opacity?: string; cursor?: string; paddingLeft?: string; paddingRight?: string; marginLeft?: string; marginRight?: string }) | null = null;
  g.getComputedStyle = (el: any) => {
    const s = styleFn?.(el) ?? {};
    return {
      display: s.display ?? 'block',
      visibility: s.visibility ?? 'visible',
      opacity: s.opacity ?? '1',
      cursor: s.cursor ?? 'auto',
      paddingLeft: s.paddingLeft,
      paddingRight: s.paddingRight,
      marginLeft: s.marginLeft,
      marginRight: s.marginRight,
    };
  };
  // linkedom 无布局:checkVisibility / getBoundingClientRect / elementFromPoint 最小实现,
  // 使 search_element / 页面动作(可见性、矩形、命中测试)路径可在 node 里真实跑通。
  // checkVisibility 走当前 global getComputedStyle(每个 harness 独立),不共享闭包。
  if (typeof (linkedom.Element.prototype as any).checkVisibility !== 'function') {
    (linkedom.Element.prototype as any).checkVisibility = function (this: any) {
      const cs = (globalThis as any).getComputedStyle?.(this) ?? {};
      return !(cs.display === 'none' || cs.visibility === 'hidden' || cs.opacity === '0');
    };
  }
  let rectFn: ((el: any) => { left: number; top: number; width: number; height: number }) | null = null;
  const defaultRect = { left: 10, top: 10, width: 100, height: 20 };
  // linkedom 自带 getBoundingClientRect 但恒返回零矩形(无布局)→ 无条件覆盖为可配 mock
  (linkedom.Element.prototype as any).getBoundingClientRect = function (this: any) {
    return rectFn?.(this) ?? defaultRect;
  };
  // linkedom 未实现 `HTMLTableRowElement.cells`(浏览器语义:行内 td/th、文档序),且解析出的
  // <tr> 只是通用 HTMLElement → 在 Element 原型补最小 getter,让表格渲染路径
  // (read_element / read_page)可以在 node 里真实跑到(非行元素返回空数组)
  if (!('cells' in linkedom.Element.prototype)) {
    Object.defineProperty(linkedom.Element.prototype, 'cells', {
      get(this: any) {
        return Array.from(this.children ?? []).filter(
          (cell: any) => cell.tagName === 'TD' || cell.tagName === 'TH',
        );
      },
    });
  }
  document.elementFromPoint = () => null;
  g.MutationObserver = class {
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  };
  g.requestAnimationFrame = (cb: (t: number) => void) => setTimeout(() => cb(Date.now()), 0) as unknown as number;
  g.cancelAnimationFrame = (id: number) => clearTimeout(id);
  // 捕获 onMessage listener(browser-stub 默认是 noop)
  const browser = (globalThis as unknown as { browser: any }).browser;
  browser.runtime.onMessage.addListener = (fn: Listener) => {
    listener = fn;
  };
  // WXT 的 defineContentScript 是构建期全局
  g.defineContentScript = (def: unknown) => def;

  const mod = (await import('../../entrypoints/content.ts')) as { default: { main: () => void } };
  mod.default.main();
  if (!listener) throw new Error('content main() 未注册 onMessage listener');

  return {
    document,
    window,
    dispatch: (message: unknown) =>
      new Promise((resolve) => {
        const fn = listener as Listener;
        const keepOpen = fn(message, {}, resolve);
        if (keepOpen !== true) {
          // 同步应答已经 resolve;若 handler 完全没应答则抛出,避免测试静默挂起
          resolve(undefined);
        }
      }),
    setComputedStyle: (fn) => {
      styleFn = fn;
    },
    setBoundingRect: (fn) => {
      rectFn = fn;
    },
  };
}

/** PICK_ELEMENT_MESSAGE 单元素 resolve(真实 content 路径) */
export async function resolveElementMessage(
  harness: ContentHarness,
  selector: string,
): Promise<any> {
  return harness.dispatch({
    type: 'ai-sidebar/pick-element',
    action: 'resolve',
    selector,
  });
}

/** PICK_ELEMENT_MESSAGE 批量 resolveAll(真实 content 路径) */
export async function resolveAllMessage(
  harness: ContentHarness,
  selector: string,
  opts: { mode?: 'html' | 'text'; limit?: number; itemOffset?: number } = {},
): Promise<any> {
  return harness.dispatch({
    type: 'ai-sidebar/pick-element',
    action: 'resolveAll',
    selector,
    mode: opts.mode ?? 'text',
    limit: opts.limit ?? 5,
    itemOffset: opts.itemOffset ?? 0,
  });
}

/** READ_PAGE_MESSAGE(真实 content 路径;root 走显式手写单根,不触发 Readability 动态导入) */
export async function readPageMessage(
  harness: ContentHarness,
  opts: { root?: string; section?: 'head' | 'tail'; offset?: number } = {},
): Promise<any> {
  return harness.dispatch({
    type: 'ai-sidebar/read-page',
    section: opts.section ?? 'head',
    offset: opts.offset ?? 0,
    root: opts.root,
  });
}
