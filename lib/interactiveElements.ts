/**
 * 交互元素发现(search_element 与 click/fill 的 locator 解析共用的单一枚举来源)。
 *
 * 从 entrypoints/content.ts 的 main() 闭包抽出:除 accessibilityLibsPromise 这个懒加载缓存外
 * 无状态,只依赖全局 `document`/`location` 与 dom-accessibility-api(动态导入,冷启动零成本)。
 * 步② 的 locator 解析必须复用 enumerateInteractiveElements,保证 [N] 序号与 role 值可重现。
 */
import { SEARCH_ELEMENT_LIMIT } from './types';
import type { SearchElementsResult } from './pageContext';
import { clickableCardLabel } from './clickableCards';
import { collapseInline } from './pageMarkdown';

/** 元素文本预览(去空白坍缩后的前 100 字) */
export function elementPreview(el: Element): string {
  return collapseInline(el.textContent ?? '').slice(0, 100);
}

/** 交互 ARIA role 白名单(规格 8.4 自研 role 子集;自定义 listbox 的 li[role=option] 亦在此) */
export const INTERACTIVE_ROLES = new Set([
  'button',
  'link',
  'textbox',
  'searchbox',
  'combobox',
  'checkbox',
  'radio',
  'switch',
  'slider',
  'spinbutton',
  'tab',
  'menuitem',
  'menuitemcheckbox',
  'menuitemradio',
  'option',
  'treeitem',
  'listbox',
]);

/** 不下钻的子树:原生 <select>/<datalist> 的选项由外层 combobox 代表,避免吃掉预算 */
export const SEARCH_SKIP_SUBTREE_SELECTOR = 'option, optgroup, datalist';

/** dom-accessibility-api 模块类型(运行时经动态导入加载,冷启动零成本) */
export type AccessibilityLibs = typeof import('dom-accessibility-api');

/** 可访问性库缓存:加载失败则缓存降级(之后一直返回错误载荷) */
let accessibilityLibsPromise: Promise<AccessibilityLibs | null> | null = null;

export function loadAccessibilityLibs(): Promise<AccessibilityLibs | null> {
  if (!accessibilityLibsPromise) {
    accessibilityLibsPromise = import('dom-accessibility-api').catch(() => null);
  }
  return accessibilityLibsPromise;
}

/**
 * 元素类型判定**必须跨 realm 安全**:同源 iframe 里的元素不是本窗口构造器的实例,
 * `el instanceof HTMLInputElement` 会漏判 —— 后果不只是丢字段,而是密码保护被整个跳过
 * (例如 iframe 内 `type=password` 的框会落到 aria-valuetext 分支把值回传)。
 */
export const isInputEl = (el: Element): boolean => el.localName === 'input';
export const isTextareaEl = (el: Element): boolean => el.localName === 'textarea';
export const isSelectEl = (el: Element): boolean => el.localName === 'select';
export const isAnchorEl = (el: Element): boolean => el.localName === 'a';
export const inputTypeOf = (el: Element): string =>
  isInputEl(el) ? (((el as HTMLInputElement).type || 'text') as string).toLowerCase() : '';
export const isPasswordEl = (el: Element): boolean => inputTypeOf(el) === 'password';

/** 截断留痕:模型必须能区分"原文到底"与"被截断"(静默 slice 会让它以为内容完整) */
export function clipMarked(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value;
}

/** DOM 标签启发:getRole 未映射但可交互的 HTML(input 含 password/date 等无隐式 ARIA role 的类型) */
function isDomInteractive(el: Element): boolean {
  switch (el.localName) {
    case 'input': {
      const type = (el as HTMLInputElement).type;
      return type !== 'hidden' && type !== 'file';
    }
    case 'textarea':
    case 'select':
    case 'button':
    case 'summary':
      return true;
    case 'a':
    case 'area':
      return el.hasAttribute('href');
    default:
      return (el as HTMLElement).isContentEditable;
  }
}

/** 候选判定:DOM 标签启发 ∪ tabIndex≥0(规格白名单语义,自定义可焦容器) ∪ 交互 role 白名单 */
function isInteractiveCandidate(el: Element, getRole: AccessibilityLibs['getRole']): boolean {
  if (isDomInteractive(el)) return true;
  const tabIndex = (el as HTMLElement).tabIndex;
  if (typeof tabIndex === 'number' && tabIndex >= 0) return true;
  // ARIA role 大小写不敏感;库对显式 role 属性原样返回,统一小写后匹配
  const role = getRole(el)?.toLowerCase() ?? null;
  return role !== null && INTERACTIVE_ROLES.has(role);
}

