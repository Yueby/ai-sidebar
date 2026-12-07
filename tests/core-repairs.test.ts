/**
 * 阶段 A 内核修复回归(R01/R02/R03/R04/R14/R15/R16/R18/R19)。
 *
 * 每个用例先钉住原缺陷的可观察行为,再验证修复。R01/R16 走 fake-indexeddb,
 * R02 走真实 runCompact + 真实 JSONL 往返,R03 走真实工具 execute + 浏览器 stub,
 * R04/R15/R19 用真实 pi-agent-core Agent + faux provider。
 */
import './helpers/browser-stub';
import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFauxCore, fauxAssistantMessage, fauxProvider } from '@earendil-works/pi-ai/providers/faux';
import type { Context } from '@earendil-works/pi-ai';

import { listSessions, replaceAllSessions, saveSession } from '../lib/sessionStore';
import { sanitizeSessions, createUserMessage, messageText } from '../lib/storage';
import { effectiveMessages } from '../lib/contextTokens';
import { findCutIndex, runCompact } from '../lib/compaction';
import { sessionToJsonl, jsonlToSession } from '../lib/sessionRecord';
import { requestGate, setGateHandler } from '../lib/gate';
import { assembleCompactedSession } from '../entrypoints/sidepanel/hooks/useCompact';
import { PAGE_ACTION_MESSAGE, type Session, type ChatMessage } from '../lib/types';
import { createClickElementToolDefinition } from '../lib/tools/click-element';
import { withCdpInputLock, captureScreenshotViaCdp } from '../lib/cdp';
import {
  runAgentTurn,
  setAgentOverrides,
  sessionAgentFor,
  disposeAllSessionAgents,
  enqueueSessionSteering,
  cancelQueuedMessage,
  clearSessionQueue,
} from '../lib/agent';
import { isSkillLoaded, markSkillsInText } from '../lib/skillRuntime';
import type { ProviderConfig } from '../lib/types';

const textOf = (res: { content: unknown }): string =>
  String((res.content as { type: string; text: string }[])[0]?.text ?? '');

const user = (text: string, timestamp: number): ChatMessage =>
  ({ role: 'user', content: text, timestamp }) as ChatMessage;

// ── R01 恢复原子性 ─────────────────────────────────────────────────────

const baseSession = (id: string, over: Partial<Session> = {}): Session => ({
  id,
  title: 't',
  messages: [],
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  ...over,
});

test('R01:非法日期会话在事务前被拒,旧库原封不动', async () => {
  await replaceAllSessions([]);
  await saveSession(baseSession('keep-me'));

  await assert.rejects(
    replaceAllSessions([baseSession('good'), baseSession('bad', { createdAt: 1e100 })]),
    /Invalid time value/,
    '越界时间戳必须在 clear 之前抛出',
  );

  const after = await listSessions();
  assert.deepEqual(after.map((s) => s.id), ['keep-me'], '恢复失败绝不能清空旧库');
});

test('R01:sanitizeSessions 把越界日期归一化(非法值不流向序列化)', () => {
  const [s] = sanitizeSessions([{ ...baseSession('x'), createdAt: 1e100, updatedAt: -1e100 }]);
  assert.ok(s);
  assert.ok(Number.isFinite(s!.createdAt) && Math.abs(s!.createdAt) <= 8.64e15);
  assert.ok(Number.isFinite(s!.updatedAt) && Math.abs(s!.updatedAt) <= 8.64e15);
});

// ── R02 压缩实际切点 / 有效视图 ─────────────────────────────────────────

test('R02:effectiveMessages 纳入真实保留区(摘要+保留区+新消息)', () => {
  const messages = [user('m0', 1), user('m1', 2), user('m2', 3), user('SUMMARY', 4)];
  // 无 firstKeptTimestamp(旧行为)= 只留摘要 —— 保留区被静默丢掉
  assert.deepEqual(
    effectiveMessages(messages, { summaryTimestamp: 4, tokensBefore: 0, compactedAt: 0 }).map(messageText),
    ['SUMMARY'],
  );
  // 有 firstKeptTimestamp = 摘要 + 保留区
  assert.deepEqual(
    effectiveMessages(messages, {
      summaryTimestamp: 4,
      tokensBefore: 0,
      compactedAt: 0,
      firstKeptTimestamp: 2,
    }).map(messageText),
    ['SUMMARY', 'm1', 'm2'],
  );
});

