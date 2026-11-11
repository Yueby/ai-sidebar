/**
 * 富文本字段的逻辑文本(DOM 结构层,无布局依赖)。
 *
 * 为什么不用 innerText:Chrome 对 contenteditable 的 innerText 会把一个空块
 * (`<div><br></div>`)渲染成两个换行,把 `<p><br></p>` 渲染成更多换行 ——
 * 按文本输入的值 "a\n\nb" 会读回 "a\n\n\nb",严格比较必然误报 mismatch。
 * 本模块按编辑语义还原**逻辑行**:块级元素各占一行、`<br>` 换行、空块(仅含 `<br>`)
 * 是一行空行;这样 "写入值 ↔ 读回值" 才是同一个契约,且填充校验与 read_element
 * 文本读取共用同一契约(见 fill_element 的 after 注记)。
 *
 * 边界:这是 DOM 结构文本,不是渲染文本。CSS 造成的视觉换行(如 white-space 或
 * 宽度折行)不反映在这里;行内连续空格原样保留(不折叠,避免把真实差异判成匹配)。
 */

/** 块级标签(语义标签集合,不含站点类名):用于判定逻辑行边界 */
const BLOCK_TAGS = new Set([
  'ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'DD', 'DIV', 'DL', 'DT', 'FIELDSET',
  'FIGCAPTION', 'FIGURE', 'FOOTER', 'FORM', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE',
  'TBODY', 'TD', 'TFOOT', 'TH', 'THEAD', 'TR', 'UL',
]);

/** 不参与文本的标签 */
const SKIP_TAGS = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE']);

function getStyle(el: Element): CSSStyleDeclaration | null {
  try {
    return getComputedStyle(el);
  } catch {
    return null;
  }
}

/** 跨 shadow 边界取父元素(shadow root 的直接子节点 parentElement 为 null) */
function parentAcrossShadow(node: Element): Element | null {
  if (node.parentElement) return node.parentElement;
  const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
  const host = root && (root as ShadowRoot).host;
  return host ?? null;
}

/**
 * 该节点是否被结构/样式隐藏。与 content.ts 的 isHidden 同口径:
 * 结构隐藏/display:none/opacity:0 沿祖先链(含 shadow host)判定;
 * visibility 可被子级覆盖,只在目标自身判定。
 */
function hiddenForText(el: Element): boolean {
  let node: Element | null = el;
  let depth = 0;
  while (node && depth++ < 1000) {
    if (node.matches('script, style, template, noscript, [hidden], [aria-hidden="true"]')) return true;
    const style = getStyle(node);
    if (style?.display === 'none' || style?.opacity === '0') return true;
    if (node === el && style?.visibility === 'hidden') return true;
    node = parentAcrossShadow(node);
  }
  return false;
}

/** 元素自身是否是可编辑宿主(contenteditable=false 是显式边界,不继承上层) */
function editableElement(el: Element): boolean {
  const attr = el.getAttribute('contenteditable');
  if (attr !== null) return attr.trim().toLowerCase() !== 'false';
  return (el as HTMLElement).isContentEditable === true;
}

/**
 * 目标所属的**顶层** editing host(最外层可编辑祖先)。
 * 目标可能只是编辑器里的一个段落:替换必须作用于整个宿主,不能只改点到的那个节点。
 * contenteditable=false 是显式边界:它内部的目标不属于上层编辑器。
 */
export function editingHostOf(el: Element): Element | null {
  let node: Element | null = el;
  let host: Element | null = null;
  while (node) {
    if (node.getAttribute('contenteditable')?.trim().toLowerCase() === 'false') return host;
    if (editableElement(node)) host = node;
    else if (host) break;
    node = node.parentElement;
  }
  return host;
}

/**
 * 行内文本窄归一:NBSP → 普通空格、源码换行/制表 → 空格。
 * **不 trim 行首行尾普通空格**:那是实际字符,trim 会把 "  x" 与 "x" 判成相同;
 * 零宽字符只在“整行仅由零宽占位组成”时消解,正文中的零宽字符原样保留。
 */
function normalizeLine(raw: string): string {
  const collapsed = raw.replace(/\u00a0/g, ' ').replace(/[\t\f\v\r\n]+/g, ' ');
  return /^[\u200b\u200c\u200d\ufeff]*$/.test(collapsed) ? '' : collapsed;
}

interface LineAccumulator {
  lines: string[];
  current: string;
}

function flushLine(acc: LineAccumulator): void {
  const line = normalizeLine(acc.current);
  acc.current = '';
  if (line !== '') acc.lines.push(line);
}

/** PRE 的可见原始文本:逐后代过滤隐藏/SKIP 子树,保留换行与缩进 */
function visiblePreText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const el = node as Element;
  if (SKIP_TAGS.has(el.tagName) || hiddenForText(el)) return '';
  if (el.tagName === 'BR') return '\n';
  return Array.from(el.childNodes).map(visiblePreText).join('');
}