/**
 * 生效 role = getRole(显式 role 属性 + 隐式映射),另兑底无隐式 ARIA role 的交互 HTML
 * (password/date 等文本类 input、contenteditable → textbox);presentation/none 与 file
 * input 视为不可寻址直接丢弃;tabIndex-only 纯容器 → generic。
 * 步② click/fill 的 locator 解析必须复用同一函数,保证 [N] 序号与 role 值可重现。
 */
export function effectiveRole(el: Element, getRole: AccessibilityLibs['getRole']): string | null {
  // ARIA role 大小写不敏感;库对显式 role 属性原样返回,统一小写(白名单匹配与输出同此)
  const role = getRole(el)?.toLowerCase() ?? null;
  if (role === 'presentation' || role === 'none') return null;
  if (role) return role;
  if ((el as HTMLElement).isContentEditable) return 'textbox';
  if (el.localName === 'input') {
    // file input 无法以 role+name 语义寻址,兑现“不可寻址直接丢弃”(否则 tabIndex 分支会把它
    // 以假 textbox 入列,污染无名文本框序号组)
    return (el as HTMLInputElement).type === 'file' ? null : 'textbox';
  }
  if (el.localName === 'textarea') return 'textbox';
  return 'generic';
}

/** 可见性 = 未被 AX 排除(aria-hidden 子树)+ 渲染可见(checkVisibility:display:none 祖先/visibility/opacity)+ 非零尺寸 */
export function isElementVisible(el: Element): boolean {
  if (el.closest('[aria-hidden="true"]')) return false;
  // checkVisibility 自 Chrome 105 起可用(manifest 已钉 135+):覆盖 display:none 祖先/visibility/opacity
  if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false;
  const rect = el.getBoundingClientRect();
  return rect.width > 0 || rect.height > 0;
}

/** 收集 body + 开放 shadow root 内的全部元素(文档序;跳过 option/optgroup/datalist 子树,iframe 内容不穿透) */
function collectWalkableElements(): Element[] {
  const out: Element[] = [];
  const visit = (root: ParentNode): void => {
    const scope = root === document ? document.body : root;
    if (!scope) return;
    for (const el of scope.querySelectorAll('*')) {
      if (el.closest(SEARCH_SKIP_SUBTREE_SELECTOR)) continue;
      out.push(el);
      if (el.shadowRoot) visit(el.shadowRoot);
      // 同源 iframe 内容(跨源取 contentDocument 会抛,故 try)
      if (el.tagName === 'IFRAME') {
        try {
          const doc = (el as HTMLIFrameElement).contentDocument;
          if (doc?.body) visit(doc.body);
        } catch {
          /* 跨源 frame:不可达,由 collectFrameNotes 报告 */
        }
      }
    }
  };
  visit(document);
  return out;
}

/** 全量交互元素(search 输出与步② locator 解析的单一来源;文档序,序号在 role+name 组内全量计数) */
export interface EnumeratedElement {
  el: Element;
  role: string;
  name: string;
  ordinal: number;
  disabled: boolean;
  visible: boolean;
  /** 文本型 input 的真实 type(password/email/tel/url/日期族等,与 role 冗余时有区分价值) */
  inputType?: string;
  /** 无名元素的定位提示(title/data-testid/aria-keyshortcuts/placeholder,首一个非空) */
  hint?: string;
  /** 链接目标 */
  href?: string;
  /** 当前值(密码字段不回传) */
  value?: string;
  /** 复选框/单选框选中态 */
  checked?: boolean;
}

/**
 * 对输入类元素,展示预览优先用 placeholder/value(大量真实表单只有 placeholder 没有 label)。
 * 密码字段绝不回传 value(placeholder 可作展示名)—— 预览会进确认卡与结果文本。
 */
export function elementActionPreview(el: Element): string {
  if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) {
    const password = el instanceof HTMLInputElement && isPasswordEl(el);
    const hint = password ? el.placeholder : el.placeholder || el.value;
    if (hint) return hint.slice(0, 80);
  }
  return elementPreview(el).slice(0, 80);
}