test('R02:重复压缩时旧摘要落在新切点之前,新保留区仍保留', () => {
  const messages = [user('m0', 1), user('old-summary', 2), user('m2', 3), user('new-summary', 4)];
  const eff = effectiveMessages(messages, {
    summaryTimestamp: 4,
    tokensBefore: 0,
    compactedAt: 0,
    firstKeptTimestamp: 3,
  });
  assert.deepEqual(eff.map(messageText), ['new-summary', 'm2'], '旧摘要被新切点排除,保留区保留');
});

test('R02:firstKeptTimestamp 经 JSONL 往返保留', () => {
  const messages = [user('m0', 1), user('m1', 2), user('SUMMARY', 3)];
  const s = baseSession('r02', {
    messages,
    compaction: { summaryTimestamp: 3, tokensBefore: 10, compactedAt: 5, firstKeptTimestamp: 2 },
  });
  const parsed = jsonlToSession(sessionToJsonl(s));
  assert.equal(parsed.compaction?.firstKeptTimestamp, 2, '保留区定位键必须往返');
});

test('R02:runCompact 返回实际切点,且与 hook 按默认预算重算的结果不同', async () => {
  const faux = fauxProvider({
    provider: 'faux',
    models: [{ id: 'faux-model', contextWindow: 8000, maxTokens: 512 }],
  });
  faux.setResponses([fauxAssistantMessage('SUMMARY-BODY')]);
  // 每条 ~750 token:窗口 8000 → 自适应 keepRecent = 2000 → 切点在倒数第 3 条
  const messages = [user('a'.repeat(3000), 1), user('b'.repeat(3000), 2), user('c'.repeat(3000), 3), user('d'.repeat(3000), 4)];

  const result = await runCompact({
    provider: faux.provider as never,
    modelId: 'faux-model',
    messages,
  });
  assert.equal(result.summaryContent, 'SUMMARY-BODY');
  assert.equal(result.cutIndex, 1, '切点 = 保留区首条下标');
  assert.equal(
    findCutIndex(messages, 12000),
    0,
    '按默认预算重算会得到不同切点(hook 必须用 runCompact 的 cutIndex)',
  );
  assert.notEqual(result.cutIndex, findCutIndex(messages, 12000));
});

// ── R03 停止信号到首次副作用 ────────────────────────────────────────────

test('R03:resolve 期间停止 → 不审批、不派发 click', async () => {
  const stub = (globalThis as unknown as {
    browser: { tabs: { get: unknown; sendMessage: unknown } };
  }).browser;
  const originalGet = stub.tabs.get;
  const originalSend = stub.tabs.sendMessage;

  const ac = new AbortController();
  let releaseResolve: (() => void) | null = null;
  const resolveGate = new Promise<void>((r) => {
    releaseResolve = r;
  });
  const actionCalls: string[] = [];
  const gateCalls: string[] = [];
  stub.tabs.get = async () => ({ id: 12, url: 'https://x.example/', active: true, windowId: 1 });
  stub.tabs.sendMessage = async (_id: number, msg: { type?: string; action?: string }) => {
    if (msg.type !== PAGE_ACTION_MESSAGE) return undefined;
    actionCalls.push(msg.action ?? '');
    if (msg.action === 'resolve') {
      await resolveGate;
      return {
        ok: true,
        url: 'https://x.example/',
        title: 't',
        element: { role: 'button', name: 'Go', ordinal: 1, tagName: 'BUTTON', preview: 'Go' },
        centerPoint: { x: 10, y: 10 },
      };
    }
    if (msg.action === 'click') return { ok: true, url: 'https://x.example/', title: 't', notes: [] };
    return undefined;
  };
  setGateHandler(async (req) => {
    gateCalls.push(req.kind);
    return { kind: 'confirm', approved: true };
  });

  try {
    const tool = createClickElementToolDefinition('sess-r03');
    const pending = tool.execute('c1', { locator: { role: 'button', name: 'Go' }, tabId: 12 }, ac.signal);
    // 让工具走到 resolve 等待
    await new Promise((r) => setTimeout(r, 10));
    ac.abort();
    releaseResolve!();
    const res = await pending;

    assert.ok(actionCalls.includes('resolve'), 'resolve 已发生');
    assert.ok(!actionCalls.includes('click'), '停止后绝不派发 click');
    assert.equal(gateCalls.length, 0, '停止后不得再弹审批卡');
    assert.equal((res.details as { cancelled?: boolean }).cancelled, true, '结果是已取消而非拒绝/失败');
  } finally {
    setGateHandler(null);
    stub.tabs.get = originalGet;
    stub.tabs.sendMessage = originalSend;
  }
});

