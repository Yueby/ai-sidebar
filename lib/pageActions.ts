/**
 * 页面动作执行器(click/fill/scroll/viewport + after 复查),自 entrypoints/content.ts 的 main() 闭包抽出。
 *
 * 与 search_element 同源寻址:locator 一律经 enumerateInteractiveElements 解析,[N] 序号与 role 口径一致。
 * 模块作用域内无可变状态,只在调用时访问全局 document/window/location(与 interactiveElements.ts 同风格);
 * content.ts 仅保留消息接线(onMessage → runPageAction)。真实行为由 tests/*(content-harness 加载 content.ts
 * 的 main())与 fixtures/page-actions 手测台覆盖。
 */
import { querySelectorDeep } from './deepQuery';
import { topViewportRect } from './frameCoords';
import { occludedAcrossFrames } from './frameOcclusion';
import {
  elementActionPreview,
  enumerateInteractiveElements,
  inputTypeOf,
  isElementVisible,
  isInputEl,
  isSelectEl,
  isTextareaEl,
  loadAccessibilityLibs,
  type AccessibilityLibs,
  type EnumeratedElement,
} from './interactiveElements';
import { isHidden } from './pageVisibility';
import {
  checkFillValue,
  readFieldValue,
  renderClickAfterNote,
  renderFillAfterNote,
  type FieldLike,
  type FillCheck,
} from './actionFeedback';
import { editingHostOf, fieldStructureOf, renderFieldText } from './fieldText';
import type { PageActionResult, ResolvedActionElement } from './pageContext';

export interface LocatorSpec {
  role: string;
  name: string;
  ordinal?: number;
}

/** 宽松解析 locator;name 允许空串(清单里的无名元素同样可寻址) */
export function parseLocator(v: unknown): LocatorSpec | null {
  if (!v || typeof v !== 'object') return null;
  const x = v as Record<string, unknown>;
  if (typeof x.role !== 'string' || !x.role.trim() || typeof x.name !== 'string') return null;
  if (x.name.trim() === '' && x.name !== '') return null;
  return {
    role: x.role,
    name: x.name,
    ordinal: typeof x.ordinal === 'number' && x.ordinal > 0 ? Math.floor(x.ordinal) : undefined,
  };
}

/** locator 解析:role 小写 + name 精确匹配(与清单同枚举同序号语义);not_found 附同 role 现有目标 */
export function resolveLocator(
  all: EnumeratedElement[],
  locator: LocatorSpec,
):
  | { status: 'ok'; hit: EnumeratedElement }
  | { status: 'not_found'; alternatives: string[] }
  | { status: 'ambiguous'; matches: { ordinal: number; tagName: string; preview: string }[] }
  | { status: 'out_of_range'; matches: { ordinal: number; tagName: string; preview: string }[] } {
  const role = locator.role.trim().toLowerCase();
  const name = locator.name.trim();
  const wanted = locator.ordinal ?? 1;
  const sameKey = all.filter((e) => e.role === role && e.name === name);
  if (sameKey.length === 0) {
    const alternatives = [
      ...new Set(
        all
          .filter((e) => e.role === role)
          .map((e) => `${e.role} ${JSON.stringify(e.name)}`),
      ),
    ].slice(0, 8);
    return { status: 'not_found', alternatives };
  }
  const candidates = (): { ordinal: number; tagName: string; preview: string }[] =>
    sameKey.map((e) => ({
      ordinal: e.ordinal,
      tagName: e.el.tagName.toLowerCase(),
      preview: elementActionPreview(e.el),
    }));
  if (wanted > sameKey.length) {
    // 序号越界(如只有 1 个却传 [2]):不是"多义",而是"没有这个序号"——错误归因必须分开
    return { status: 'out_of_range', matches: candidates() };
  }
  // wanted ∈ [1, sameKey.length] 已由上方检查保证
  return { status: 'ok', hit: sameKey[wanted - 1]! };
}

/**
 * selector 寻址的目标解析(动作工具的第二条寻址路)。
 * 用于**无 role / 无可访问名称**的可点元素(图片卡片、自绘按钮容器):它们进不了枚举清单,
 * 但模型能从 read_page(mode='tree') 或 read_element 看到。合成与枚举条目同形的对象,
 * 后续链路(摘要/CDP 前置/动作/after)完全复用。
 */
/**
 * 由已知元素构造枚举项(selector 寻址与坐标寻址共用):role/name 从元素本身读。
 * 序号无组内语义取 1(仅在结果 details 里出现,不参与 locator 解析)。
 */
function enumeratedFromElement(el: Element, libs: AccessibilityLibs): EnumeratedElement {
  let role = 'generic';
  try {
    role = (libs.getRole(el) || 'generic').toLowerCase();
  } catch {
    role = 'generic';
  }
  let name = '';
  try {
    name = (libs.computeAccessibleName(el) ?? '').replace(/\s+/g, ' ').trim();
  } catch {
    name = '';
  }
  return {
    el,
    role,
    name,
    ordinal: 1,
    disabled: libs.isDisabled(el) === true,
    visible: isElementVisible(el),
  };
}

function targetFromSelector(selector: string, libs: AccessibilityLibs): EnumeratedElement | null {
  const el = querySelectorDeep(selector);
  return el ? enumeratedFromElement(el, libs) : null;
}

function elementSummary(e: EnumeratedElement): {
  role: string;
  name: string;
  ordinal: number;
  tagName: string;
  preview: string;
} {
  return {
    role: e.role,
    name: e.name,
    ordinal: e.ordinal,
    tagName: e.el.tagName.toLowerCase(),
    preview: elementActionPreview(e.el),
  };
}

