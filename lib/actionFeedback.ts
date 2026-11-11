/**
 * 动作后反馈(纯逻辑,node 可测):After 注记 + fill 值回读。
 *
 * 背景:旧实现对 click/fill 都只比较目标预览的前 80 字符,并把"预览相同"当成
 * "element state unchanged" —— 点击打开同页面板(URL 不变)、fill 改动的正是被
 * placeholder 遮住的 value 时,都会谎报未变,诱导模型重试(重复点击/重复提交)。
 *
 * 契约:
 * ① click:只陈述目标自身当前预览这一事实,不宣称页面未变或任务完成;
 * ② fill:回读 input/textarea 的 value,以及 contenteditable 的**逻辑字段文本**
 *    (content 侧按 DOM 结构渲染,见 lib/fieldText.ts —— 不使用 innerText 的块+BR 重复换行),
 *    报告 match/mismatch/unverified;预览仅作展示,回读结论绝不回传值本身;
 * ③ mismatch 只给长度/换行数/首个差异下标,不给正文(避免把用户内容写进日志);
 * ④ 验证只认**重解析后的连接元素**:页面重渲染替换掉的游离节点不作数(unverified)。
 */

/** 动作前后对比用的元素快照(content 侧 elementSummary 的同形子集) */
export interface ElementSnapshot {
  tagName: string;
  preview: string;
}

export type FillVerification = 'match' | 'mismatch' | 'unverified';

/**
 * fill 回读的元素最小形状(duck-typed:content 侧传真实 DOM,测试传普通对象)。
 * 只用 localName 判定类型 —— 与 content 侧一致,避免跨 realm(iframe)的 instanceof 漏判。
 */
export interface FieldLike {
  localName: string;
  /** 元素是否仍连接在文档上(重渲染替换掉的游离节点不可信) */
  isConnected?: boolean;
  value?: unknown;
  isContentEditable?: boolean;
  /** contenteditable 的逻辑字段文本(块=行、BR=换行;content 侧由 renderFieldText 提供) */
  text?: string;
}

/** mismatch 诊断:只含形状信息,不含正文 */
export interface FillDiagnostics {
  requestedLength: number;
  actualLength: number;
  requestedNewlines: number;
  actualNewlines: number;
  /** 首个不同字符的 0 基下标(一方是另一方前缀时为较短长度) */
  firstDiff: number;
}

/** 回读结论 + 可选的 mismatch 诊断与结构检查 */
export interface FillCheck {
  verdict: FillVerification;
  diagnostics?: FillDiagnostics;
  /** contenteditable 专用:文本之外的结构检查(残留引用/缩进包裹) */
  structure?: FillStructure;
}

/** 结构检查事实(与文本 match 分开陈述,不把文本匹配当成格式已解决) */
export interface FillStructure {
  status: 'clean' | 'residual' | 'unverified';
  detail?: string;
}

/**
 * 值归一:CRLF/CR → LF、NBSP → 普通空格、去掉末尾换行。
 * 浏览器/富文本编辑器常在 contenteditable 末尾补空块,这不算用户可见的差异;
 * 中间换行必须保留(不折叠空白,否则多行/空行输入会被误判为匹配)。
 */
export function normalizeFieldValue(value: string): string {
  return value
    .replace(/\r\n?/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/\n+$/, '');
}

/** 读取字段当前值;非 input/textarea/contenteditable 返回 null(不可核对) */
export function readFieldValue(el: FieldLike): string | null {
  if (el.localName === 'input' || el.localName === 'textarea') {
    return typeof el.value === 'string' ? el.value : null;
  }
  if (el.isContentEditable) return typeof el.text === 'string' ? el.text : null;
  return null;
}

/** 首个差异下标(纯诊断,不携带正文) */
function firstDiffIndex(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  for (let i = 0; i < limit; i++) {
    if (a[i] !== b[i]) return i;
  }
  return limit;
}