test('R03:requestGate 已中止信号 → 立即 deny,不悬挂', async () => {
  setGateHandler(() => new Promise(() => {})); // 永不回应的 handler
  try {
    const ac = new AbortController();
    const p = requestGate({ kind: 'confirm', toolName: 'x', label: 'x', summary: 's' }, 'sess', ac.signal);
    ac.abort();
    const res = await p;
    assert.equal(res.kind === 'confirm' && res.approved, false, '中止 → deny');
  } finally {
    setGateHandler(null);
  }
});

// ── R14 截图与输入共享 CDP 锁 ───────────────────────────────────────────

test('R14:后台截图等待输入锁释放后才 attach(不打断输入序列)', async () => {
  const stub = (globalThis as unknown as { browser: { debugger: { attach: unknown; sendCommand: unknown } } }).browser;
  const originalAttach = stub.debugger.attach;
  const originalSend = stub.debugger.sendCommand;
  let attachCalled = false;
  stub.debugger.attach = async () => {
    attachCalled = true;
  };
  stub.debugger.sendCommand = async () => {
    throw new Error('no screenshot in this test');
  };

  let releaseHold: (() => void) | null = null;
  const hold = new Promise<void>((r) => {
    releaseHold = r;
  });
  const holding = withCdpInputLock(async () => {
    await hold;
  });

  try {
    const shot = captureScreenshotViaCdp(5);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(attachCalled, false, '输入序列持锁期间截图不得 attach/detach');
    releaseHold!();
    await holding;
    await shot;
    assert.equal(attachCalled, true, '锁释放后截图才 attach');
  } finally {
    stub.debugger.attach = originalAttach;
    stub.debugger.sendCommand = originalSend;
  }
});

// ── R16 false-only 草稿往返 ─────────────────────────────────────────────

test('R16:仅关闭网页引用的草稿落盘并往返(重开不再回默认开)', async () => {
  await replaceAllSessions([]);
  const s = baseSession('r16', {
    draft: { input: '', refTabs: [], pickedElements: [], pageContextEnabled: false },
  });
  await saveSession(s);
  const [got] = await listSessions();
  assert.equal(got?.draft?.pageContextEnabled, false, 'false-only 草稿必须落盘');

  // 真正空的草稿仍不落盘(不无意义扩写历史)
  await saveSession(baseSession('r16-empty', { draft: { input: '', refTabs: [], pickedElements: [] } }));
  const empty = (await listSessions()).find((x) => x.id === 'r16-empty');
  assert.equal(empty?.draft, undefined, '全空且无关闭标记 → 不写 draft entry');
});

// ── R04 / R15 / R19 Agent 队列与技能加载 ────────────────────────────────

const faux = createFauxCore({ tokensPerSecond: 0 });
const FAKE_PROVIDER: ProviderConfig = {
  id: 'faux-provider',
  name: 'Faux',
  api: 'openai-completions',
  baseUrl: 'https://example.invalid/v1',
  apiKey: 'test-key',
  models: [{ id: 'faux-model', displayName: 'Faux', reasoning: false, vision: false }],
};

const baseOptions = (sessionId: string, userMessage: ReturnType<typeof createUserMessage>) => ({
  provider: FAKE_PROVIDER,
  modelId: 'faux-model',
  userMessage,
  thinkingLevel: 'off' as const,
  sessionId,
});

function installFaux(): void {
  setAgentOverrides({
    resolveModel: () => faux.getModel() as never,
    streamFn: (async (model: never, context: Context) =>
      faux.streamSimple(model as never, context, undefined as never)) as never,
    tools: [],
  });
}

test.afterEach(() => {
  setAgentOverrides(null);
  disposeAllSessionAgents();
});