/** 表单值/aria-valuetext;密码字段**绝不回传值**(只留 password 旗标) */
export function a11yValue(el: Element): string | undefined {
  if (isInputEl(el)) {
    // 密码绝不回传(跨 realm 判定,iframe 内同样生效)
    if (isPasswordEl(el)) return undefined;
    const value = (el as HTMLInputElement).value;
    return value ? clipMarked(value, 60) : undefined;
  }
  if (isTextareaEl(el)) {
    const value = (el as HTMLTextAreaElement).value;
    return value ? clipMarked(value, 60) : undefined;
  }
  if (isSelectEl(el)) {
    const text = (el as HTMLSelectElement).selectedOptions[0]?.textContent
      ?.replace(/\s+/g, ' ')
      .trim();
    return text ? clipMarked(text, 60) : undefined;
  }
  const valueText = el.getAttribute('aria-valuetext');
  return valueText ? clipMarked(valueText, 60) : undefined;
}

/** 状态旗标:只取少量对理解/操作有意义的字段,避免输出膨胀 */
export function a11yStates(el: Element, disabled: boolean): string[] {
  const states: string[] = [];
  if (disabled) states.push('disabled');
  if (isInputEl(el) || isTextareaEl(el)) {
    const field = el as HTMLInputElement | HTMLTextAreaElement;
    if (field.required) states.push('required');
    if (field.readOnly) states.push('readonly');
    if (isPasswordEl(el)) states.push('password');
    const type = inputTypeOf(el);
    if (type === 'checkbox' || type === 'radio') {
      states.push((el as HTMLInputElement).checked ? 'checked' : 'unchecked');
    }
  }
  for (const attr of ['aria-checked', 'aria-expanded', 'aria-selected', 'aria-pressed'] as const) {
    const value = el.getAttribute(attr);
    if (value) states.push(`${attr.replace('aria-', '')}=${value}`);
  }
  const level = el.getAttribute('aria-level') ?? (/^H[1-6]$/.test(el.tagName) ? el.tagName.slice(1) : null);
  if (level) states.push(`level=${level}`);
  return states;
}

/**
 * 图片卡片探测预算:每页最多对这么多个"含 img 的容器"读一次计算样式。
 * 读 cursor 会强制样式解析,不能对全页每个元素做;先用 :has(img) 预筛,再在预算内探测。
 */
const CLICKABLE_PROBE_LIMIT = 300;

/** 纯文字伪按钮:候选/探测双重预算(样式解析昂贵,不做全页无限 getComputedStyle) */
const TEXT_CLICKABLE_CANDIDATE_LIMIT = 800;
const TEXT_CLICKABLE_PROBE_LIMIT = 200;
/** 文字伪按钮的最大文本长度:更长的是容器,不是按钮 */
const TEXT_CLICKABLE_MAX_TEXT = 200;