function countNewlines(value: string): number {
  let count = 0;
  for (const ch of value) if (ch === '\n') count++;
  return count;
}

function diagnosticsOf(requested: string, actual: string): FillDiagnostics {
  return {
    requestedLength: requested.length,
    actualLength: actual.length,
    requestedNewlines: countNewlines(requested),
    actualNewlines: countNewlines(actual),
    firstDiff: firstDiffIndex(requested, actual),
  };
}

/**
 * fill 值回读结论。submitted = 本次 fill 带 submit:'enter':
 * Enter 提交后页面常清空输入框,空值属于"已被提交消费",不算 mismatch。
 */
export function checkFillValue(
  el: FieldLike,
  expected: string,
  opts: { submitted?: boolean } = {},
): FillCheck {
  if (el.isConnected === false) return { verdict: 'unverified' };
  const current = readFieldValue(el);
  if (current === null) return { verdict: 'unverified' };
  const requested = normalizeFieldValue(expected);
  const actual = normalizeFieldValue(current);
  if (actual === requested) return { verdict: 'match' };
  if (opts.submitted && actual.trim() === '') return { verdict: 'unverified' };
  return { verdict: 'mismatch', diagnostics: diagnosticsOf(requested, actual) };
}

/** 兼容旧调用:只要结论 */
export function verifyFillValue(
  el: FieldLike,
  expected: string,
  opts: { submitted?: boolean } = {},
): FillVerification {
  return checkFillValue(el, expected, opts).verdict;
}

/**
 * click 后注记:只报告目标当前预览这一事实。
 * 不写 "unchanged"/"no change"/"task complete" —— 目标预览不变不等于页面没反应
 * (点击列表项打开同页面板、切换选中态等都可能不改目标自身的预览)。
 */
export function renderClickAfterNote(after: ElementSnapshot, before: ElementSnapshot | null): string {
  if (before && after.preview === before.preview) {
    return `after: target still resolves to <${after.tagName}> ${JSON.stringify(after.preview)} (same preview as before).`;
  }
  return `after: target now resolves to <${after.tagName}> ${JSON.stringify(after.preview)} (was ${JSON.stringify(before?.preview ?? '?')}).`;
}

/** fill 后注记:报告值回读结论(match/mismatch/unverified),不回传值本身 */
export function renderFillAfterNote(
  after: ElementSnapshot,
  check: FillCheck | FillVerification,
): string {
  const verdict = typeof check === 'string' ? check : check.verdict;
  const diagnostics = typeof check === 'string' ? undefined : check.diagnostics;
  const structure = typeof check === 'string' ? undefined : check.structure;
  let text: string;
  if (verdict === 'match') {
    text = 'match: the field currently holds the value that was entered.';
  } else if (verdict === 'mismatch') {
    const shape = diagnostics
      ? ` (requested ${diagnostics.requestedLength} chars/${diagnostics.requestedNewlines} newlines, ` +
        `actual ${diagnostics.actualLength} chars/${diagnostics.actualNewlines} newlines, ` +
        `first difference at index ${diagnostics.firstDiff})`
      : '';
    text = `mismatch: the field does NOT hold the value that was entered${shape} — the page may have transformed or rejected it.`;
  } else {
    text = 'unverified: the field value could not be read back (the element was replaced, or it is not a text field).';
  }
  if (structure) {
    if (structure.status === 'residual') {
      text +=
        ` Structure unverified: the entered text is still inside ${structure.detail ?? 'a residual wrapper'}; ` +
        `visual quote/padding may remain — do not assume the old formatting was fully replaced.`;
    } else if (structure.status === 'unverified') {
      text += ` Structure unverified: ${structure.detail ?? 'the wrapper structure could not be inspected'}.`;
    } else {
      text += ' Structure: no residual quote or indented wrapper detected around the entered text.';
    }
  }
  return `after: fill value check on <${after.tagName}> — ${text}`;
}