test('R04:逐条取消排队消息 —— 目标不消费,其余保持 FIFO', async () => {
  installFaux();
  let releaseFirst: (() => void) | null = null;
  let firstStarted: (() => void) | null = null;
  const firstStartedPromise = new Promise<void>((r) => {
    firstStarted = r;
  });
  faux.setResponses([
    async () => {
      firstStarted!();
      await new Promise<void>((r) => {
        releaseFirst = r;
      });
      return fauxAssistantMessage('reply-1');
    },
    fauxAssistantMessage('reply-2'),
    fauxAssistantMessage('reply-3'),
  ]);

  const run = runAgentTurn({ ...baseOptions('r04', createUserMessage('first')), history: [] });
  await firstStartedPromise;
  assert.ok(sessionAgentFor('r04'), 'Agent 已创建');

  const keep1 = createUserMessage('keep-1');
  const drop = createUserMessage('drop-2');
  const keep3 = createUserMessage('keep-3');
  enqueueSessionSteering('r04', keep1);
  enqueueSessionSteering('r04', drop);
  enqueueSessionSteering('r04', keep3);
  assert.equal(cancelQueuedMessage('r04', drop), true, '找到并取消目标');

  releaseFirst!();
  const result = await run;
  const texts = result.messages.map((m) => (m.role === 'user' ? messageText(m) : `[${m.role}]`));
  assert.deepEqual(texts, ['first', '[assistant]', 'keep-1', '[assistant]', 'keep-3', '[assistant]'], '目标不消费,其余 FIFO');
});

test('R04:取消已消费消息 → 不动队列(不混淆)', async () => {
  installFaux();
  let releaseFirst: (() => void) | null = null;
  let firstStarted: (() => void) | null = null;
  const firstStartedPromise = new Promise<void>((r) => {
    firstStarted = r;
  });
  faux.setResponses([
    async () => {
      firstStarted!();
      await new Promise<void>((r) => {
        releaseFirst = r;
      });
      return fauxAssistantMessage('reply-1');
    },
    fauxAssistantMessage('reply-2'),
  ]);

  const run = runAgentTurn({ ...baseOptions('r04b', createUserMessage('first')), history: [] });
  await firstStartedPromise;
  const consumed = createUserMessage('will-be-consumed');
  enqueueSessionSteering('r04b', consumed);
  releaseFirst!();
  // 等它被消费(进入转录)
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(cancelQueuedMessage('r04b', consumed), false, '已消费的消息不可被取消');
  await run;
});

test('R15:排队消息的新 refs 在本消费轮的白名单里(不再滞后一轮)', async () => {
  const seen: string[][] = [];
  let releaseFirst: (() => void) | null = null;
  let firstStarted: (() => void) | null = null;
  const firstStartedPromise = new Promise<void>((r) => {
    firstStarted = r;
  });
  faux.setResponses([
    async () => {
      firstStarted!();
      await new Promise<void>((r) => {
        releaseFirst = r;
      });
      return fauxAssistantMessage('reply-1');
    },
    fauxAssistantMessage('reply-2'),
  ]);
  setAgentOverrides({
    resolveModel: () => faux.getModel() as never,
    streamFn: (async (model: never, context: Context) =>
      faux.streamSimple(model as never, context, undefined as never)) as never,
    buildTools: (transcript) => {
      seen.push(transcript.map((m) => messageText(m)));
      return [];
    },
  });

  const run = runAgentTurn({ ...baseOptions('r15', createUserMessage('first')), history: [] });
  await firstStartedPromise;
  const refs = {
    tabs: [{ tabId: 9, title: 'RefPage', url: 'https://ref.example', focused: true }],
    elements: [],
  };
  enqueueSessionSteering('r15', createUserMessage('queued-with-refs', refs));
  releaseFirst!();
  await run;

  assert.ok(
    seen.some((texts) => texts.some((t) => t.includes('queued-with-refs'))),
    `白名单构建必须看到尚未消费的排队消息(实际:${JSON.stringify(seen)})`,
  );
});

