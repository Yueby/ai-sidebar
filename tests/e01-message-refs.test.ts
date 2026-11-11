/**
 * E01 回归:压缩保留区改用稳定消息引用(物理下标 + timestamp/role 指纹)。
 *
 * 原缺陷:retainedTimestamps 把 Date.now() 当唯一身份 —— 同毫秒的 A/B 会被重建成 A/A。
 * 用例先钉住旧字段的碰撞行为(旧记录只能这样回退),再用生产 assemble 证明新记录精确,
 * 覆盖:同毫秒(摘要与保留区都撞)、连续两次 assemble、编辑截断、真实 JSONL 往返、sanitize。
 */
import './helpers/browser-stub';
import test from 'node:test';
import assert from 'node:assert/strict';

import { effectiveMessages } from '../lib/contextTokens';
import { assembleCompactedSession } from '../entrypoints/sidepanel/hooks/useCompact';
import { sessionToJsonl, jsonlToSession } from '../lib/sessionRecord';
import { sanitizeSessions, messageText } from '../lib/storage';
import type { ChatMessage, Session } from '../lib/types';

const user = (text: string, timestamp: number): ChatMessage =>
  ({ role: 'user', content: text, timestamp }) as ChatMessage;

const ids = (messages: ChatMessage[]): string[] => messages.map(messageText);

const baseSession = (id: string, messages: ChatMessage[]): Session => ({
  id,
  title: 't',
  messages,
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
});

test('E01 原缺陷:timestamp 身份的保留区把同毫秒 A/B 重建成 A/A', () => {
  // 物理 [old@1,A@2,B@2,S@3],保留区 = [A,B](逻辑顺序);旧字段只有 timestamp
  const messages = [user('old', 1), user('A', 2), user('B', 2), user('S', 3)];
  const eff = effectiveMessages(messages, {
    summaryTimestamp: 3,
    retainedTimestamps: [2, 2],
    tokensBefore: 0,
    compactedAt: 0,
  });
  assert.deepEqual(ids(eff), ['S', 'A', 'A'], '旧记录的碰撞行为(仅旧记录回退保留)');
});

test('E01 生产 assemble:同毫秒 A/B(且摘要同毫秒)精确保留 [S,A,B]', () => {
  const session = baseSession('e01-ms', [user('old', 1), user('A', 2), user('B', 2)]);
  // cut=1 → 保留 [A,B];摘要 now 也取 2(压缩区与保留区同毫秒)
  const next = assembleCompactedSession(session, session.messages, { summaryContent: 'SUM', tokensBefore: 10, cutIndex: 1 }, 2);
  assert.equal(next.messages.length, 4);
  assert.deepEqual(
    ids(effectiveMessages(next.messages, next.compaction)),
    ['<context-summary>\nSUM\n</context-summary>', 'A', 'B'],
    '保留区必须是 A 与 B,不能塌成 A/A',
  );
});

test('E01 生产 assemble:压缩区多条、保留区A/B与摘要全同毫秒碰撞，精确切分无遗漏无错乱', () => {
  // c1, c2, c3 在压缩区，A, B 在保留区，且全部消息与摘要时间戳均为 100
  const session = baseSession('e01-all-same-ms', [
    user('c1', 100),
    user('c2', 100),
    user('c3', 100),
    user('A', 100),
    user('B', 100),
  ]);
  // cutIndex = 3 → 压缩 [c1, c2, c3]; 保留 [A, B]; 摘要 now 也是 100
  const next = assembleCompactedSession(
    session,
    session.messages,
    { summaryContent: 'SUM_ALL_COLLIDE', tokensBefore: 50, cutIndex: 3 },
    100,
  );
  assert.equal(next.messages.length, 6);
  assert.deepEqual(
    ids(effectiveMessages(next.messages, next.compaction)),
    ['<context-summary>\nSUM_ALL_COLLIDE\n</context-summary>', 'A', 'B'],
    '即使压缩区多条、保留区与摘要全部为同一毫秒，仍精准区分保留区与压缩区，绝无重叠错位',
  );
});