/**
 * 顶层视口坐标 (cx,cy) 上的遮挡判定:沿 frame 链**逐层**做命中测试。
 * 只判断顶层命中是不是 iframe 不够 —— iframe 内部自己的 overlay 仍会吃掉可信输入,
 * 使"确认的是 A、点到的是 B"。逐层不可判定时按遮挡处理(降级合成派发,不冒称未遮挡)。
 */
function occludedAtTopPoint(el: Element, cx: number, cy: number): boolean {
  return occludedAcrossFrames(el, cx, cy);
}

/**
 * 元素 → actionFeedback 的 duck-typed 字段形状(跨 realm 安全,只用 localName)。
 * contenteditable 的字段文本按**顶层 editing host** 的逻辑行读取:目标可能只是编辑器里的
 * 一个段落,只读它的文本会漏掉同宿主里的旧引用/旧段落。
 */
function fieldLikeOf(el: Element): FieldLike {
  const host = editingHostOf(el);
  return {
    localName: el.localName,
    isConnected: el.isConnected,
    value: (el as { value?: unknown }).value,
    isContentEditable: host !== null,
    text: host && host.isConnected && !isHidden(host) ? renderFieldText(host) : undefined,
  };
}

/**
 * fill 值回读:必须基于**重解析后的连接元素**(页面重渲染替换掉的游离节点不可信)。
 * 仅文本类字段参与核对;select/toggle 的值语义不同,不在此处下结论。
 */
function checkFill(el: Element, expected: string, submitted: boolean): FillCheck {
  const check = checkFillValue(fieldLikeOf(el), expected, { submitted });
  const host = editingHostOf(el);
  // contenteditable:文本匹配之外再报告一次结构事实(残留引用/缩进包裹),
  // 避免把“文字对”当成“旧格式已清干净”。input/textarea 不适用,不加结构声明。
  if (host && host.isConnected) check.structure = fieldStructureOf(host);
  return check;
}

/**
 * Enter 提交后回读输入框:空值 = 强提交信号;残留全文 = 可能没提交。
 * 只在元素仍连接时成立(重渲染替换掉的节点不可信)。
 */
function submitReadbackNote(el: Element): string[] {
  const current = el.isConnected ? readFieldValue(fieldLikeOf(el)) : null;
  if (current === null) return [];
  return current.trim() === ''
    ? ['Input is now empty — the Enter key likely submitted the text.']
    : [
        'Note: the text is still in the input field — the Enter key may NOT have submitted it. Consider clicking the send button instead.',
      ];
}

/** 动作前反馈:固定定位轮廓高亮 400ms(pointer-events:none,不影响命中测试与页面交互) */
function highlightElement(el: Element): void {
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return;
  const box = document.createElement('div');
  box.style.cssText =
    `position:fixed;left:${rect.left - 2}px;top:${rect.top - 2}px;width:${rect.width + 4}px;` +
    `height:${rect.height + 4}px;outline:2px solid #2563eb;outline-offset:0;border-radius:4px;` +
    'background:rgba(37,99,235,0.12);z-index:2147483646;pointer-events:none;';
  document.documentElement.appendChild(box);
  setTimeout(() => box.remove(), 400);
}

/**
 * 有界 settle:readyState complete(短上限)→ MutationObserver 100ms 静默(天花板 maxMs)→ 一帧 rAF。
 * 动作内置等待,不设独立等待工具(规格 8.4)。
 */
async function waitForSettle(maxMs = 3000): Promise<string[]> {
  if (document.readyState !== 'complete') {
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        document.removeEventListener('readystatechange', check);
        resolve();
      };
      const check = () => {
        if (document.readyState === 'complete') done();
      };
      const timer = setTimeout(done, 1500);
      document.addEventListener('readystatechange', check);
    });
  }
  await new Promise<void>((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      mo.disconnect();
      resolve();
    };
    let timer = setTimeout(finish, 100);
    const mo = new MutationObserver(() => {
      clearTimeout(timer);
      timer = setTimeout(finish, 100);
    });
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true });
    setTimeout(() => {
      mo.disconnect();
      resolve();
    }, maxMs);
  });
  // 隐藏 tab 的 rAF 完全暂停(不是节流):尾帧等待会永不 resolve → 工具永久挂死。
  // 已隐藏直接跳过;可见时与 visibilitychange 竞速(焦点被 _blank 新页抢走的瞬间迁移也能毫秒级短路)。
  if (document.hidden) {
    return ['settle_skipped: the tab lost focus (background tabs pause rendering); the post-action state could not be confirmed.'];
  }
  let hiddenMidway = false;
  await Promise.race([
    new Promise<void>((resolve) => requestAnimationFrame(() => resolve())),
    new Promise<void>((resolve) => {
      document.addEventListener(
        'visibilitychange',
        () => {
          if (document.hidden) {
            hiddenMidway = true;
            resolve();
          }
        },
        { once: true },
      );
    }),
  ]);
  return hiddenMidway
    ? ['settle_skipped: the tab lost focus (background tabs pause rendering); the post-action state could not be confirmed.']
    : [];
}

/**
 * 合成点击:scrollIntoView 居中 → 400ms 高亮 → 遮挡命中检测;
 * 命中失败走固定 fallback(直接在元素上派发事件序列,拍板:结果里注明)。
 * 事件为 untrusted(chrome.debugger 特权层条件触发,不排期)。返回注记(英文)。
 */
/**
 * 在元素上派发合成鼠标序列(click 的降级路径共用)。
 * clientX/clientY 可取显式视口坐标:坐标点击时元素中心与用户点的位置可能不同(大容器),
 * 事件坐标必须落到**用户点的那个点**上,否则依赖坐标的页面会反应错。
 */