test('R19:技能正文进入转录才标已载入;排队后被停止不标', async () => {
  installFaux();
  // 正例:直接 prompt 的技能消息 → message_end 即标
  faux.setResponses([fauxAssistantMessage('ok')]);
  await runAgentTurn({
    ...baseOptions('r19-direct', createUserMessage('<skill_content name="direct-skill">\nDIRECT-BODY\n</skill_content>')),
    history: [],
  });
  assert.equal(isSkillLoaded('r19-direct', 'direct-skill', 'DIRECT-BODY'), true, '进转录 → 已载入');

  // 反例:排队后停止清队列 → 从未进入转录 → 不得标
  let releaseFirst: (() => void) | null = null;
  let firstStarted: (() => void) | null = null;
  const firstStartedPromise = new Promise<void>((r) => {
    firstStarted = r;
  });
  faux.setResponses([
    async () => {
      firstStarted!();
      await new Promise<void>((r) => {
        releaseFirst = r;
      });
      return fauxAssistantMessage('reply-1');
    },
  ]);
  const run = runAgentTurn({ ...baseOptions('r19-queued', createUserMessage('first')), history: [] });
  await firstStartedPromise;
  enqueueSessionSteering(
    'r19-queued',
    createUserMessage('<skill_content name="queued-skill">\nQUEUED-BODY\n</skill_content>'),
  );
  clearSessionQueue('r19-queued');
  releaseFirst!();
  await run;
  assert.equal(isSkillLoaded('r19-queued', 'queued-skill', 'QUEUED-BODY'), false, '未进转录 → 不得假已载入');
});

// ── R18 恢复/替换清技能记录 ─────────────────────────────────────────────

test('R18:全量释放会话 Agent 时清空技能加载记录(恢复旧备份不假 loaded)', () => {
  markSkillsInText('r18', '<skill_content name="demo">\nBODY\n</skill_content>');
  assert.equal(isSkillLoaded('r18', 'demo', 'BODY'), true);
  disposeAllSessionAgents();
  assert.equal(isSkillLoaded('r18', 'demo', 'BODY'), false, '旧转录作废 → 记录必须清');
});

// ── 补修 R02:连续压缩忠实保留区(生产 assembleCompactedSession 两次 + JSONL 往返) ──

test('R02:连续两次生产压缩 + JSONL 往返,已摘要的旧摘要 S1 不得回到有效视图', () => {
  const msgs = [user('m0', 100), user('m1', 101), user('m2', 102)];
  const session: Session = baseSession('r02-chain', { messages: msgs });

  // 第一次压缩:cut=1 → 摘要 S1(110),保留 [m1,m2]
  const eff1 = effectiveMessages(session.messages, session.compaction);
  const s1 = assembleCompactedSession(session, eff1, { summaryContent: 'S1', tokensBefore: 100, cutIndex: 1 }, 110);
  assert.deepEqual(
    effectiveMessages(s1.messages, s1.compaction).map((m) => (m as { timestamp: number }).timestamp),
    [110, 101, 102],
    '第一次压缩后有效视图 = [S1,m1,m2]',
  );

  // 第二次压缩:仍 cut=1 → 摘要 S2(120),保留 [m1,m2];物理 [m0,m1,m2,S1,S2]
  const eff2 = effectiveMessages(s1.messages, s1.compaction);
  const s2 = assembleCompactedSession(s1, eff2, { summaryContent: 'S2', tokensBefore: 100, cutIndex: 1 }, 120);

  assert.deepEqual(
    effectiveMessages(s2.messages, s2.compaction).map((m) => (m as { timestamp: number }).timestamp),
    [120, 101, 102],
    '第二次有效视图必须排除已摘要的 S1(实际若含 110 即原缺陷)',
  );

  // JSONL 往返后同一结果
  const parsed = jsonlToSession(sessionToJsonl(s2));
  assert.deepEqual(
    effectiveMessages(parsed.messages, parsed.compaction).map((m) => (m as { timestamp: number }).timestamp),
    [120, 101, 102],
    'JSONL 往返后有效视图必须一致',
  );
});

test('R02:retainedTimestamps 缺省(旧记录)回退物理切片,不炸', () => {
  const messages = [user('m0', 1), user('m1', 2), user('m2', 3), user('SUMMARY', 4)];
  const eff = effectiveMessages(messages, {
    summaryTimestamp: 4,
    tokensBefore: 0,
    compactedAt: 0,
    firstKeptTimestamp: 2,
  });
  assert.deepEqual(eff.map(messageText), ['SUMMARY', 'm1', 'm2'], '旧记录回退行为不变');
});

