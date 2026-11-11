import type { ChatMessage, Session } from './types';
import { createUserMessage } from './storage';
import { buildMessageRefs } from './contextTokens';
import { collectPageRefs, renderPageRefsBlock } from './pageRefs';

/**
 * 压缩落盘的纯逻辑(生产与测试共用):摘要 user 消息追加到转录尾部,
 * 并把**实际切点之后**的保留区写成稳定引用(retainedRefs)。
 *
 * 为什么用 retainedRefs 而不是 timestamp:同毫秒的两条消息(toolResult 场景常见)
 * 用 timestamp 当身份会被重建成同一条;物理下标 + timestamp/role 指纹既能精确区分,
 * 又能在编辑截断后如实作废(不会把别的消息当保留区复活)。
 */
export function assembleCompactedSession(
  session: Session,
  effective: ChatMessage[],
  result: { summaryContent: string; tokensBefore: number; cutIndex: number },
  now = Date.now(),
): Session {
  const refs = collectPageRefs(effective.slice(0, result.cutIndex));
  const refsBlock = renderPageRefsBlock(refs);
  const summaryText = `<context-summary>\n${result.summaryContent}\n</context-summary>${
    refsBlock ? `\n\n${refsBlock}` : ''
  }`;
  const summaryMessage = createUserMessage(summaryText);
  summaryMessage.timestamp = now;

  const retained = effective.slice(result.cutIndex);
  const retainedRefs = buildMessageRefs(session.messages, retained);
  const summaryIndex = session.messages.length;
  const firstKept = retained[0] as { timestamp?: unknown } | undefined;

  return {
    ...session,
    messages: [...session.messages, summaryMessage],
    updatedAt: now,
    compaction: {
      summaryTimestamp: summaryMessage.timestamp,
      summaryRef: { index: summaryIndex, timestamp: summaryMessage.timestamp, role: 'user' },
      ...(typeof firstKept?.timestamp === 'number' ? { firstKeptTimestamp: firstKept.timestamp } : {}),
      ...(retainedRefs.length > 0 ? { retainedRefs } : {}),
      tokensBefore: result.tokensBefore,
      compactedAt: now,
    },
  };
}