function dispatchSyntheticClick(el: Element, point?: { x: number; y: number }): void {
  const rect = el.getBoundingClientRect();
  const x = point ? point.x : rect.left + rect.width / 2;
  const y = point ? point.y : rect.top + rect.height / 2;
  for (const type of ['mouseover', 'mousedown', 'mouseup', 'click']) {
    el.dispatchEvent(
      new MouseEvent(type, {
        view: window,
        bubbles: true,
        cancelable: true,
        composed: true,
        buttons: 1,
        clientX: x,
        clientY: y,
      }),
    );
  }
  if (typeof (el as HTMLElement).focus === 'function') (el as HTMLElement).focus();
}

function performClick(el: Element): string[] {
  const notes: string[] = [];
  el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  highlightElement(el);
  const rect = el.getBoundingClientRect();
  const x = rect.left + rect.width / 2;
  const y = rect.top + rect.height / 2;
  const hit = document.elementFromPoint(x, y);
  const clear = !!hit && (hit === el || el.contains(hit) || hit.contains(el));
  if (!clear && hit) {
    notes.push(
      `Element was occluded by <${hit.localName.toLowerCase()}>; the event sequence was dispatched directly on the element.`,
    );
  }
  dispatchSyntheticClick(el);
  return notes;
}

function isToggleElement(el: Element): boolean {
  if (isInputEl(el) && (inputTypeOf(el) === 'checkbox' || inputTypeOf(el) === 'radio')) return true;
  const role = el.getAttribute('role');
  return (
    role === 'switch' ||
    role === 'checkbox' ||
    role === 'radio' ||
    el.hasAttribute('aria-checked') ||
    el.hasAttribute('aria-pressed')
  );
}

/** 文本类:input(非按钮型/非日期/范围/色彩等非文本输入)/textarea/contenteditable;checkbox/radio 已被 toggle 分支接走 */
function isTextLikeElement(el: Element): boolean {
  // 判型一律走 localName(跨 realm 安全):同源 iframe 内的元素不是本窗口构造器实例,
  // instanceof 会漏判 —— 后果是搜索可见的字段在批准后报 unsupported_element,无法填。
  if (isTextareaEl(el)) return true;
  if (isInputEl(el)) {
    return ![
      'button', 'submit', 'reset', 'image', 'file', 'hidden', 'checkbox', 'radio',
      'date', 'datetime-local', 'month', 'time', 'week', 'range', 'color',
    ].includes(inputTypeOf(el));
  }
  return editingHostOf(el) !== null;
}

function dispatchInputAndChange(el: Element): void {
  el.dispatchEvent(new Event('input', { bubbles: true }));
  el.dispatchEvent(new Event('change', { bubbles: true }));
}

/**
 * contenteditable 整体替换(Playwright fill 同机制):先聚焦**顶层 editing host**、
 * 用 Range 选中全部内容,再走浏览器编辑命令写入。
 * 关键点:
 * ① 选区必须覆盖整个宿主 —— 只选点到的段落会把新文本写进旧引用/旧 padding 里;
 * ② 清空用 execCommand('delete') 而不是直接赋值 DOM —— 保留编辑器自身的事件/撤销栈,
 *    绝不在编辑器拒绝后强改 DOM 再宣称成功;
 * ③ 清空后若选区落在 blockquote 内,outdent 掉这个空包裹层,避免新文本继承引用缩进;
 * ④ 不回退 textContent 赋值:写入结果由 after 回读按逻辑字段文本严格核对,失败如实报 mismatch。
 */
function fillContentEditable(host: Element, value: string): string[] {
  const notes: string[] = [];
  const doc = host.ownerDocument;
  const view = doc.defaultView ?? window;
  try {
    (host as HTMLElement).focus();
    const selection = view.getSelection?.();
    if (!selection) {
      notes.push('The field selection is unavailable in this frame; no text was written (no direct DOM override was attempted).');
      return notes;
    }
    const range = doc.createRange();
    range.selectNodeContents(host);
    selection.removeAllRanges();
    selection.addRange(range);
    if (typeof doc.execCommand !== 'function') {
      notes.push('The editing command API is unavailable in this frame; no text was written (no direct DOM override was attempted).');
      return notes;
    }
    doc.execCommand('delete');
    // 清空后残留的空包裹层(典型是引用回复的 blockquote):用浏览器 outdent 清掉。
    // 有界且看进展:只跟随选区对当前 blockquote 包裹,最多 2 层(双层引用);
    // outdent 没改变最近包裹就立即停,不做盲目命令循环。
    const nearestQuote = (): Element | null => {
      const anchor = selection.anchorNode ?? null;
      const anchorEl =
        anchor === null
          ? null
          : anchor.nodeType === Node.ELEMENT_NODE
            ? (anchor as Element)
            : anchor.parentElement;
      const quote = anchorEl?.closest('blockquote') ?? null;
      return quote && quote !== host && host.contains(quote) ? quote : null;
    };
    let quote = nearestQuote();
    for (let depth = 0; depth < 2 && quote; depth++) {
      doc.execCommand('outdent');
      const next = nearestQuote();
      if (next === quote) break;
      quote = next;
    }
    if (value !== '') {
      const inserted = doc.execCommand('insertText', false, value);
      if (!inserted) {
        notes.push(
          'The editor rejected the synthesized text (insertText returned false); the field was left as the editor rendered it.',
        );
      }
    }
  } catch {
    notes.push('The synthesized edit failed in this editor; the field was left as the editor rendered it.');
  }
  return notes;
}