// ── 补修 R01:clear 后 put 失败 → 事务回滚保旧库,无未处理拒绝 ──────────────

test('R01:clear 后 put 抛错 → 事务 abort,旧库完整且无未处理拒绝', async () => {
  await replaceAllSessions([]);
  await saveSession(baseSession('keep-a'));
  await saveSession(baseSession('keep-b'));

  const proto = IDBObjectStore.prototype;
  const originalPut = proto.put;
  let calls = 0;
  proto.put = function (this: IDBObjectStore, ...args: unknown[]) {
    calls += 1;
    if (calls === 2) throw new Error('injected put failure');
    return (originalPut as (...a: unknown[]) => IDBRequest).apply(this, args);
  } as typeof proto.put;

  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);
  try {
    await assert.rejects(
      replaceAllSessions([baseSession('new-1'), baseSession('new-2')]),
      /injected put failure/,
    );
    await new Promise((r) => setTimeout(r, 10));
    const after = await listSessions();
    assert.deepEqual(after.map((s) => s.id).sort(), ['keep-a', 'keep-b'], '事务失败必须回滚 clear,旧库完整');
    assert.equal(unhandled.length, 0, '不得有未处理的 rejection');
  } finally {
    proto.put = originalPut;
    process.off('unhandledRejection', onUnhandled);
  }
});

// ── 补修 R03:attach 等待 / 补注入等待的取消边界 ─────────────────────────

test('R03:attach 等待期间停止 → 零 Input 派发、零合成动作', async () => {
  const stub = (globalThis as unknown as { browser: any }).browser;
  const saved = {
    get: stub.tabs.get,
    send: stub.tabs.sendMessage,
    attach: stub.debugger.attach,
    detach: stub.debugger.detach,
    cmd: stub.debugger.sendCommand,
  };
  const actionCalls: string[] = [];
  const inputCommands: string[] = [];
  let releaseAttach: (() => void) | null = null;
  const attachGate = new Promise<void>((r) => {
    releaseAttach = r;
  });
  stub.tabs.get = async () => ({ id: 12, url: 'https://x.example/', active: true, windowId: 1 });
  stub.tabs.sendMessage = async (_id: number, msg: { type?: string; action?: string }) => {
    if (msg.type !== PAGE_ACTION_MESSAGE) return undefined;
    actionCalls.push(msg.action ?? '');
    if (msg.action === 'resolve') {
      return {
        ok: true,
        url: 'https://x.example/',
        title: 't',
        element: { role: 'button', name: 'Go', ordinal: 1, tagName: 'BUTTON', preview: 'Go' },
        centerPoint: { x: 10, y: 10 },
      };
    }
    if (msg.action === 'click') return { ok: true, url: 'https://x.example/', title: 't', notes: [] };
    return undefined;
  };
  stub.debugger.attach = async () => {
    await attachGate;
  };
  stub.debugger.detach = async () => {};
  stub.debugger.sendCommand = async (_t: unknown, method: string) => {
    inputCommands.push(method);
    return { data: 'x' };
  };
  setGateHandler(async () => ({ kind: 'confirm', approved: true }));

  const ac = new AbortController();
  try {
    const tool = createClickElementToolDefinition('sess-r03-attach');
    const pending = tool.execute('c1', { locator: { role: 'button', name: 'Go' }, tabId: 12 }, ac.signal);
    // 等它进入 attach 等待(resolve + gate 已过)
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(inputCommands.length, 0, 'attach 完成前不得有任何 Input');
    ac.abort();
    releaseAttach!();
    const res = await pending;
    assert.deepEqual(inputCommands, [], 'attach 等待期间停止 → 零 Input.*');
    assert.ok(!actionCalls.includes('click'), '零合成 click 动作请求');
    assert.equal((res.details as { cancelled?: boolean }).cancelled, true, '结果应为已取消');
  } finally {
    setGateHandler(null);
    Object.assign(stub.tabs, { get: saved.get, sendMessage: saved.send });
    Object.assign(stub.debugger, { attach: saved.attach, detach: saved.detach, sendCommand: saved.cmd });
  }
});

