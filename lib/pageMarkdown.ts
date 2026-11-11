/**
 * 手写 DOM → 轻量 Markdown 渲染与块边界截断(content script 的兜底提取路径与 read_element 共用)。
 *
 * 从 entrypoints/content.ts 的 main() 闭包抽出,无闭包状态:可见性判定来自 pageVisibility
 * (其缓存按采样重置),其余全部是纯函数。
 */
import { renderInlineAnchor, renderInlineImage } from './inlineMarkdown';
import { isHidden } from './pageVisibility';

/** 结构性噪音容器(可见性过滤之外,按标签直接剔除) */
const SKIP_TAGS = new Set([
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'TEMPLATE',
  'NAV',
  'FOOTER',
  'HEADER',
  'ASIDE',
  'FORM',
  'IFRAME',
]);
const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);

/** 行内级根标签:渲染其行内 Markdown(A/IMG/强调/内联容器),而不是当容器丢掉根本身 */
const INLINE_ROOT_TAGS = new Set([
  'A', 'IMG', 'BR', 'STRONG', 'EM', 'B', 'I', 'SPAN', 'CODE', 'TIME', 'LABEL', 'SMALL', 'MARK', 'CITE', 'ABBR',
]);

/** 行内空白坍缩:连续空格/Tab 坍缩为一个空格,保留换行(不跨行坍缩) */
export function collapseInline(text: string): string {
  return text
    .replace(/[ \t\f\v\r]+/g, ' ')
    .replace(/ ?\n ?/g, '\n')
    .trim();
}

/** 行内内容转 Markdown:strong/em → 强调,br → 换行,img → 图片, a → 链接,跳过隐藏/噪音元素 */
function inlineText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const el = node as Element;
  if (isHidden(el) || SKIP_TAGS.has(el.tagName)) return '';
  if (el.tagName === 'BR') return '\n'; // pre 内的 <br> 仍是换行(空白语义不因过滤而丢)
  if (el.tagName === 'IMG') {
    const img = el as HTMLImageElement;
    return renderInlineImage({
      alt: img.alt,
      title: el.getAttribute('title'),
      src: img.currentSrc || el.getAttribute('src'),
    });
  }
  const inner = inlineOf(el);
  if (el.tagName === 'A') return renderInlineAnchor(el.getAttribute('href'), inner);
  if (el.tagName === 'STRONG' || el.tagName === 'B') {
    const text = inner.trim();
    return text ? `**${text}**` : inner;
  }
  if (el.tagName === 'EM' || el.tagName === 'I') {
    const text = inner.trim();
    return text ? `*${text}*` : inner;
  }
  return inner;
}

/** 元素的全部行内内容 */
export function inlineOf(el: Element): string {
  return Array.from(el.childNodes)
    .map(inlineText)
    .join('');
}

/**
 * pre 内的可见原始文本:**不坍缩空白**(代码/缩进必须原样),但隐藏与 SKIP_TAGS 子树
 * 一律跳过 —— 旧的 `pre.textContent` 会把 `[hidden]`/display:none 里的内容一起读出来,
 * 后代过滤在专用渲染路径上被绕过了。
 */
function visiblePreText(node: Node): string {
  if (node.nodeType === Node.TEXT_NODE) return node.textContent ?? '';
  if (node.nodeType !== Node.ELEMENT_NODE) return '';
  const el = node as Element;
  if (isHidden(el) || SKIP_TAGS.has(el.tagName)) return '';
  if (el.tagName === 'BR') return '\n'; // pre 内的 <br> 仍是换行(空白语义不因过滤而丢)
  return Array.from(el.childNodes).map(visiblePreText).join('');
}