/**
 * 受控填充(AhYi8 模式,无 CDP 特权层):
 * select 按 value/text 匹配选项;toggle 只收 true/false(原生 click() 切换);
 * 文本类 = focus → 全选 → 原生 prototype setter(绕 React/Vue 值跟踪)→ input/change;
 * contenteditable = 聚焦顶层 editing host → 整体选中/清空 → execCommand('insertText')
 * (见 fillContentEditable)。空串 = 明确清空语义。
 */
/** 合成 Enter 键序列(fill submit 用;untrusted,与 click 同哲学) */
function dispatchEnter(el: Element): void {
  for (const type of ['keydown', 'keypress', 'keyup']) {
    el.dispatchEvent(
      new KeyboardEvent(type, {
        key: 'Enter',
        code: 'Enter',
        keyCode: 13,
        which: 13,
        bubbles: true,
        cancelable: true,
      }),
    );
  }
}

function performFill(
  el: Element,
  value: string,
  submit?: 'enter',
): { notes: string[] } | { fail: { reason: 'option_not_found' | 'unsupported_element' | 'invalid_value'; options?: string[] } } {
  const notes: string[] = [];
  if (isSelectEl(el)) {
    const target = Array.from((el as HTMLSelectElement).options).find(
      (o) => o.value === value || o.text.trim() === value,
    );
    if (!target) {
      return {
        fail: {
          reason: 'option_not_found',
          options: Array.from((el as HTMLSelectElement).options)
            .map((o) => o.text.trim())
            .slice(0, 20),
        },
      };
    }
    (el as HTMLSelectElement).value = target.value;
    dispatchInputAndChange(el);
    return { notes };
  }
  if (isToggleElement(el)) {
    const normalized = value.trim().toLowerCase();
    if (normalized !== 'true' && normalized !== 'false') {
      return { fail: { reason: 'invalid_value' } };
    }
    const target = normalized === 'true';
    if (isInputEl(el)) {
      const box = el as HTMLInputElement;
      if (inputTypeOf(el) === 'radio' && !target && box.checked) {
        notes.push('Radio buttons cannot be unchecked directly; select another option instead.');
        return { notes };
      }
      if (box.checked === target) {
        notes.push('The element was already in the requested state; nothing changed.');
        return { notes };
      }
      box.click();
      if (box.checked !== target) {
        box.checked = target;
        dispatchInputAndChange(el);
      }
      return { notes };
    }
    const nextValue = target ? 'true' : 'false';
    if (el.hasAttribute('aria-checked')) el.setAttribute('aria-checked', nextValue);
    if (el.hasAttribute('aria-pressed')) el.setAttribute('aria-pressed', nextValue);
    if (typeof (el as HTMLElement).click === 'function') (el as HTMLElement).click();
    dispatchInputAndChange(el);
    return { notes };
  }
  if (isTextLikeElement(el)) {
    // 原生 input/textarea 即使嵌在可编辑容器里也走原生 setter,不能被宿主分支接管
    const host = isInputEl(el) || isTextareaEl(el) ? null : editingHostOf(el);
    if (host) {
      notes.push(...fillContentEditable(host, value));
      if (submit === 'enter') dispatchEnter(host);
      return { notes };
    }
    (el as HTMLElement).focus();
    if (typeof (el as HTMLInputElement).select === 'function') (el as HTMLInputElement).select();
    setNativeValue(el, value);
    dispatchInputAndChange(el);
    if (submit === 'enter') dispatchEnter(el);
    return { notes };
  }
  return { fail: { reason: 'unsupported_element' } };
}

/**
 * 走**元素所属窗口**的原生 value setter(绕 React/Vue 值跟踪)。
 * 必须用 ownerDocument.defaultView 的构造器:同源 iframe 内的元素不属于本窗口 realm,
 * 拿本窗口的 HTMLInputElement.prototype 描述符去 call 会取错原型(或拿不到描述符)。
 */
function setNativeValue(el: Element, value: string): void {
  const view = (el.ownerDocument?.defaultView ?? window) as Window & {
    HTMLTextAreaElement?: { prototype: object };
    HTMLInputElement?: { prototype: object };
  };
  const proto = isTextareaEl(el) ? view.HTMLTextAreaElement?.prototype : view.HTMLInputElement?.prototype;
  const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : undefined;
  if (desc?.set) desc.set.call(el, value);
  else (el as HTMLInputElement).value = value;
}

/** 真实滚轮单 tick ≈ 120px;amount(px)折算 tick 数(1-12),缺省 3 tick ≈ 轻滚一下 */
const WHEEL_TICK_PX = 120;
function wheelTickCount(amount: number | undefined): number {
  if (typeof amount === 'number' && amount > 0) {
    return Math.min(12, Math.max(1, Math.round(amount / WHEEL_TICK_PX)));
  }
  return 3;
}

/** 视口中心内容指纹(tagName+className+短文本):横向切卡/变换切换页 rect 不动也能检出内容变化 */
function contentFingerprintAtCenter(): string {
  const el = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
  if (!(el instanceof Element)) return '';
  const c = typeof el.className === 'string' ? el.className.slice(0, 60) : '';
  return `${el.tagName}.${c}#${(el.textContent ?? '').slice(0, 120)}`;
}

/** 在目标上 scrollBy 并返回实际移动量(像素,横纵合计);不可滚目标无副作用 */
function applyScroll(target: Element, dx: number, dy: number): number {
  const beforeX = target.scrollLeft;
  const beforeY = target.scrollTop;
  target.scrollBy({ left: dx, top: dy, behavior: 'instant' });
  return Math.abs(target.scrollLeft - beforeX) + Math.abs(target.scrollTop - beforeY);
}