test('E01 连续两次生产 assemble + JSONL 往返:已摘要的旧摘要不复活,同毫秒仍精确', () => {
  // 压缩区、保留区 A/B、两次摘要全处于同毫秒 100
  const session = baseSession('e01-chain', [user('c0', 100), user('A', 100), user('B', 100)]);
  // 第一次压缩: cutIndex = 1 → 压缩 [c0], 保留 [A, B], 摘要 S1@100
  const s1 = assembleCompactedSession(session, session.messages, { summaryContent: 'S1', tokensBefore: 1, cutIndex: 1 }, 100);
  assert.deepEqual(ids(effectiveMessages(s1.messages, s1.compaction)), ['<context-summary>\nS1\n</context-summary>', 'A', 'B']);

  // 第二次压缩: 输入 effective 为 [S1@100, A@100, B@100], cutIndex = 1 → 压缩 S1, 保留 [A, B], 摘要 S2@100
  const eff1 = effectiveMessages(s1.messages, s1.compaction);
  const s2 = assembleCompactedSession(s1, eff1, { summaryContent: 'S2', tokensBefore: 1, cutIndex: 1 }, 100);
  assert.deepEqual(ids(effectiveMessages(s2.messages, s2.compaction)), ['<context-summary>\nS2\n</context-summary>', 'A', 'B']);

  const parsed = jsonlToSession(sessionToJsonl(s2));
  assert.deepEqual(
    ids(effectiveMessages(parsed.messages, parsed.compaction)),
    ['<context-summary>\nS2\n</context-summary>', 'A', 'B'],
    'JSONL 往返后必须一致(全同毫秒下旧摘要 S1 绝不得复活，A 与 B 保持精确)',
  );
  assert.ok(parsed.compaction?.summaryRef, '摘要稳定引用必须往返');
  assert.ok((parsed.compaction?.retainedRefs?.length ?? 0) === 2, '保留引用必须往返');
});

test('E01 编辑截断:被删掉的保留区引用整体作废,不串位到新消息', () => {
  const session = baseSession('e01-edit', [user('m0', 100), user('m1', 101), user('m2', 102)]);
  const next = assembleCompactedSession(session, session.messages, { summaryContent: 'SUM', tokensBefore: 0, cutIndex: 1 }, 200);

  // 编辑首条用户消息:截断到 [m0] 并追加一条新的 user(时间戳不同)
  const edited = [...next.messages.slice(0, 1), user('edited', 300)];
  const eff = effectiveMessages(edited, next.compaction);
  // 摘要消息已被截断删除 → 整个 compaction 不可定位 → 回退原消息,绝不复活 m1/m2
  assert.deepEqual(ids(eff), ['m0', 'edited']);
});

test('E01 编辑截断:压缩后追加跟进消息，编辑中间跟进截断尾部不得复制或复活已截断消息', () => {
  const session = baseSession('e01-edit-followup', [user('c0', 100), user('A', 100), user('B', 100)]);
  const compacted = assembleCompactedSession(session, session.messages, { summaryContent: 'SUM', tokensBefore: 10, cutIndex: 1 }, 100);

  // 压缩后追加两条跟进消息
  const withFollowUps: Session = {
    ...compacted,
    messages: [
      ...compacted.messages,
      user('followUp1', 201),
      user('followUp2', 202),
    ],
  };
  assert.deepEqual(
    ids(effectiveMessages(withFollowUps.messages, withFollowUps.compaction)),
    ['<context-summary>\nSUM\n</context-summary>', 'A', 'B', 'followUp1', 'followUp2'],
  );

  // 用户编辑 followUp1: 截断掉 followUp2，追加 followUp1_edited
  const truncatedAfterCompaction: Session = {
    ...withFollowUps,
    messages: [
      ...compacted.messages,
      user('followUp1_edited', 203),
    ],
  };

  const eff = effectiveMessages(truncatedAfterCompaction.messages, truncatedAfterCompaction.compaction);
  assert.deepEqual(
    ids(eff),
    ['<context-summary>\nSUM\n</context-summary>', 'A', 'B', 'followUp1_edited'],
    '编辑跟进消息时，已截断的 followUp2 绝不复活，保留区 A 与 B 完好且不重复',
  );
});