test('R03:补注入等待期间停止 → 不发第二次动作请求', async () => {
  const stub = (globalThis as unknown as { browser: any }).browser;
  const saved = {
    get: stub.tabs.get,
    send: stub.tabs.sendMessage,
    inject: stub.scripting.executeScript,
  };
  const clickCalls: string[] = [];
  let releaseInject: (() => void) | null = null;
  const injectGate = new Promise<void>((r) => {
    releaseInject = r;
  });
  stub.tabs.get = async () => ({ id: 12, url: 'https://x.example/', active: true, windowId: 1 });
  stub.tabs.sendMessage = async (_id: number, msg: { type?: string; action?: string }) => {
    if (msg.type !== PAGE_ACTION_MESSAGE) return undefined;
    if (msg.action === 'resolve') {
      // 无可 CDP 路径(无 centerPoint)→ 走合成
      return {
        ok: true,
        url: 'https://x.example/',
        title: 't',
        element: { role: 'button', name: 'Go', ordinal: 1, tagName: 'BUTTON', preview: 'Go' },
      };
    }
    if (msg.action === 'click') {
      clickCalls.push(msg.action);
      throw new Error('Receiving end does not exist');
    }
    return undefined;
  };
  stub.scripting.executeScript = async () => {
    await injectGate;
    return [];
  };
  setGateHandler(async () => ({ kind: 'confirm', approved: true }));

  const ac = new AbortController();
  try {
    const tool = createClickElementToolDefinition('sess-r03-inject');
    const pending = tool.execute('c1', { locator: { role: 'button', name: 'Go' }, tabId: 12 }, ac.signal);
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(clickCalls.length, 1, '第一次动作已派发(被拒)');
    ac.abort();
    releaseInject!();
    const res = await pending;
    assert.equal(clickCalls.length, 1, '补注入等待期间停止 → 不得发第二次动作');
    assert.equal((res.details as { cancelled?: boolean }).cancelled, true, '结果应为已取消');
  } finally {
    setGateHandler(null);
    Object.assign(stub.tabs, { get: saved.get, sendMessage: saved.send });
    Object.assign(stub.scripting, { executeScript: saved.inject });
  }
});

test('R03:已部分派发不降级合成重发(partial 保持)', async () => {
  const stub = (globalThis as unknown as { browser: any }).browser;
  const saved = {
    get: stub.tabs.get,
    send: stub.tabs.sendMessage,
    attach: stub.debugger.attach,
    detach: stub.debugger.detach,
    cmd: stub.debugger.sendCommand,
  };
  const actionCalls: string[] = [];
  stub.tabs.get = async () => ({ id: 12, url: 'https://x.example/', active: true, windowId: 1 });
  stub.tabs.sendMessage = async (_id: number, msg: { type?: string; action?: string }) => {
    if (msg.type !== PAGE_ACTION_MESSAGE) return undefined;
    actionCalls.push(msg.action ?? '');
    if (msg.action === 'resolve') {
      return {
        ok: true,
        url: 'https://x.example/',
        title: 't',
        element: { role: 'button', name: 'Go', ordinal: 1, tagName: 'BUTTON', preview: 'Go' },
        centerPoint: { x: 10, y: 10 },
      };
    }
    if (msg.action === 'after') return { ok: true, url: 'https://x.example/', title: 't', notes: [] };
    if (msg.action === 'click') return { ok: true, url: 'https://x.example/', title: 't', notes: [] };
    return undefined;
  };
  stub.debugger.attach = async () => {};
  stub.debugger.detach = async () => {};
  // 命令发出后失败:sendCommand 返回 failed → 序列按 partial(绝不降级合成重发)
  stub.debugger.sendCommand = async () => {
    throw new Error('cdp command failed after dispatch');
  };
  setGateHandler(async () => ({ kind: 'confirm', approved: true }));

  try {
    const tool = createClickElementToolDefinition('sess-r03-partial');
    const res = await tool.execute('c1', { locator: { role: 'button', name: 'Go' }, tabId: 12 });
    assert.ok(!actionCalls.includes('click'), 'partial 后绝不发合成 click');
    assert.match(textOf(res), /cdp_partial_dispatch/, '结果必须如实标注 partial 未确认');
  } finally {
    setGateHandler(null);
    Object.assign(stub.tabs, { get: saved.get, sendMessage: saved.send });
    Object.assign(stub.debugger, { attach: saved.attach, detach: saved.detach, sendCommand: saved.cmd });
  }
});