/** 最近的可滚动祖先(含自身):overflow 可滚且确有真实滚动态(余量 ≥ 50px)。html/body 主滚动不归此 */
function findScrollableAncestor(start: Element | null, vertical: boolean): Element | null {
  let node: Element | null = start;
  while (node && node !== document.documentElement && node !== document.body) {
    if (node instanceof HTMLElement) {
      const style = getComputedStyle(node);
      const ov = vertical ? style.overflowY : style.overflowX;
      const scrollSize = vertical ? node.scrollHeight : node.scrollWidth;
      const clientSize = vertical ? node.clientHeight : node.clientWidth;
      if ((ov === 'auto' || ov === 'scroll' || ov === 'overlay') && scrollSize > clientSize + 50) {
        return node;
      }
    }
    node = node.parentElement;
  }
  return null;
}

    /** 滚动劫持/画廊页兜底:连发合成 wheel ticks(真实滚轮惯性)。合成事件不触发浏览器默认滚动
 *  (no isTrusted),但页面自身的 wheel 监听器(翻页/切卡)照常收到——对原生滚动页零副作用。
 *  返回是否观察到中心内容变化(指纹对比,横向切换同样检出)。 */
async function dispatchWheelTicks(center: Element | null, vertical: boolean, signed: number, ticks: number): Promise<boolean> {
  const targetEl = center instanceof Element ? center : document.documentElement;
  const before = contentFingerprintAtCenter();
  for (let i = 0; i < ticks; i++) {
    targetEl.dispatchEvent(
      new WheelEvent('wheel', {
        deltaX: vertical ? 0 : signed,
        deltaY: vertical ? signed : 0,
        deltaMode: 0,
        bubbles: true,
        cancelable: true,
        composed: true,
      }),
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 30));
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 400));
  return contentFingerprintAtCenter() !== before;
}

/** 滚动容器位置快照(模型可见反馈:实际 before/after 与可滚边界,而非只报“已派发手势”) */
function scrollPositionOf(target: Element): { x: number; y: number; maxX: number; maxY: number } {
  return {
    x: Math.round(target.scrollLeft),
    y: Math.round(target.scrollTop),
    maxX: Math.max(0, Math.round(target.scrollWidth - target.clientWidth)),
    maxY: Math.max(0, Math.round(target.scrollHeight - target.clientHeight)),
  };
}

/** 滚动:mode='wheel' = 模拟鼠标滚轮(合成 wheel ticks,页面自行响应——原生滚动/snap/劫持切卡/画廊全部一致;
 *  合成不触发浏览器默认滚动,原生滚动页返回 moved:false,由 sidepanel 侧 CDP 可信滚轮接管);
 *  mode='js' = CDP 不可用时的滚动条快路径(不经过页面监听,行为与真实鼠标不一致,仅兜底)。 */
async function performScroll(
  el: Element | null,
  direction: string,
  amount: number | undefined,
  mode: 'wheel' | 'js',
): Promise<{ notes: string[]; moved: boolean }> {
  if (el) {
    const scrollerBefore = document.scrollingElement || document.documentElement;
    const before = scrollPositionOf(scrollerBefore);
    el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
    highlightElement(el);
    const after = scrollPositionOf(document.scrollingElement || document.documentElement);
    const rect = el.getBoundingClientRect();
    const inView =
      rect.bottom > 0 && rect.top < window.innerHeight && rect.right > 0 && rect.left < window.innerWidth;
    return {
      moved: true,
      notes: [
        inView
          ? `Scrolled the target element into view (scroll position y ${before.y} → ${after.y} of ${after.maxY}).`
          : `Scrolled toward the target element, but it may still be out of view (scroll position y ${before.y} → ${after.y} of ${after.maxY}).`,
      ],
    };
  }
  const vertical = direction === 'up' || direction === 'down';

  // 0) 模拟鼠标滚轮:合成 wheel ticks(页面自己的监听/默认滚动/snap 决定行为)。
  // 原生可滚页(document 有余量)直接跳过合成:合成不触发浏览器默认滚动,只有 CDP 手势等效
  if (mode === 'wheel') {
    const scroller = document.scrollingElement || document.documentElement;
    const before = scrollPositionOf(scroller);
    if (scroller.scrollHeight > scroller.clientHeight + 50) {
      return {
        moved: false,
        notes: [
          `Viewport is natively scrollable; wheel ticks alone cannot trigger default scrolling (position y ${before.y} of ${before.maxY}).`,
        ],
      };
    }
    const center = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
    const dirSign = direction === 'up' || direction === 'left' ? -1 : 1;
    const moved = await dispatchWheelTicks(
      center instanceof Element ? center : null,
      vertical,
      dirSign * WHEEL_TICK_PX,
      wheelTickCount(amount),
    );
    const after = scrollPositionOf(document.scrollingElement || document.documentElement);
    return {
      moved,
      notes: moved
        ? [`Dispatched wheel ticks; the page responded (content changed; scroll position y ${before.y} → ${after.y} of ${after.maxY}).`]
        : [`Dispatched wheel ticks to the page; content did not change measurably (scroll position y ${before.y} → ${after.y} of ${after.maxY}).`],
    };
  }

  // js 模式:滚动条快路径(CDP 不可用时)
  const viewport = vertical
    ? document.documentElement.clientHeight || window.innerHeight
    : document.documentElement.clientWidth || window.innerWidth;
  const delta =
    typeof amount === 'number' && amount > 0
      ? Math.min(Math.round(amount), 10000)
      : Math.min(120, Math.max(40, Math.round(viewport * 0.12)));
  const signed = direction === 'up' || direction === 'left' ? -delta : delta;
  const dx = vertical ? 0 : signed;
  const dy = vertical ? signed : 0;

  // 1) 主滚动视口(document.scrollingElement 兼容 quirks/标准模式;注记报告实际位移而非请求量)
  const scroller = document.scrollingElement || document.documentElement;
  const mainBefore = scrollPositionOf(scroller);
  const mainMoved = applyScroll(scroller, dx, dy);
  const mainAfter = scrollPositionOf(scroller);
  if (mainMoved > 2) {
    return {
      moved: true,
      notes: [
        `Scrolled ${direction} by ${mainMoved}px (requested ${delta}px; position ${vertical ? `y ${mainBefore.y} → ${mainAfter.y} of ${mainAfter.maxY}` : `x ${mainBefore.x} → ${mainAfter.x} of ${mainAfter.maxX}`}).`,
      ],
    };
  }
  // 2) 视口中心元素的最近可滚容器(覆盖 main/面板/聊天窗等内嵌滚动)
  const center = document.elementFromPoint(window.innerWidth / 2, window.innerHeight / 2);
  const container = findScrollableAncestor(center instanceof Element ? center : null, vertical);
  let containerEdge = false;
  if (container) {
    const containerBefore = scrollPositionOf(container);
    const containerMoved = applyScroll(container, dx, dy);
    const containerAfter = scrollPositionOf(container);
    if (containerMoved > 2) {
      return {
        moved: true,
        notes: [
          `Scrolled ${direction} by ${containerMoved}px (requested ${delta}px) inside a scrollable container (position ${vertical ? `y ${containerBefore.y} → ${containerAfter.y} of ${containerAfter.maxY}` : `x ${containerBefore.x} → ${containerAfter.x} of ${containerAfter.maxX}`}).`,
        ],
      };
    }
    containerEdge = true;
  }
  if (containerEdge) {
    const edge = container ? scrollPositionOf(container) : null;
    return {
      moved: false,
      notes: [
        edge
          ? `Viewport is not scrollable in this direction; the scrollable container is at its edge (position ${vertical ? `y ${edge.y} of ${edge.maxY}` : `x ${edge.x} of ${edge.maxX}`}).`
          : 'Viewport is not scrollable in this direction; the scrollable container is at its edge.',
      ],
    };
  }
  const mainPos = scrollPositionOf(scroller);
  return {
    moved: false,
    notes: [
      `Viewport is not scrollable in this direction; no scrollable content found in the page (position ${vertical ? `y ${mainPos.y} of ${mainPos.maxY}` : `x ${mainPos.x} of ${mainPos.maxX}`}).`,
    ],
  };
}