export function enumerateInteractiveElements(libs: AccessibilityLibs): EnumeratedElement[] {
  const { getRole, computeAccessibleName, isDisabled } = libs;
  const ordinals = new Map<string, number>();
  const out: EnumeratedElement[] = [];
  const walkable = collectWalkableElements();
  for (const el of walkable) {
    if (!isInteractiveCandidate(el, getRole)) continue;
    const role = effectiveRole(el, getRole);
    if (!role) continue;
    let name = '';
    try {
      name = computeAccessibleName(el) ?? '';
    } catch {
      name = '';
    }
    name = name.replace(/\s+/g, ' ').trim();
    // placeholder 兑底名称:真实网站大量字段只有 placeholder 没有 label,无名会导致无法寻址
    if (!name && (isInputEl(el) || isTextareaEl(el))) {
      const placeholder = (el as HTMLInputElement | HTMLTextAreaElement).placeholder;
      if (placeholder) name = placeholder.replace(/\s+/g, ' ').trim();
    }
    // 降噪:非交互 role 且无名且非 DOM 交互标签(tabIndex≥0 带进来的纯容器)对 role+name 寻址无意义
    if (!INTERACTIVE_ROLES.has(role) && !name && !isDomInteractive(el)) continue;
    const key = `${role}\u0000${name}`;
    const ordinal = (ordinals.get(key) ?? 0) + 1;
    ordinals.set(key, ordinal);
    // 文本型 input 的真实 type 提示(密码框直接现形;排除已被 role 表达的类型)
    const genericTypes = [
      'text', 'hidden', 'checkbox', 'radio', 'button', 'submit', 'reset',
      'image', 'file', 'search', 'range', 'number',
    ];
    const inputType =
      isInputEl(el) && !genericTypes.includes(inputTypeOf(el)) ? inputTypeOf(el) : undefined;
    out.push({
      el,
      role,
      name,
      ordinal,
      disabled: isDisabled(el),
      visible: isElementVisible(el),
      inputType,
      href: isAnchorEl(el) ? el.getAttribute('href') ?? undefined : undefined,
      value: a11yValue(el),
      checked:
        inputTypeOf(el) === 'checkbox' || inputTypeOf(el) === 'radio'
          ? (el as HTMLInputElement).checked
          : undefined,
    });
  }
  // ===== 图片卡片兜底:无 ARIA 角色的可点容器 =====
  // 真实网站的主入口常是 <div class="card"><img></div> + cursor:pointer:无 role/name/href/tabindex,
  // 上面所有语义判据都抓不到,但用户要点的就是它(实测:一个角色卡片网格页因此完全无法操作,
  // 模型只能回落到手写 JS)。信号只有 cursor:pointer,代价是样式解析,故预筛 + 预算封顶。
  const listed = new Set(out.map((e) => e.el));
  let probed = 0;
  for (const el of Array.from(document.querySelectorAll(':has(img)'))) {
    if (probed >= CLICKABLE_PROBE_LIMIT) break;
    if (listed.has(el) || el.localName === 'img') continue;
    if (el.closest(SEARCH_SKIP_SUBTREE_SELECTOR)) continue;
    if (!isElementVisible(el)) continue;
    // 嵌套容器(卡片里还套卡片)只取最外层:外层可点时内层不再占一个序号
    let nested = false;
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (listed.has(p)) {
        nested = true;
        break;
      }
    }
    if (nested) continue;
    probed += 1;
    if (getComputedStyle(el).cursor !== 'pointer') continue;
    const img = el.querySelector('img');
    const { name, hint } = clickableCardLabel({
      imgAlt: img?.getAttribute('alt'),
      imgTitle: img?.getAttribute('title'),
      imgSrc: img?.getAttribute('src'),
      text: el.textContent,
    });
    const key = `clickable\u0000${name}`;
    const ordinal = (ordinals.get(key) ?? 0) + 1;
    ordinals.set(key, ordinal);
    listed.add(el);
    out.push({
      el,
      // 合成 role:无 ARIA 角色但会响应点击。动作侧按字符串匹配 role,故 clickable 可寻址
      role: 'clickable',
      name,
      ordinal,
      disabled: isDisabled(el),
      visible: true,
      hint,
    });
  }
  // ===== 纯文字伪按钮兜底:无 ARIA role、无 img,仅 cursor:pointer 的可点文字叶子 =====
  // 真实站点常用 <span>显示原文</span> + cursor:pointer(无 role/href/tabindex):图片卡片兜底
  // (:has(img)) 抓不到它。只取**最小非空文字叶子**(点它会冒泡到父级 handler),排除已有交互
  // 祖先/后代与巨大容器;候选与探测双重预算封顶,不做全页无限 getComputedStyle。
  let textCandidates = 0;
  let textProbed = 0;
  for (const el of walkable) {
    if (textProbed >= TEXT_CLICKABLE_PROBE_LIMIT) break;
    if (listed.has(el) || el.localName === 'img') continue;
    if (el.children.length > 0) continue; // 最小文字目标:叶子
    if (el.closest(SEARCH_SKIP_SUBTREE_SELECTOR)) continue;
    if (
      el.closest(
        'a, button, input, select, textarea, summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"]',
      )
    ) {
      continue; // 已有交互祖先/本身:不是伪按钮
    }
    let nested = false;
    for (let p = el.parentElement; p; p = p.parentElement) {
      if (listed.has(p)) {
        nested = true;
        break;
      }
    }
    if (nested) continue;
    const text = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!text || text.length > TEXT_CLICKABLE_MAX_TEXT) continue; // 空/巨大容器排除
    if (!isElementVisible(el)) continue;
    textCandidates += 1;
    if (textCandidates > TEXT_CLICKABLE_CANDIDATE_LIMIT) break;
    textProbed += 1;
    if (getComputedStyle(el).cursor !== 'pointer') continue;
    const { name, hint } = clickableCardLabel({ text });
    const key = `clickable\u0000${name}`;
    const ordinal = (ordinals.get(key) ?? 0) + 1;
    ordinals.set(key, ordinal);
    listed.add(el);
    out.push({
      el,
      role: 'clickable',
      name,
      ordinal,
      disabled: isDisabled(el),
      visible: true,
      hint,
    });
  }
  return out;
}

