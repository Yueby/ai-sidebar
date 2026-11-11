import type { AssistantMessage, ChatMessage, MessageRef, SessionCompaction } from './types';

/**
 * 上下文容量估算:纯计算,无 I/O。
 * 锚点策略对齐 pi 上游 compaction.ts:自后向前找最近一条有效 usage 的 assistant
 * (stopReason ∉ {aborted, error} 且折算 > 0)作为真实基数,其后的消息走字符估算。
 */

/** 图片块按 pi 惯例估 4800 字符(≈1200 token) */
const IMAGE_ESTIMATE_CHARS = 4800;

/** 视为 1 token/字的 CJK 码位范围(汉字 + 假名 + 谚文 + 全角符号;单次 charCodeAt 扫描,无需正则) */
const CJK_RANGES: readonly (readonly [number, number])[] = [
  [0x3000, 0x303f], // CJK 符号与标点(全角)
  [0x3040, 0x30ff], // 平假名/片假名
  [0x1100, 0x11ff], // 谚文字母(Hangul Jamo)
  [0x3130, 0x318f], // 谚文兼容字母(Compatibility Jamo)
  [0x3400, 0x4dbf], // CJK 扩展 A
  [0x4e00, 0x9fff], // CJK 统一表意文字
  [0xac00, 0xd7ff], // 谚文音节(Hangul Syllables)
  [0xf900, 0xfaff], // CJK 兼容表意文字
  [0xff00, 0xffef], // 全角形式
];

function isCjkCode(code: number): boolean {
  for (const [lo, hi] of CJK_RANGES) {
    if (code >= lo && code <= hi) return true;
  }
  return false;
}

/** 单段文本估算:CJK 字符 ×1.0,其余字符 ÷4(单遍扫描,消息可能很长) */
function estimateTextTokens(text: string): number {
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    if (isCjkCode(text.charCodeAt(i))) cjk++;
    else other++;
  }
  return cjk + other / 4;
}

interface TextLikeBlock {
  type: string;
  text?: string;
}

function estimateContentTokens(content: string | readonly ContentLike[]): number {
  if (typeof content === 'string') return estimateTextTokens(content);
  let tokens = 0;
  for (const block of content) {
    if (block.type === 'text' && typeof block.text === 'string') {
      tokens += estimateTextTokens(block.text);
    } else if (block.type === 'image') {
      tokens += IMAGE_ESTIMATE_CHARS / 4;
    }
  }
  return tokens;
}

type ContentLike = TextLikeBlock & { thinking?: string; arguments?: unknown; name?: string };

/** 单条消息 token 估算(CJK 加权 + 字符 ÷4 启发式,保守偏高) */
export function estimateTokens(msg: ChatMessage): number {
  if (msg.role === 'user') {
    return Math.ceil(estimateContentTokens(msg.content));
  }
  if (msg.role === 'assistant') {
    const a = msg as AssistantMessage;
    let tokens = 0;
    for (const block of a.content) {
      if (block.type === 'text') {
        tokens += estimateTextTokens(block.text);
      } else if (block.type === 'thinking') {
        tokens += estimateTextTokens(block.thinking);
      } else if (block.type === 'toolCall') {
        tokens += estimateTextTokens(block.name + JSON.stringify(block.arguments ?? {}));
      }
    }
    return Math.ceil(tokens);
  }
  // toolResult:content 为 (Text|Image)Content 块数组
  return Math.ceil(estimateContentTokens(msg.content));
}

export interface ContextUsage {
  tokens: number;
  usageTokens: number;
  trailingTokens: number;
  hasUsageAnchor: boolean;
  window: number;
  /** tokens 占 window 的百分比(0~100+,UI 自行格式化) */
  pct: number;
}

/** usage 折算上下文 token:totalTokens 优先,缺失回退四分量之和 */
function usageContextTokens(usage: { totalTokens: number; input: number; output: number; cacheRead: number; cacheWrite: number }): number {
  return usage.totalTokens || usage.input + usage.output + usage.cacheRead + usage.cacheWrite;
}

/**
 * 估算当前上下文 token 占用:锚点 usage + 其后消息估算和;无锚点则全量估算。
 */
export function estimateContextTokens(messages: ChatMessage[], window: number): ContextUsage {
  let anchorIndex = -1;
  let usageTokens = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (!m || m.role !== 'assistant') continue;
    const a = m as AssistantMessage;
    if (a.stopReason === 'aborted' || a.stopReason === 'error') continue;
    if (!a.usage) continue;
    const t = usageContextTokens(a.usage);
    if (t > 0) {
      anchorIndex = i;
      usageTokens = t;
      break;
    }
  }

  let trailingTokens = 0;
  for (let i = anchorIndex + 1; i < messages.length; i++) {
    trailingTokens += estimateTokens(messages[i]!);
  }

  const tokens = anchorIndex >= 0 ? usageTokens + trailingTokens : trailingTokens;
  return {
    tokens,
    usageTokens: anchorIndex >= 0 ? usageTokens : 0,
    trailingTokens,
    hasUsageAnchor: anchorIndex >= 0,
    window,
    pct: window > 0 ? (tokens / window) * 100 : 0,
  };
}

/**
 * 压缩后的有效消息视图:compaction 为空返回原数组;
 * 有则返回 [摘要 user 消息, ...保留区, ...摘要之后的新消息]。
 *
 * 保留区优先按 `retainedRefs`(上次有效视图的实际 retained 序列,物理下标 + 指纹)忠实重建 ——
 * 物理追加 + 连续压缩会让旧摘要落在物理区间里,仅按连续切片会把已摘要的旧摘要带回来
 * (物理 [m0,m1,m2,S1,S2] 应得 [S2,m1,m2] 而非 [S2,m1,m2,S1])。
 * 旧记录无 retainedRefs:回退 retainedTimestamps(timestamp 身份,同毫秒会碰撞)与
 * firstKeptTimestamp 物理切片;再缺则只留摘要。
 */