/** 视口坐标解析(坐标点击):必须是成对的有限数;取整避免子像素抖动 */
function parsePoint(raw: unknown): { x: number; y: number } | null {
  if (!raw || typeof raw !== 'object') return null;
  const p = raw as { x?: unknown; y?: unknown };
  if (typeof p.x !== 'number' || typeof p.y !== 'number') return null;
  if (!Number.isFinite(p.x) || !Number.isFinite(p.y)) return null;
  return { x: Math.round(p.x), y: Math.round(p.y) };
}

/** 视口尺寸与设备像素比(截图坐标换算用;截图是可视区截图,坐标同系) */
function viewportInfo(): { width: number; height: number; devicePixelRatio: number } {
  return {
    width: document.documentElement.clientWidth || window.innerWidth,
    height: document.documentElement.clientHeight || window.innerHeight,
    devicePixelRatio: window.devicePixelRatio || 1,
  };
}

export async function runPageAction(message: {
  action?: unknown;
  locator?: unknown;
  selector?: unknown;
  point?: unknown;
  value?: unknown;
  direction?: unknown;
  amount?: unknown;
  submit?: unknown;
  mode?: unknown;
  beforeSummary?: unknown;
  beforeUrl?: unknown;
  /** 'after' 请求专用:原动作类型(click/fill)——值回读需知道是 fill 还是 click */
  afterAction?: unknown;
}): Promise<PageActionResult> {
  const urlBefore = location.href;
  const action = message.action;
  // 视口尺寸查询不需要 a11y 库:必须放在取库**之前** —— 否则库加载失败会连带
  // 截图坐标换算信息一起消失(实测症状:截图结果没有 Viewport 行)
  if (action === 'viewport') {
    const vp = viewportInfo();
    return {
      ok: true,
      url: urlBefore,
      title: document.title,
      notes: [],
      viewport: { width: vp.width, height: vp.height },
      devicePixelRatio: vp.devicePixelRatio,
    };
  }
  const libs = await loadAccessibilityLibs();
  if (!libs) return { ok: false, url: urlBefore, reason: 'action_failed' };
  if (action === 'scroll') {
    const direction = typeof message.direction === 'string' ? message.direction : '';
    if (direction !== 'up' && direction !== 'down' && direction !== 'left' && direction !== 'right') {
      return { ok: false, url: urlBefore, reason: 'invalid_value' };
    }
    const amount = typeof message.amount === 'number' && message.amount > 0 ? message.amount : undefined;
    let target: Element | null = null;
    let summary: ResolvedActionElement | undefined;
    const locator = parseLocator(message.locator);
    if (locator) {
      const res = resolveLocator(enumerateInteractiveElements(libs), locator);
      if (res.status === 'not_found') return { ok: false, url: urlBefore, reason: 'not_found', alternatives: res.alternatives };
      if (res.status === 'out_of_range') return { ok: false, url: urlBefore, reason: 'out_of_range', matches: res.matches };
      if (res.status === 'ambiguous') return { ok: false, url: urlBefore, reason: 'ambiguous', matches: res.matches };
      target = res.hit.el;
      summary = elementSummary(res.hit);
    }
    const mode = message.mode === 'js' ? 'js' : 'wheel';
    const { notes, moved } = await performScroll(target, direction, amount, mode);
    notes.push(...(await waitForSettle(1500)));
    return {
      ok: true,
      url: location.href,
      title: document.title,
      element: summary,
      notes,
      ...(moved ? {} : { moved: false as const }),
      ...(moved ? {} : { viewport: { width: window.innerWidth, height: window.innerHeight } }),
    };
  }

  // after = CDP 可信动作执行后的后置观察:不要求目标仍解析成功——
  // 元素消失本身就是重要的动作生效信号,必须能作为注记返回而非 not_found 错误
  if (action === 'after') {
    // 寻址与前置请求一致:selector 目标必须走同一条重解析路,否则后置观察直接失效
    const selector = typeof message.selector === 'string' ? message.selector.trim() : '';
    const locator = selector ? null : parseLocator(message.locator);
    if (!selector && !locator) return { ok: false, url: urlBefore, reason: 'invalid_value' };
    const notes: string[] = [];
    // 导航检测:与「动作前」URL 比对(后置请求到达时页面可能已是新文档)
    const beforeUrl = typeof message.beforeUrl === 'string' ? message.beforeUrl : location.href;
    notes.push(...(await waitForSettle()));
    if (location.href !== beforeUrl) {
      notes.push(`navigation_started: the page navigated to ${location.href}; element state may have changed.`);
    } else {
      try {
        const direct = selector ? targetFromSelector(selector, libs) : null;
        const locatorHit = locator ? resolveLocator(enumerateInteractiveElements(libs), locator) : null;
        // locator 变多义时既不算 gone 也不算 hit → 不注记(语义不明,注记反而误导)
        const gone = selector ? !direct : locatorHit?.status === 'not_found';
        const hit = selector ? direct : locatorHit?.status === 'ok' ? locatorHit.hit : null;
        if (gone) {
          notes.push('after: the target no longer resolves — the element is gone (often a strong signal the action took effect).');
        } else if (hit) {
          const afterSummary = elementSummary(hit);
          const before = (message.beforeSummary ?? null) as ResolvedActionElement | null;
          if (message.afterAction === 'fill') {
            // 值回读只对文本类字段成立(select/toggle 的值语义不同,不做值核对)
            if (isTextLikeElement(hit.el)) {
              const expected = typeof message.value === 'string' ? message.value : '';
              notes.push(
                renderFillAfterNote(
                  afterSummary,
                  checkFill(hit.el, expected, message.submit === 'enter'),
                ),
              );
            }
          } else {
            // click:只报告目标预览事实,不宣称页面未变/任务完成
            notes.push(
              renderClickAfterNote(
                afterSummary,
                before ? { tagName: before.tagName, preview: before.preview } : null,
              ),
            );
          }
          // 提交事实信号:回读输入框(仅 Enter 提交场景;元素消失时跳过)
          if (message.submit === 'enter') {
            notes.push(...submitReadbackNote(hit.el));
          }
        }
      } catch {
        /* After 检查失败不影响动作结果 */
      }
    }
    return { ok: true, url: location.href, title: document.title, notes };
  }

  if (action === 'resolve' || action === 'click' || action === 'fill') {
    // 坐标寻址(vision → 动作):不做元素解析/高亮/遮挡检测 —— 用户截图上看到的就是目标。
    // 与 locator/selector 互斥(工具侧已拦);fill 不接受坐标(填充需要元素语义)。
    const point = parsePoint(message.point);
    if (point) {
      if (action === 'fill') return { ok: false, url: urlBefore, reason: 'invalid_value' };
      // elementFromPoint 对**视口外**坐标可能抛异常(而非返回 null):两种都要归为"该点无元素",
      // 否则异常被外层 catch 吞成 not_found,模型会得到"locator 找不到元素"这种错误归因
      let at: Element | null = null;
      try {
        at = document.elementFromPoint(point.x, point.y);
      } catch {
        at = null;
      }
      if (!at) return { ok: false, url: urlBefore, reason: 'no_element_at_point' };
      const hit = enumeratedFromElement(at, libs);
      const summary = elementSummary(hit);
      if (action === 'resolve') {
        return {
          ok: true,
          url: urlBefore,
          title: document.title,
          element: summary,
          notes: [],
          // 用**请求的坐标**而非元素中心:大容器(如整块卡片区)的中心往往不是用户要点的位置
          centerPoint: point,
          // 显式坐标:遮挡与否正是用户看到的画面,不判定
          occluded: false,
          canTextInput: false,
          disabled: hit.disabled === true,
          hidden: hit.visible === false,
        };
      }
      // click 的合成降级路径(CDP 不可用时走这里):不滚动、不高亮 —— 坐标是相对**当前**视口给定的
      dispatchSyntheticClick(at, point);
      const notes: string[] = [];
      const urlAfterAct = location.href;
      notes.push(...(await waitForSettle()));
      if (location.href !== urlAfterAct) {
        notes.push(`navigation_started: the page navigated to ${location.href}; element state may have changed.`);
      }
      return { ok: true, url: location.href, title: document.title, element: summary, notes };
    }
    // 寻址二选一:selector 优先(它只能来自显式传入;两者同给时由工具侧拦下)
    const selector = typeof message.selector === 'string' ? message.selector.trim() : '';
    const locator = selector ? null : parseLocator(message.locator);
    if (!selector && !locator) return { ok: false, url: urlBefore, reason: 'invalid_value' };
    let hit: EnumeratedElement;
    if (selector) {
      const fromSelector = targetFromSelector(selector, libs);
      if (!fromSelector) return { ok: false, url: urlBefore, reason: 'not_found' };
      hit = fromSelector;
    } else {
      const res = resolveLocator(enumerateInteractiveElements(libs), locator!);
      if (res.status === 'not_found') {
        return { ok: false, url: urlBefore, reason: 'not_found', alternatives: res.alternatives };
      }
      if (res.status === 'out_of_range') {
        return { ok: false, url: urlBefore, reason: 'out_of_range', matches: res.matches };
      }
      if (res.status === 'ambiguous') {
        return { ok: false, url: urlBefore, reason: 'ambiguous', matches: res.matches };
      }
      hit = res.hit;
    }
    /** 动作后重解析同一目标(after 注记);gone=目标消失,unknown=无法判定(如变多义) */
    const resolveTargetAgain = ():
      | { status: 'ok'; hit: EnumeratedElement }
      | { status: 'gone' }
      | { status: 'unknown' } => {
      if (selector) {
        const again = targetFromSelector(selector, libs);
        return again ? { status: 'ok', hit: again } : { status: 'gone' };
      }
      const again = resolveLocator(enumerateInteractiveElements(libs), locator!);
      if (again.status === 'not_found') return { status: 'gone' };
      if (again.status === 'ok') return { status: 'ok', hit: again.hit };
      return { status: 'unknown' };
    };
    const summary = elementSummary(hit);
    if (action === 'resolve') {
      // CDP 可信执行前置:元素中心**顶层视口**坐标(iframe 内元素必须叠加 frame 偏移,
      // 不能拿子文档坐标当顶层) + 遮挡旗标 + 状态旗标
      const rect = topViewportRect(hit.el);
      const hasRect = rect.width > 0 && rect.height > 0;
      const cx = Math.round(rect.left + rect.width / 2);
      const cy = Math.round(rect.top + rect.height / 2);
      const inViewport =
        hasRect && cx >= 0 && cy >= 0 && cx < window.innerWidth && cy < window.innerHeight;
      const occluded = inViewport ? occludedAtTopPoint(hit.el, cx, cy) : false;
      return {
        ok: true,
        url: urlBefore,
        title: document.title,
        element: summary,
        notes: [],
        ...(inViewport ? { centerPoint: { x: cx, y: cy }, occluded } : {}),
        // contenteditable 不在 CDP 分支填充:CDP 只能点击中心再 Ctrl+A,点击点
        // 落在引用段落/内边距上会把新文本继承进旧引用结构。它由内容侧聚焦顶层
        // editing host、整体选中后走编辑命令(见 fillContentEditable),故不标记
        // 为 CDP 文本输入目标。
        canTextInput:
          isTextLikeElement(hit.el) &&
          (isInputEl(hit.el) || isTextareaEl(hit.el) || editingHostOf(hit.el) === null),
        disabled: hit.disabled === true,
        hidden: hit.visible === false,
      };
    }

    const notes: string[] = [];
    if (hit.disabled) {
      notes.push('Note: the target element is disabled; the browser may ignore the interaction.');
    }
    if (!hit.visible) {
      notes.push('Note: the target element is currently not visible.');
    }
    let fail: { reason: 'option_not_found' | 'unsupported_element' | 'invalid_value'; options?: string[] } | undefined;
    const value = typeof message.value === 'string' ? message.value : '';
    const submit = message.submit === 'enter' ? ('enter' as const) : undefined;

    if (action === 'click') {
      notes.push(...performClick(hit.el));
    } else {
      const filled = performFill(hit.el, value, submit);
      if ('fail' in filled) fail = filled.fail;
      else notes.push(...filled.notes);
    }
    if (fail) return { ok: false, url: location.href, reason: fail.reason, options: fail.options };
    const urlAfterAct = location.href;
    notes.push(...(await waitForSettle()));
    if (location.href !== urlAfterAct) {
      notes.push(`navigation_started: the page navigated to ${location.href}; element state may have changed.`);
    } else if (!notes.some((n) => n.startsWith('navigation_started'))) {
      // 步④ Before/After:重解析同一目标,只对**连接元素**下结论。
      // 仅同 tab 导航时跳过(上下文已重建);settle_skipped(失焦)不跳——后台 DOM 查询正常可用
      try {
        const after = resolveTargetAgain();
        if (after.status === 'gone') {
          notes.push('after: the target no longer resolves — the element is gone (often a strong signal the action took effect).');
        } else if (after.status === 'ok') {
          const afterSummary = elementSummary(after.hit);
          if (action === 'fill') {
            // 值回读只对文本类字段成立(select/toggle 的值语义不同,不做值核对)
            if (isTextLikeElement(after.hit.el)) {
              notes.push(
                renderFillAfterNote(
                  afterSummary,
                  checkFill(after.hit.el, value, submit === 'enter'),
                ),
              );
            }
          } else {
            // click:只报告目标预览事实,不宣称页面未变/任务完成
            notes.push(renderClickAfterNote(afterSummary, summary));
          }
          // 提交事实信号:回读输入框(不可跨站判定"已提交",但值变化是强信号——
          // 大多数聊天站发送后会清空输入框;残留全文 = Enter 大概率未生效)
          if (action === 'fill' && submit === 'enter') {
            notes.push(...submitReadbackNote(after.hit.el));
          }
        }
        // ambiguous:同名元素变多,语义不明,不注记(避免误导)
      } catch {
        /* After 检查失败不影响动作结果 */
      }
    }
    return { ok: true, url: location.href, title: document.title, element: summary, notes };
  }

  return { ok: false, url: urlBefore, reason: 'invalid_value' };
}