export interface FrameInfo {
  src: string;
  label?: string;
  sameOrigin: boolean;
  doc: Document | null;
}

/** iframe 的三态判定(同源可读 / 同源未加载 / 跨源);树与其说明节点共用这一份 */
export function frameInfo(el: Element): FrameInfo {
  const rawSrc = el.getAttribute('src') ?? '';
  // 相对 URL 按**该元素所在文档**的 base 解析(嵌套 frame 与 <base> 才正确)
  const base = el.ownerDocument?.baseURI ?? location.href;
  let src = rawSrc;
  try {
    src = rawSrc ? new URL(rawSrc, base).href : '';
  } catch {
    src = rawSrc;
  }
  let sameOrigin = false;
  try {
    sameOrigin = Boolean(src) && new URL(src, base).origin === location.origin;
  } catch {
    sameOrigin = false;
  }
  let doc: Document | null = null;
  try {
    doc = (el as HTMLIFrameElement).contentDocument;
  } catch {
    doc = null;
  }
  const label = el.getAttribute('title') || undefined;
  return { src, label, sameOrigin, doc };
}

export function frameNote(info: FrameInfo): string {
  const who = `iframe${info.label ? ` ${JSON.stringify(info.label)}` : ''} (${info.src || '(no src)'})`;
  return info.sameOrigin
    ? `same-origin ${who} — not loaded yet, read again after it finishes loading`
    : `cross-origin ${who} — its content is not accessible from this page; open_page that URL to read it.`;
}

/** 不可读 iframe 说明(同源可读的由树/枚举遍历覆盖):让模型知道内容在哪、怎么拿到 */
function collectFrameNotes(): string[] {
  const notes: string[] = [];
  for (const frame of Array.from(document.querySelectorAll('iframe'))) {
    const info = frameInfo(frame);
    if (info.doc?.body) continue;
    notes.push(frameNote(info));
  }
  return notes;
}

/**
 * 交互元素清单(search_element 内容侧计算):全量枚举 → 可见优先预算截断。
 * 序号在全量上计数,输出选集不影响 [N] 与步② locator 解析的一致性。
 */
export async function collectInteractiveElements(
  rawQuery: unknown,
  includeHidden = false,
): Promise<SearchElementsResult | { error: string }> {
  const libs = await loadAccessibilityLibs();
  if (!libs) return { error: 'Failed to load the accessibility analysis library.' };

  const computeStartedAt = performance.now();
  let all = enumerateInteractiveElements(libs);
  // 跨源 iframe:显式报告而不是让调用方困惑于"为什么读不到"
  const frames = collectFrameNotes();
  // query 过滤:单串或多串数组(OR 语义,任一命中即保留),role/可访问名称的大小写不敏感子串匹配,
  // 先于预算截断(目标不在默认清单时的定位出路)
  const terms = (Array.isArray(rawQuery) ? rawQuery : [rawQuery])
    .filter((t): t is string => typeof t === 'string')
    .map((t) => t.trim().toLowerCase())
    .filter(Boolean);
  if (terms.length > 0) {
    all = all.filter((e) => terms.some((t) => e.role.includes(t) || e.name.toLowerCase().includes(t)));
  }
  // hidden 默认排除(隐藏按钮噪音大);includeHidden 时保留并带 [hidden] 旗标
  if (!includeHidden) all = all.filter((e) => e.visible);
  const total = all.length;
  // 预算优先给可见元素(隐藏项多为折叠菜单/重复入口,行动价值低),组内保持文档序
  const visibleFirst = [
    ...all.filter((e) => e.visible),
    ...all.filter((e) => !e.visible),
  ];
  return {
    url: location.href,
    title: document.title,
    total,
    truncated: total > SEARCH_ELEMENT_LIMIT,
    durationMs: Math.round(performance.now() - computeStartedAt),
    elements: visibleFirst.slice(0, SEARCH_ELEMENT_LIMIT).map(({ el: _el, ...info }) => info),
    ...(frames.length > 0 ? { frames } : {}),
  };
}
