/**
 * 长文续读的纯逻辑(可单测):窗口切分 + 续读提示文案。
 *
 * content 侧把正文按块边界截到 12000 字符;本模块给出 offset 窗口的唯一算法与模型可见的
 * 续读指引(模型可见文本一律英文),使长文能跨多次调用读完。
 */

export interface TextWindow {
  /** 窗口内文本(源偏移连续,不按换行对齐 —— 对齐会在窗口间留下未返回的字符) */
  text: string;
  /** 本窗口在全文中的真实起始位置 */
  start: number;
  /** 是否还有未返回的内容(offset 之前或窗口之后) */
  truncated: boolean;
  /** 该页全文长度,供上层计算下一次 offset(远超 12000 时不要指望一次读完) */
  totalLength: number;
  /** 下一次续读的 offset;无剩余时为 null */
  nextOffset: number | null;
  /** 本段之前还有内容被省略(尾窗/中段阅读时成立):应提示如何往回读 */
  omittedBefore?: boolean;
}

/**
 * 按 offset 取窗口。
 *
 * 契约:**源窗口连续无缝** —— window 覆盖 `[offset, offset+limit)`,nextOffset 恰为该窗口的
 * 源结束位置。旧的“对齐到下一行”会在 offset 落在行中时跳过 `raw.slice(0, nl+1)` 的字符,
 * 多次续读静默丢正文(且 nextOffset 越过这些字符)。需要连续读全文时,这是不可协商的不变量。
 * 展示层的“内容过长已截断”标记由调用方另行附加,**不计入源 offset**。
 */
export function textWindow(full: string, offset: number, limit: number): TextWindow {
  const total = full.length;
  const requested = Math.max(0, Math.min(Math.round(offset) || 0, total));
  const text = full.slice(requested, requested + limit);
  const start = requested;
  const consumed = requested + text.length;
  const hasMore = consumed < total;
  return {
    text,
    start,
    truncated: requested > 0 || hasMore,
    totalLength: total,
    nextOffset: hasMore ? consumed : null,
  };
}

/**
 * 续读指引的输入:源窗口 + 全文长度。
 * `end` 缺省按 `start + text.length` 推算;调用方在展示层附加了截断标记时**必须**显式传
 * `end`(源结束位置),否则标记字符会被算进源 offset,续读从错误位置开始。
 */
export interface ContinuationWindow {
  /** 源窗口起点 */
  start: number;
  /** 源窗口结束位置(不含展示用截断标记);缺省按 text.length 推算 */
  end?: number;
  /** 窗口内文本(仅在未提供 end 时用于推算结束位置) */
  text?: string;
  totalLength: number;
  omittedBefore?: boolean;
  /** 兼容旧调用:窗口是否被截断(本函数不读它,截断与否由 totalLength 决定) */
  truncated?: boolean;
}

/**
 * 模型可见的续读指引(英文)。
 * 只在确实被截断时给出,并带上可直接照用的一次调用,避免模型自己摸索
 * "再读一次能不能拿到后半段"。`root` 限定时续读作用域必须一并携带 —— 否则区域 offset 会被
 * 当成整页 offset,混入区域外内容。
 */
export function continuationHint(tabId: number, window: ContinuationWindow, root?: string): string {
  // 续读 offset 只在这里算一次(与 textWindow 同一规则):调用方无需自己推,避免两份实现漂移
  const start = window.start;
  const end = window.end ?? start + (window.text?.length ?? 0);
  const nextOffset = end < window.totalLength ? end : null;
  const head =
    `(Note: the page content above is truncated — showing characters ` +
    `${start}-${end} of ${window.totalLength}.)`;
  const earlier =
    window.omittedBefore || start > 0
      ? ` Characters before ${start} were omitted; pass a smaller offset (e.g. 0) to read them.`
      : '';
  if (nextOffset === null) return head + earlier;
  const scoped = root ? { tabId, offset: nextOffset, root } : { tabId, offset: nextOffset };
  const scopeNote = root
    ? ` Keep the same root ${JSON.stringify(root)} — the offset is relative to that subtree.`
    : '';
  return (
    `${head}${earlier}\n` +
    `To read the rest, call read_page with the same tabId and offset: ` +
    `${JSON.stringify(scoped)} ` +
    `(offset reads forward from that character position; section is ignored when offset is set).${scopeNote}`
  );
}

/** 抽取"过薄"的阈值(空壳页/骨架屏/加载中文案):低于它一律视为尚未渲染完 */
export const THIN_TEXT_CHARS = 200;

/** 正文是否过薄(纯判定) */
export function isThinText(text: string, threshold = THIN_TEXT_CHARS): boolean {
  return text.trim().length < threshold;
}

/**
 * 过薄结果的模型可见提示(英文)。
 * 过薄结果(典型是前端渲染页的"加载中"空壳)必须显式告知模型这不是正文,
 * 并给出两个可用的旋钮,否则模型只能自己猜或误以为页面就这么点内容。
 */
export function thinResultNote(charCount: number): string {
  return (
    `(Note: only ${charCount} characters were extracted. This page may be client-rendered and not ` +
    `finished yet, or it may genuinely be this short — do not assume the text above is incomplete. ` +
    `If you expected more content, call read_page again with waitStableMs (up to 15000) or waitText; ` +
    `waiting is skipped early while the page still looks empty, so a longer wait is meaningful.)`
  );
}
