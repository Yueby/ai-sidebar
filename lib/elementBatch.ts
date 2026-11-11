/**
 * read_element all:true 批量结果的**唯一**序列化与预算(纯逻辑,node 可测)。
 *
 * 契约:content 侧选择条目与 sidepanel 侧最终渲染必须走同一份 formatter ——
 * 否则两处预算口径不同,会出现"content 认为放得下、工具渲染却超限"的错位。
 *
 * 预算覆盖**最终序列化文本**:逐项边界行 + 正文 + links(label/href)+ 截断/分页提示。
 * 长链接安全裁剪并明确标注;单条放不下就停在该条(nextOffset 指向它),绝不静默丢继续方式。
 */

export const BATCH_TEXT_TOTAL_LIMIT = 14000;
export const BATCH_TEXT_ITEM_LIMIT = 4000;
export const BATCH_LINK_LABEL_LIMIT = 160;
export const BATCH_LINK_HREF_LIMIT = 400;
/** 单项 links 的字符预算(与正文预算相加仍远小于总量) */
export const BATCH_LINKS_ITEM_LIMIT = 3000;
/** 头部 + 分页/截断提示的预留(选择条目时先扣掉,保证最终串不越界) */
export const BATCH_OVERHEAD_RESERVE = 800;
/** 头部里 selector 的展示上限(超长 selector 不挤占正文预算) */
const BATCH_HEADER_SELECTOR_LIMIT = 200;

export interface BatchLink {
  text: string;
  href: string;
}

export interface BatchItem {
  index: number;
  tagName: string;
  text: string;
  truncated: boolean;
  links: BatchLink[];
  /** 因 links 预算被省略的链接数 */
  omittedLinks?: number;
}

function clampText(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, Math.max(0, max - 1))}…` : value;
}

/** 逐项裁剪 links:label/href 超长留痕;单项 link 预算耗尽则记录省略数 */
export function clampBatchLinks(links: readonly BatchLink[]): { links: BatchLink[]; omitted: number } {
  const out: BatchLink[] = [];
  let used = 0;
  for (const link of links) {
    const text = clampText(link.text, BATCH_LINK_LABEL_LIMIT);
    const href = clampText(link.href, BATCH_LINK_HREF_LIMIT);
    const cost = text.length + href.length + 6;
    if (out.length > 0 && used + cost > BATCH_LINKS_ITEM_LIMIT) {
      return { links: out, omitted: links.length - out.length };
    }
    out.push({ text, href });
    used += cost;
    if (out.length >= 20) return { links: out, omitted: links.length - out.length };
  }
  return { links: out, omitted: 0 };
}

/** 单项最终序列化块(边界行 + 正文 + links);content 与工具共用同一串 */
export function formatBatchItem(item: BatchItem): string {
  const parts = [
    `--- [${item.index}] <${item.tagName}> ---`,
    item.text + (item.truncated ? '\n(item truncated due to length)' : ''),
  ];
  if (item.links.length > 0) {
    parts.push('Links:', ...item.links.map((l) => `- ${JSON.stringify(l.text)} → ${l.href}`));
  }
  if (item.omittedLinks && item.omittedLinks > 0) {
    parts.push(`(${item.omittedLinks} more link(s) omitted for size)`);
  }
  return parts.join('\n');
}

/** 逐项累计预算,选出最终会返回的条目;nextOffset 指向第一条未返回的项 */
export function selectBatchItems(
  slice: readonly BatchItem[],
  total: number,
  start: number,
): { items: BatchItem[]; nextOffset: number | null; budgetTruncated: boolean } {
  const budget = BATCH_TEXT_TOTAL_LIMIT - BATCH_OVERHEAD_RESERVE;
  const kept: BatchItem[] = [];
  let used = 0;
  for (const item of slice) {
    const cost = formatBatchItem(item).length + 2; // +2 = 条目间空行
    if (used + cost > budget) break;
    kept.push(item);
    used += cost;
  }
  const consumed = start + kept.length;
  return {
    items: kept,
    nextOffset: consumed < total ? consumed : null,
    budgetTruncated: kept.length < slice.length,
  };
}

/** 最终模型可见文本(header + 逐项 + 分页/截断提示);带硬预算兜底 */
export function formatBatchOutput(params: {
  tabId: number;
  selector: string;
  mode: 'html' | 'text';
  items: readonly BatchItem[];
  total: number;
  itemOffset: number;
  nextOffset: number | null;
  budgetTruncated: boolean;
}): string {
  const selector = clampText(params.selector, BATCH_HEADER_SELECTOR_LIMIT);
  const lastIndex = params.itemOffset + params.items.length - 1;
  const header = `Elements matching ${JSON.stringify(selector)} in tab #${params.tabId} (mode ${params.mode}), items ${params.itemOffset}-${lastIndex} of ${params.total}:`;
  const tail: string[] = [];
  if (params.nextOffset !== null) {
    tail.push(
      `(More items available: call read_element again with the same selector and itemOffset=${params.nextOffset}.)`,
    );
  }
  if (params.budgetTruncated) {
    tail.push('(Size budget reached; fewer items than requested were returned — continue with itemOffset.)');
  }
  const headText = `${header}\n\n`;
  const tailText = tail.length > 0 ? `\n\n${tail.join('\n\n')}` : '';
  const body = params.items.map(formatBatchItem).join('\n\n');
  const full = `${headText}${body}${tailText}`;
  if (full.length <= BATCH_TEXT_TOTAL_LIMIT) return full;
  // 硬预算兜底:只截断正文段,分页/截断提示(继续方式)必须保留
  const marker = '\n\n(Output truncated at the size budget; continue with itemOffset.)';
  const bodyBudget = Math.max(0, BATCH_TEXT_TOTAL_LIMIT - headText.length - tailText.length - marker.length);
  return `${headText}${body.slice(0, bodyBudget)}${marker}${tailText}`;
}