export function effectiveMessages(messages: ChatMessage[], compaction?: SessionCompaction): ChatMessage[] {
  if (!compaction) return messages;
  const idx = findSummaryIndex(messages, compaction);
  if (idx < 0) return messages;
  const summary = messages[idx]!;
  const refs = compaction.retainedRefs;
  if (Array.isArray(refs) && refs.length > 0) {
    const kept: ChatMessage[] = [];
    const seen = new Set<number>();
    for (const ref of refs) {
      const i = resolveMessageRef(messages, ref);
      // 摘要本身不进保留区;下标失效(编辑截断删掉了该消息)或重复的一律丢弃
      if (i < 0 || i === idx || seen.has(i)) continue;
      seen.add(i);
      kept.push(messages[i]!);
    }
    return [summary, ...kept, ...messages.slice(idx + 1)];
  }
  const retained = compaction.retainedTimestamps;
  if (Array.isArray(retained) && retained.length > 0) {
    // 旧记录(timestamp 身份):同毫秒消息无法区分,保持既有回退行为
    const byTs = new Map<number, ChatMessage>();
    for (const m of messages) {
      const ts = (m as { timestamp?: unknown }).timestamp;
      if (typeof ts === 'number' && !byTs.has(ts)) byTs.set(ts, m);
    }
    const kept: ChatMessage[] = [];
    for (const ts of retained) {
      const m = byTs.get(ts);
      if (m && m !== summary) kept.push(m);
    }
    return [summary, ...kept, ...messages.slice(idx + 1)];
  }
  const keptTs = compaction.firstKeptTimestamp;
  if (typeof keptTs === 'number') {
    const keptIdx = messages.findIndex((m) => m.timestamp === keptTs);
    // keptIdx === idx 或位于摘要之后都说明该键没有指向“摘要之前的保留区”,按无保留区处理
    if (keptIdx >= 0 && keptIdx < idx) {
      return [summary, ...messages.slice(keptIdx, idx), ...messages.slice(idx + 1)];
    }
  }
  return [summary, ...messages.slice(idx + 1)];
}

/** 指纹校验后的物理下标;-1 = 引用已失效(下标越界/内容已被替换) */
export function resolveMessageRef(
  messages: readonly ChatMessage[],
  ref: MessageRef | undefined,
): number {
  if (!ref) return -1;
  if (!Number.isInteger(ref.index) || ref.index < 0 || ref.index >= messages.length) return -1;
  const m = messages[ref.index];
  if (!m || m.role !== ref.role) return -1;
  const ts = (m as { timestamp?: unknown }).timestamp;
  if (typeof ts !== 'number' || ts !== ref.timestamp) return -1;
  return ref.index;
}

/** 摘要消息下标:新记录的 summaryRef 是唯一身份,解析失败即失效(-1);仅旧记录回退 summaryTimestamp */
export function findSummaryIndex(
  messages: readonly ChatMessage[],
  compaction: SessionCompaction | undefined,
): number {
  if (!compaction) return -1;
  if (compaction.summaryRef) {
    // 存在稳定引用 = 新记录:ref 失效(摘要被删/下标被复用)就是“压缩失效”,
    // 绝不回退 timestamp —— 同毫秒的普通消息会被冒充成摘要,产生重复历史。
    const byRef = resolveMessageRef(messages, compaction.summaryRef);
    return byRef >= 0 && messages[byRef]!.role === 'user' ? byRef : -1;
  }
  return messages.findIndex(
    (m) => m.role === 'user' && m.timestamp === compaction.summaryTimestamp,
  );
}

/** 为一批目标消息生成稳定引用(物理下标 + 指纹);不在转录里的目标跳过 */
export function buildMessageRefs(
  messages: readonly ChatMessage[],
  targets: readonly ChatMessage[],
): MessageRef[] {
  const positions = new Map<ChatMessage, number>();
  messages.forEach((m, i) => {
    if (!positions.has(m)) positions.set(m, i);
  });
  const refs: MessageRef[] = [];
  for (const target of targets) {
    const index = positions.get(target);
    if (index === undefined) continue;
    const ts = (target as { timestamp?: unknown }).timestamp;
    if (typeof ts !== 'number' || !Number.isFinite(ts)) continue;
    refs.push({ index, timestamp: ts, role: target.role });
  }
  return refs;
}

/** 单条引用的宽松校验(存储/JSONL 读入用);非法返回 undefined */
export function parseMessageRef(value: unknown): MessageRef | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const v = value as Record<string, unknown>;
  if (!Number.isInteger(v.index) || (v.index as number) < 0) return undefined;
  if (typeof v.timestamp !== 'number' || !Number.isFinite(v.timestamp)) return undefined;
  if (v.role !== 'user' && v.role !== 'assistant' && v.role !== 'toolResult') return undefined;
  return { index: v.index as number, timestamp: v.timestamp, role: v.role };
}

/** 引用数组的宽松校验;全非法返回 undefined */
export function parseMessageRefs(value: unknown): MessageRef[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const refs = value.map(parseMessageRef).filter((r): r is MessageRef => r !== undefined);
  return refs.length > 0 ? refs : undefined;
}

/** 压缩预留预算:min(16384, window×0.15) */
function reserveTokens(window: number): number {
  return Math.min(16384, window * 0.15);
}

/** 是否应当压缩:tokens > window − reserveTokens */
export function shouldCompact(usage: ContextUsage): boolean {
  return usage.tokens > usage.window - reserveTokens(usage.window);
}