test('E01 下标被新消息复用时指纹校验生效:不把新消息当保留区', () => {
  const session = baseSession('e01-edit-keep', [user('m0', 100), user('m1', 101), user('m2', 102)]);
  const next = assembleCompactedSession(session, session.messages, { summaryContent: 'SUM', tokensBefore: 0, cutIndex: 1 }, 200);
  // 原地替换保留区首条(同下标、不同 timestamp):该引用必须作废,第二条仍精确
  const swapped = [next.messages[0]!, user('newA', 500), next.messages[2]!, next.messages[3]!];
  const eff = effectiveMessages(swapped, next.compaction);
  assert.deepEqual(
    ids(eff),
    ['<context-summary>\nSUM\n</context-summary>', 'm2'],
    '下标复用不得被当成同一条消息',
  );
});

test('E01 sanitize:非法引用被丢弃,合法保留引用原样通过', () => {
  const session = baseSession('e01-sanitize', [user('m0', 100), user('m1', 101)]);
  const next = assembleCompactedSession(session, session.messages, { summaryContent: 'SUM', tokensBefore: 0, cutIndex: 1 }, 200);
  const [clean] = sanitizeSessions([next]);
  assert.deepEqual(clean!.compaction?.retainedRefs, next.compaction?.retainedRefs);

  const [garbage] = sanitizeSessions([
    {
      ...next,
      compaction: {
        ...next.compaction,
        summaryRef: { index: -1, timestamp: 0, role: 'user' },
        retainedRefs: [{ index: 'x' }, { index: 1, timestamp: 101, role: 'user' }],
      },
    },
  ]);
  assert.equal(garbage!.compaction?.summaryRef, undefined, '非法摘要引用被丢弃');
  assert.deepEqual(garbage!.compaction?.retainedRefs, [{ index: 1, timestamp: 101, role: 'user' }]);
});

test('E01 全部同毫秒 + 删除摘要:summaryRef 失效即压缩作废,不冒充普通消息、不误写 compaction entry', () => {
  // 摘要与所有消息同毫秒(100):timestamp 回退会选中下标 0 的 c0
  const session = baseSession('e01-same-ms-del', [user('c0', 100), user('A', 100), user('B', 100)]);
  const next = assembleCompactedSession(session, session.messages, { summaryContent: 'SUM', tokensBefore: 0, cutIndex: 1 }, 100);
  assert.deepEqual(ids(effectiveMessages(next.messages, next.compaction)), [
    '<context-summary>\nSUM\n</context-summary>',
    'A',
    'B',
  ]);

  // 删除物理尾部摘要(旧标记残留):summaryRef 越界 → 压缩整体失效,不得把 c0 当摘要
  const truncated = next.messages.slice(0, 3);
  assert.deepEqual(
    ids(effectiveMessages(truncated, next.compaction)),
    ['c0', 'A', 'B'],
    '引用失效 → 原消息数组,不得出现 [c0,A,B,A,B]',
  );

  const jsonl = sessionToJsonl({ ...next, messages: truncated });
  assert.ok(
    !jsonl.split('\n').some((line) => line.includes('"type":"compaction"')),
    '失效的压缩标记不得写成 compaction entry',
  );
  const parsed = jsonlToSession(jsonl);
  assert.equal(parsed.compaction, undefined, '往返后压缩标记保持失效');
  assert.deepEqual(ids(parsed.messages), ['c0', 'A', 'B']);
});