/** PRE 内容按原始行推入(不做行内空白归一,保留缩进) */
function appendPre(el: Element, acc: LineAccumulator): void {
  if (acc.current !== '') flushLine(acc);
  const lines = visiblePreText(el).replace(/\r\n?/g, '\n').split('\n');
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  for (const line of lines) acc.lines.push(line);
}

/**
 * 递归收集逻辑行。
 * - BR:结束当前行(空行保留);
 * - 块级元素:内容自成行段;仅含 BR 的空块产生一行空行,完全空的块不额外产生行;
 * - 其它元素透明(行内),IMG 用 alt 保留 emoji 等替代文本。
 */
function walkFieldText(node: Node, acc: LineAccumulator): void {
  if (node.nodeType === Node.TEXT_NODE) {
    acc.current += node.textContent ?? '';
    return;
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return;
  const el = node as Element;
  if (SKIP_TAGS.has(el.tagName) || hiddenForText(el)) return;
  if (el.tagName === 'BR') {
    acc.lines.push(normalizeLine(acc.current));
    acc.current = '';
    return;
  }
  if (el.tagName === 'IMG') {
    acc.current += (el as HTMLImageElement).alt || '';
    return;
  }
  if (el.tagName === 'PRE') {
    // 代码块:保留原始换行与缩进(逐后代过滤隐藏内容,不直接读 textContent)
    appendPre(el, acc);
    return;
  }
  if (BLOCK_TAGS.has(el.tagName)) {
    if (acc.current !== '') flushLine(acc);
    const before = acc.lines.length;
    for (const child of Array.from(el.childNodes)) walkFieldText(child, acc);
    if (acc.current !== '') flushLine(acc);
    // 空块不产生行;只有 BR 已经把空行压入(lines 增加)
    if (acc.lines.length === before && el.querySelector('br')) acc.lines.push('');
    return;
  }
  for (const child of Array.from(el.childNodes)) walkFieldText(child, acc);
}

/**
 * contenteditable(或编辑器子节点)的字段逻辑文本。
 * 末尾空行剔除(编辑器常在末尾补一个空块,不是用户内容)。
 */
export function renderFieldText(root: Element): string {
  if (hiddenForText(root)) return '';
  const acc: LineAccumulator = { lines: [], current: '' };
  // 根本身可能就是 PRE(整个字段是代码块):与子 PRE 走同一原始行语义
  if (root.tagName === 'PRE') appendPre(root, acc);
  else for (const child of Array.from(root.childNodes)) walkFieldText(child, acc);
  if (acc.current !== '') flushLine(acc);
  while (acc.lines.length > 0 && acc.lines[acc.lines.length - 1] === '') acc.lines.pop();
  return acc.lines.join('\n');
}

/** 字段结构检查结果:只描述残留事实,不宣称文本/格式都已验证 */
export interface FieldStructure {
  status: 'clean' | 'residual' | 'unverified';
  /** 残留/无法检查的事实描述(只有标签与属性类型,不含站点类名与正文) */
  detail?: string;
}

/**
 * 检查新文本是否仍被旧引用/缩进包裹(通用规则,不硬编码站点类名):
 * 对每个非空文本节点或参与字段文本的图片 alt 向上走到 host,遇到 blockquote,或左右 padding/margin > 0 的块级包裹,
 * 记为 residual。host 自身的 padding 是字段外框,不算残留。
 * 只读判定:不做任何 DOM 删除 —— 结构残留必须如实报告,不能强删框架节点。
 */
export function fieldStructureOf(host: Element): FieldStructure {
  const residual = new Set<string>();
  let stylesReadable = true;

  const inspectAncestors = (start: Element | null): void => {
    let node = start;
    while (node && node !== host) {
      if (node.tagName === 'BLOCKQUOTE') residual.add('blockquote wrapper');
      const style = getStyle(node);
      if (!style) stylesReadable = false;
      else {
        const indented =
          Number.parseFloat(style.paddingLeft || '0') > 0 ||
          Number.parseFloat(style.paddingRight || '0') > 0 ||
          Number.parseFloat(style.marginLeft || '0') > 0 ||
          Number.parseFloat(style.marginRight || '0') > 0;
        if (indented) residual.add(`indented <${node.localName}>`);
      }
      node = parentAcrossShadow(node);
    }
  };

  const scan = (node: Node): void => {
    if (node.nodeType === Node.TEXT_NODE) {
      if ((node.textContent ?? '').trim() !== '') inspectAncestors(node.parentElement);
      return;
    }
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    const el = node as Element;
    if (SKIP_TAGS.has(el.tagName) || hiddenForText(el)) return;
    if (el.tagName === 'IMG') {
      if (((el as HTMLImageElement).alt || '').length > 0) inspectAncestors(el.parentElement);
      return;
    }
    for (const child of Array.from(el.childNodes)) scan(child);
  };
  scan(host);

  if (residual.size > 0) {
    return { status: 'residual', detail: [...residual].slice(0, 3).join(', ') };
  }
  return stylesReadable
    ? { status: 'clean' }
    : { status: 'unverified', detail: 'computed styles unavailable' };
}