/** pre → 围栏代码块,保留内部换行与缩进(不坍缩) */
function renderPre(pre: Element): string {
  const code = visiblePreText(pre).replace(/\n+$/, '');
  if (!code.trim()) return '';
  const lang = pre.querySelector('code')?.className.match(/language-([\w#+.-]+)/)?.[1] ?? '';
  // 代码里出现连续反引号时加长围栏,避免提前闭合
  const fence = '`'.repeat(Math.max(3, (code.match(/`{3,}/)?.[0].length ?? 0) + 1));
  return `${fence}${lang}\n${code}\n${fence}`;
}

/** ul/ol → Markdown 列表(嵌套列表缩进两格) */
function renderList(list: Element, indent: string): string {
  const ordered = list.tagName === 'OL';
  const lines: string[] = [];
  let index = 1;
  for (const li of Array.from(list.children)) {
    if (li.tagName !== 'LI' || isHidden(li)) continue;
    const nestedLists = Array.from(li.children).filter(
      (c) => c.tagName === 'UL' || c.tagName === 'OL',
    );
    let inline = '';
    li.childNodes.forEach((node) => {
      if (node.nodeType === Node.ELEMENT_NODE) {
        const tag = (node as Element).tagName;
        if (tag === 'UL' || tag === 'OL') return;
      }
      inline += inlineText(node);
    });
    const text = collapseInline(inline);
    if (text) lines.push(`${indent}${ordered ? `${index}. ` : '- '}${text}`);
    for (const nested of nestedLists) {
      lines.push(renderList(nested, `${indent}  `));
    }
    index += 1;
  }
  return lines.filter(Boolean).join('\n');
}

/** table → 管道表格(首行视为表头) */
function renderTable(table: Element): string {
  const rows = Array.from(table.querySelectorAll('tr')).filter(
    (tr) => tr.closest('table') === table && !isHidden(tr),
  );
  const data = rows
    .map((tr) =>
      Array.from((tr as HTMLTableRowElement).cells).map((cell) =>
        // cell 自身先过滤:inlineOf 只看后代,隐藏单元格(isHidden 含祖先链)会整格漏出
        isHidden(cell) ? '' : collapseInline(inlineOf(cell)),
      ),
    )
    .filter((cells) => cells.some((c) => c.length > 0));
  if (data.length === 0) return '';
  const width = Math.max(...data.map((row) => row.length));
  const renderRow = (cells: string[]) => {
    const padded = [...cells];
    while (padded.length < width) padded.push('');
    return `| ${padded.join(' | ')} |`;
  };
  const header = data[0];
  if (!header) return '';
  const body = data.slice(1);
  return [
    renderRow(header),
    `| ${Array.from({ length: width }, () => '---').join(' | ')} |`,
    ...body.map(renderRow),
  ].join('\n');
}

/**
 * 递归渲染容器子节点为块列表(含容器内的散落文本)。
 * 行内级子节点(IMG/A/BR/强调/内联容器)必须走 inlineText 并与相邻文本合并成一个块 ——
 * 否则 renderBlock 逐个处理会让 IMG 变空、A 丢掉 href(DIV 直接嵌套 emoji/链接时)。
 */
function renderChildren(el: Element): string[] {
  const blocks: string[] = [];
  let inline = '';
  const flushInline = (): void => {
    const text = collapseInline(inline);
    if (text) blocks.push(text);
    inline = '';
  };
  el.childNodes.forEach((node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      inline += node.textContent ?? '';
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      const child = node as Element;
      if (INLINE_ROOT_TAGS.has(child.tagName)) {
        inline += inlineText(child);
      } else {
        flushInline();
        const block = renderBlock(child);
        if (block) blocks.push(block);
      }
    }
  });
  flushInline();
  return blocks;
}

/** 块级元素 → Markdown 块;未知容器标签递归其子节点 */
function renderBlock(el: Element): string {
  if (isHidden(el) || SKIP_TAGS.has(el.tagName)) return '';
  const tag = el.tagName;
  if (HEADING_TAGS.has(tag)) {
    const text = collapseInline(inlineOf(el));
    return text ? `${'#'.repeat(Number(tag[1]))} ${text}` : '';
  }
  switch (tag) {
    case 'P':
      return collapseInline(inlineOf(el));
    case 'PRE':
      return renderPre(el);
    case 'UL':
    case 'OL':
      return renderList(el, '');
    case 'TABLE':
      return renderTable(el);
    case 'HR':
      return '---';
    case 'BLOCKQUOTE': {
      const inner = renderChildren(el);
      return inner
        .map((block) =>
          block
            .split('\n')
            .map((line) => `> ${line}`)
            .join('\n'),
        )
        .join('\n>\n');
    }
    default:
      return renderChildren(el).join('\n\n');
  }
}

/**
 * 根渲染:容器走 renderChildren;叶子/行内根(P/A/IMG/标题/列表/表格)必须含**根本身**,
 * 否则 read_page root=<p|a|img> 会拿到空文本(renderChildren 只看子节点)。
 */
export function renderRootBlocks(root: Element): string[] {
  // 根级过滤必须最先做:被拒绝的根绝不能走 inlineOf fallback(否则隐藏裸文本泄漏)
  if (isHidden(root) || SKIP_TAGS.has(root.tagName)) return [];
  if (INLINE_ROOT_TAGS.has(root.tagName)) {
    const inline = collapseInline(inlineText(root));
    return inline ? [inline] : [];
  }
  if (root.tagName === 'UL' || root.tagName === 'OL' || root.tagName === 'TABLE' || root.tagName === 'PRE') {
    const own = renderBlock(root);
    return own ? [own] : [];
  }
  const hasBlockChild = Array.from(root.children).some((c) => !INLINE_ROOT_TAGS.has(c.tagName));
  if (hasBlockChild) return renderChildren(root);
  const own = renderBlock(root);
  if (own) return [own];
  const inline = collapseInline(inlineOf(root));
  return inline ? [inline] : [];
}

/** 不让截断把代理对(emoji 等)从中间切开:结束位置落在高位代理后时多取一个码元 */
export function sliceWithoutSplit(text: string, end: number): string {
  if (end <= 0) return '';
  if (end >= text.length) return text;
  const next = text.charCodeAt(end);
  const prev = text.charCodeAt(end - 1);
  const splitPair =
    prev >= 0xd800 && prev <= 0xdbff && next >= 0xdc00 && next <= 0xdfff;
  return text.slice(0, splitPair ? end + 1 : end);
}

/**
 * 块内前缀:预算放不下整块时,尽量在**行边界**截断(保留完整行),
 * 单行本身超大(表格单元格/无换行长文)时硬切以保证首读有进展。
 * 行边界若退让超过一半预算(行太长),也退回硬切 —— 预算利用率优先于行完整性。
 */
function blockPrefix(block: string, budget: number): string {
  if (budget >= block.length) return block;
  if (budget <= 0) return '';
  const window = block.slice(0, budget);
  const newline = window.lastIndexOf('\n');
  if (newline >= Math.floor(budget * 0.5)) return block.slice(0, newline + 1);
  return sliceWithoutSplit(block, budget);
}

/** 块边界截断:达到上限时停在块尾,不切句子中段。`sourceLength` = 展示文本对应的**源字符**长度(不含展示用截断标记) */
export function truncateBlocks(
  blocks: string[],
  limit: number,
  anchor: 'head' | 'tail' = 'head',
): { text: string; truncated: boolean; sourceLength: number } {
  if (anchor === 'tail') {
    // 聊天页/长对话页:最新内容在尾部,反向保留尾部窗口
    let total = 0;
    const kept: string[] = [];
    for (let i = blocks.length - 1; i >= 0; i--) {
      const block = blocks[i]!;
      const cost = block.length + (kept.length > 0 ? 2 : 0);
      if (total + cost > limit) break;
      kept.unshift(block);
      total += cost;
    }
    if (kept.length === 0) {
      const last = blocks[blocks.length - 1] ?? '';
      const tail = last.slice(Math.max(0, last.length - limit));
      return {
        text: `…(前段内容已截断)\n\n${tail}`,
        truncated: true,
        sourceLength: tail.length,
      };
    }
    const body = kept.join('\n\n');
    return { text: `…(前段内容已截断)\n\n${body}`, truncated: true, sourceLength: body.length };
  }
  let size = 0;
  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    if (block === undefined) break;
    const separator = i > 0 ? 2 : 0;
    const budget = limit - size - separator;
    if (budget <= 0) {
      // 预算刚好被前面的块用尽
      const head = blocks.slice(0, i).join('\n\n');
      return { text: `${head}\n\n…(内容过长已截断)`, truncated: true, sourceLength: head.length };
    }
    if (block.length > budget) {
      // 首块即超限/后续块放不下:把该块的前缀也返回,而不是整块推到续读 offset,
      // 否则“短前缀 + 巨大表格”的首读只剩前缀,预算几乎全部浪费。
      const head =
        (i > 0 ? `${blocks.slice(0, i).join('\n\n')}\n\n` : '') + blockPrefix(block, budget);
      return { text: `${head}\n\n…(内容过长已截断)`, truncated: true, sourceLength: head.length };
    }
    size += separator + block.length;
  }
  const text = blocks.join('\n\n');
  return { text, truncated: false, sourceLength: text.length };
}
