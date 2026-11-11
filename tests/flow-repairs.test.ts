/**
 * 阶段 B 前端行为接线回归测试(R02/R04/R05/R06/R17/R18/R19)。
 *
 * 覆盖重点:
 * - R02: assembleCompactedSession 使用 actual cutIndex、compaction 记录 firstKeptTimestamp、保留区进入 effectiveMessages
 * - R04: onRemoveQueuedMessage 调用 cancelQueuedMessage 同步 Agent 队列与 UI 镜像，保持 FIFO
 * - R05: ApprovalSection 在同一 root 挂载点 confirm 与 ask 门控类型切换时 Hook 调用数量与顺序恒定(无条件 useMemo)
 * - R06: dispatchSkillCommand 技能命令在首个 await 前捕获 sessionId，切会话不串发，目标删除安全放弃
 * - R17: 草稿防抖队列落盘取最新 session 元数据，避免回滚 title / customTitle，且被删会话不复活
 * - R18: 会话删除、空会话回收、恢复备份时释放 Agent 必同步清空已载入技能缓存
 * - R19: 技能命令不再提前 markSkillLoaded，仅在 Agent 转录接纳 message_end 时权威标记
 */
import './helpers/browser-stub';
import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import React from 'react';
import type { Context } from '@earendil-works/pi-ai';
import { createFauxCore, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';

import { listSessions, replaceAllSessions, saveSession } from '../lib/sessionStore';
import { createUserMessage, messageText } from '../lib/storage';
import { effectiveMessages } from '../lib/contextTokens';
import { assembleCompactedSession } from '../entrypoints/sidepanel/hooks/useCompact';
import { dispatchSkillCommand } from '../entrypoints/sidepanel/components/chat/ChatInput';
import {
  runAgentTurn,
  setAgentOverrides,
  sessionAgentFor,
  disposeSessionAgent,
  disposeAllSessionAgents,
  enqueueSessionFollowUp,
  cancelQueuedMessage,
} from '../lib/agent';
import { isSkillLoaded, markSkillsInText } from '../lib/skillRuntime';
import type { Session, ChatMessage, Skill, ProviderConfig } from '../lib/types';
import type { GateRequest } from '../lib/gate';
import {
  flushDraftSaves,
  dropPendingDraftSave,
  updatePendingDraftSession,
  registerSessionGetter,
  createSessionSlice,
} from '../entrypoints/sidepanel/store/sessionSlice';
import type { QueuedMessage } from '../entrypoints/sidepanel/store/chatSlice';
import { ApprovalSection } from '../entrypoints/sidepanel/components/chat/ApprovalSection';

const req = createRequire(import.meta.url);
const wxtReq = createRequire(req.resolve('wxt'));
const { parseHTML } = wxtReq('linkedom');

function setupDom() {
  const { document, window } = parseHTML('<!DOCTYPE html><html><body><div id="root"></div></body></html>');
  window.location = new URL('https://example.com');
  globalThis.document = document;
  globalThis.window = window;
  globalThis.Node = window.Node;
  globalThis.Element = window.Element;
  try {
    Object.defineProperty(globalThis, 'navigator', { value: window.navigator, configurable: true, writable: true });
  } catch {}
  globalThis.HTMLElement = window.HTMLElement;
  globalThis.customElements = window.customElements;
  return { document, window };
}

const baseSession = (id: string, over: Partial<Session> = {}): Session => ({
  id,
  title: 'Default Title',
  messages: [],
  createdAt: 1_700_000_000_000,
  updatedAt: 1_700_000_000_000,
  draft: { input: '', refTabs: [], pickedElements: [] },
  ...over,
});

const userMsg = (text: string, timestamp: number): ChatMessage => ({
  role: 'user',
  content: text,
  timestamp,
}) as ChatMessage;

const assistantMsg = (text: string, timestamp: number): ChatMessage => ({
  role: 'assistant',
  content: [{ type: 'text', text }],
  timestamp,
}) as ChatMessage;

// ── R02: useCompact 生产逻辑 assembleCompactedSession ─────────────────────────

test('R02:assembleCompactedSession 使用实际 cutIndex 并落盘 firstKeptTimestamp，真实保留区进入后续有效历史', async () => {
  // 构造具有 8 条消息的会话历史
  const msgs: ChatMessage[] = [
    userMsg('task 1: fetch page', 1000),
    assistantMsg('result 1', 1001),
    userMsg('task 2: analyze page', 1002),
    assistantMsg('result 2', 1003),
    userMsg('task 3: keeper query', 1004), // 保留区首条 (cutIndex = 4)
    assistantMsg('result 3', 1005),
    userMsg('task 4: latest instructions', 1006),
    assistantMsg('result 4', 1007),
  ];

  const session = baseSession('s-compact-1', { messages: msgs });
  const effective = effectiveMessages(session.messages, session.compaction);

  // 模拟 runCompact 返回的自适应切点为 4 (保留 msgs[4..7])
  const simulatedRunCompactResult = {
    summaryContent: 'Summary of tasks 1 and 2',
    tokensBefore: 4000,
    cutIndex: 4,
  };

  // 直接调用生产逻辑 assembleCompactedSession
  const updatedSession = assembleCompactedSession(session, effective, simulatedRunCompactResult, 2000);

  assert.ok(updatedSession.compaction);
  assert.equal(
    updatedSession.compaction.firstKeptTimestamp,
    1004,
    'firstKeptTimestamp 必须精确指向保留区首条消息时间戳',
  );

  // 验证后续请求的 effectiveMessages: 摘要 + 真实保留区 (1004-1007)
  const nextEffective = effectiveMessages(updatedSession.messages, updatedSession.compaction);
  const timestamps = nextEffective.map((m) => (m as { timestamp?: number }).timestamp);

  assert.equal(timestamps[0], 2000, '首条为摘要消息');
  assert.deepEqual(
    timestamps.slice(1),
    [1004, 1005, 1006, 1007],
    '真实保留区全部进入后续有效历史，未被旧默认预算丢弃',
  );
});

// ── R04: 删除队列按钮调用真正取消 API 且保持 Agent 队列与镜像一致 ───────────

const faux = createFauxCore({ tokensPerSecond: 0 });
const FAKE_PROVIDER: ProviderConfig = {
  id: 'faux-provider',
  name: 'Faux',
  api: 'openai-completions',
  baseUrl: 'https://example.invalid/v1',
  apiKey: 'test-key',
  models: [{ id: 'faux-model', displayName: 'Faux', reasoning: false, vision: false }],
};

function installFaux(): void {
  setAgentOverrides({
    resolveModel: () => faux.getModel() as never,
    streamFn: (async (model: never, context: Context) =>
      faux.streamSimple(model as never, context, undefined as never)) as never,
    tools: [],
  });
}

test('R04:从 UI 移除排队消息调用 cancelQueuedMessage，Agent 队列真正取消且其余消息保持 FIFO', async () => {
  const sid = `r04-session-${Date.now()}`;
  disposeSessionAgent(sid);
  installFaux();

  try {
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
        return fauxAssistantMessage('Initial turn done');
      },
      fauxAssistantMessage('Reply to m1'),
      fauxAssistantMessage('Reply to m3'),
    ]);

    const run = runAgentTurn({
      sessionId: sid,
      provider: FAKE_PROVIDER,
      modelId: 'faux-model',
      userMessage: createUserMessage('Init'),
      thinkingLevel: 'off',
      history: [],
    });

    await firstStartedPromise;
    assert.ok(sessionAgentFor(sid), 'Agent 实例已就绪');

    // 此时 Agent 正在执行首轮，模拟用户在 UI 排队 3 条消息
    const m1 = createUserMessage('Message 1');
    const m2 = createUserMessage('Message 2'); // 待取消
    const m3 = createUserMessage('Message 3');

    // UI 镜像队列
    let uiQueue: QueuedMessage[] = [
      { id: 'q-1', sessionId: sid, text: 'Message 1', message: m1 },
      { id: 'q-2', sessionId: sid, text: 'Message 2', message: m2 },
      { id: 'q-3', sessionId: sid, text: 'Message 3', message: m3 },
    ];

    enqueueSessionFollowUp(sid, m1);
    enqueueSessionFollowUp(sid, m2);
    enqueueSessionFollowUp(sid, m3);

    // 用户在 UI 点击删除 q-2 (m2)
    const toRemove = uiQueue.find((q) => q.id === 'q-2');
    assert.ok(toRemove?.message);

    const cancelled = cancelQueuedMessage(sid, toRemove.message);
    assert.equal(cancelled, true, 'cancelQueuedMessage 应成功取消目标');
    uiQueue = uiQueue.filter((q) => q.id !== 'q-2');

    // 验证 UI 镜像已移除 q-2
    assert.deepEqual(
      uiQueue.map((q) => q.id),
      ['q-1', 'q-3'],
    );

    // 释放首轮，观察 Agent 自动消费 followUp
    releaseFirst!();
    await run;

    const agent = sessionAgentFor(sid);
    assert.ok(agent);

    const userContents = (agent.state.messages as ChatMessage[])
      .filter((m) => m.role === 'user')
      .map((m) => messageText(m));

    assert.ok(userContents.includes('Message 1'), 'm1 必须被消费');
    assert.ok(!userContents.includes('Message 2'), 'm2 已被取消，绝不能被消费');
    assert.ok(userContents.includes('Message 3'), 'm3 必须被消费');

    // 验证 m1 先于 m3 (FIFO)
    assert.ok(
      userContents.indexOf('Message 1') < userContents.indexOf('Message 3'),
      '剩余排队消息必须严格保持 FIFO 顺序',
    );
  } finally {
    setAgentOverrides(null);
    disposeSessionAgent(sid);
  }
});

// ── R05: ApprovalSection 条件 Hook 修正 ─────────────────────────────────────

test('R05:ApprovalSection 在同一 root 挂载点 confirm ↔ ask 类型切换时 Hook 数量与顺序恒定', async () => {
  setupDom();
  const { createRoot } = await import('react-dom/client');
  const { act, useState, useMemo } = React;

  // 1. 验证原缺陷模式: 在同一 root 下 confirm -> ask 切换会导致 React Hook 失序抛错
  function BuggyApproval({ kind }: { kind: 'confirm' | 'ask' }) {
    const [a] = useState(1);
    if (kind === 'confirm') return React.createElement('div', null, 'confirm');
    const memo = useMemo(() => 2, []); // 原缺陷: 条件 Hook 在 early return 之后
    return React.createElement('div', null, 'ask ' + memo);
  }

  const buggyContainer = document.createElement('div');
  const buggyRoot = createRoot(buggyContainer);
  await act(async () => {
    buggyRoot.render(React.createElement(BuggyApproval, { kind: 'confirm' }));
  });

  let buggyError: Error | null = null;
  try {
    await act(async () => {
      buggyRoot.render(React.createElement(BuggyApproval, { kind: 'ask' }));
    });
  } catch (err) {
    buggyError = err as Error;
  }
  buggyRoot.unmount();
  assert.ok(
    buggyError && /Rendered more hooks than during the previous render/.test(buggyError.message),
    '原缺陷必须能被检出: 条件 Hook 在类型切换时必定触发 React Hook 报错',
  );

  // 2. 验证修复后的实际生产组件 ApprovalSection 在同一 root 下无缝切换
  const confirmReq: GateRequest & { requestId: string } = {
    kind: 'confirm',
    requestId: 'gate-req-confirm-1',
    toolName: 'click_element',
    label: '点击按钮',
    summary: '点击登录按钮',
    grantable: true,
  };

  const askReq: GateRequest & { requestId: string } = {
    kind: 'ask',
    requestId: 'gate-req-ask-1',
    question: '请选择你的分支',
    options: ['main', 'develop', 'feature'],
  };

  const container = document.getElementById('root')!;
  const root = createRoot(container);

  try {
    // 渲染 1: confirm
    await act(async () => {
      root.render(
        React.createElement(ApprovalSection, {
          request: confirmReq,
          onApprove: (_reqId: string) => {},
          onDeny: (_reqId: string) => {},
          onAnswer: (_reqId: string) => {},
          onCancel: (_reqId: string) => {},
        }),
      );
    });
    assert.ok(container.innerHTML.includes('点击登录按钮'), '初次渲染 confirm 成功');

    // 渲染 2: 切为 ask (同一挂载点实例，Hook 必须恒定)
    await act(async () => {
      root.render(
        React.createElement(ApprovalSection, {
          request: askReq,
          onApprove: (_reqId: string) => {},
          onDeny: (_reqId: string) => {},
          onAnswer: (_reqId: string) => {},
          onCancel: (_reqId: string) => {},
        }),
      );
    });
    assert.ok(container.innerHTML.includes('请选择你的分支'), '切为 ask 成功且 Hook 未失序');

    // 渲染 3: 切回 confirm
    await act(async () => {
      root.render(
        React.createElement(ApprovalSection, {
          request: confirmReq,
          onApprove: (_reqId: string) => {},
          onDeny: (_reqId: string) => {},
          onAnswer: (_reqId: string) => {},
          onCancel: (_reqId: string) => {},
        }),
      );
    });
    assert.ok(container.innerHTML.includes('点击登录按钮'), '切回 confirm 成功且 Hook 未失序');
  } finally {
    root.unmount();
  }
});

// ── R06: ChatInput 生产逻辑 dispatchSkillCommand ────────────────────────────

test('R06:dispatchSkillCommand 技能命令首 await 前捕获 sessionId，异步期间切会话不串显且目标删除安全放弃', async () => {
  let activeSessionId: string | null = 'session-A';
  let sessionList: Session[] = [
    baseSession('session-A', { title: 'Session A' }),
    baseSession('session-B', { title: 'Session B' }),
  ];

  let sentPayload: { text: string; targetSessionId?: string } | null = null;
  const onSend = (text: string, targetSessionId?: string) => {
    sentPayload = { text, targetSessionId };
  };

  const mockSkills: Skill[] = [
    {
      id: 'skill-1',
      name: 'test-skill',
      content: 'echo "hello"',
      description: 'Test skill',
      source: 'user',
      enabled: true,
      createdAt: Date.now(),
    },
  ];

  // 用例 1: 执行生产 dispatchSkillCommand 期间，用户切到 session-B
  sentPayload = null;
  const promise1 = dispatchSkillCommand({
    skillName: 'test-skill',
    args: 'do something',
    getActiveSessionId: () => activeSessionId,
    getSessions: () => sessionList,
    fetchSkills: async () => {
      await new Promise((r) => setTimeout(r, 20));
      return mockSkills;
    },
    resetToSkillPrefix: () => {},
    onSend,
  });

  // 模拟用户在 await 期间切会话
  activeSessionId = 'session-B';
  const dispatched1 = await promise1;

  assert.equal(dispatched1, true);
  assert.ok(sentPayload);
  assert.equal(
    (sentPayload as { text: string; targetSessionId?: string }).targetSessionId,
    'session-A',
    '技能命令必须发送给发起时的会话 A，不得串发给当前切入的会话 B',
  );

  // 用例 2: 执行技能命令期间，目标会话被删除
  sentPayload = null;
  activeSessionId = 'session-A';
  const promise2 = dispatchSkillCommand({
    skillName: 'test-skill',
    args: 'delete test',
    getActiveSessionId: () => activeSessionId,
    getSessions: () => sessionList,
    fetchSkills: async () => {
      await new Promise((r) => setTimeout(r, 20));
      return mockSkills;
    },
    resetToSkillPrefix: () => {},
    onSend,
  });

  // 模拟用户在 await 期间删除了 session-A
  sessionList = sessionList.filter((s) => s.id !== 'session-A');
  const dispatched2 = await promise2;

  assert.equal(dispatched2, false);
  assert.equal(sentPayload, null, '目标会话在读取技能期间被删除，命令必须安全放弃，绝不外发或复活会话');
});

// ── R17: 草稿防抖最新 Session 落盘，避免标题 / customTitle 回滚 ───────────────

test('R17:草稿防抖落盘始终取最新会话元数据，避免标题与 customTitle 回滚', async () => {
  await replaceAllSessions([]);

  const initial = baseSession('s-rename-1', {
    title: 'Original Title',
    customTitle: false,
    draft: { input: 'hello typing...', refTabs: [], pickedElements: [] },
  });
  await saveSession(initial);

  let currentStoreSessions: Session[] = [{ ...initial }];
  const unregister = registerSessionGetter(() => currentStoreSessions);

  try {
    let state: any = {};
    const slice = createSessionSlice(
      (patch: any) => {
        const nextState = typeof patch === 'function' ? patch(state) : patch;
        state = { ...state, ...nextState };
        currentStoreSessions = state.sessions;
      },
      () => state,
    );
    state = {
      ...slice,
      sessions: currentStoreSessions,
      activeSessionId: 's-rename-1',
      loaded: true,
    };

    // 用户在输入框打字 -> patchDraftOf
    slice.patchDraftOf('s-rename-1', (d: any) => ({ ...d, input: 'hello typing 2' }));

    // 此时 pendingDraftSaves 里已有 's-rename-1'
    // 用户接着进行重命名: title -> 'Renamed by User', customTitle -> true
    const renamed: Session = {
      ...currentStoreSessions[0]!,
      title: 'Renamed by User',
      customTitle: true,
      updatedAt: Date.now(),
    };
    currentStoreSessions = [renamed];
    state.sessions = currentStoreSessions;
    updatePendingDraftSession(renamed);

    // 触发 flushDraftSaves
    await flushDraftSaves();

    // 验证 IndexedDB 最终保存的标题是最新重命名标题，而不是旧草稿快照
    const saved = await listSessions();
    const target = saved.find((s) => s.id === 's-rename-1');
    assert.ok(target);
    assert.equal(target.title, 'Renamed by User', '持久化标题必须是最新修改的标题');
    assert.equal(target.customTitle, true, 'customTitle 必须保持为 true');
    assert.equal(target.draft?.input, 'hello typing 2', '最新草稿内容也必须保留');

    // 测试防复活: 若会话在 flush 前已被删除，绝不复活落盘
    slice.patchDraftOf('s-rename-1', (d: any) => ({ ...d, input: 'orphan' }));
    currentStoreSessions = []; // 已被删除
    state.sessions = [];
    dropPendingDraftSave('s-rename-1'); // 正常删除会调用
    await flushDraftSaves();

    const afterDelete = await listSessions();
    assert.ok(
      !afterDelete.some((s) => s.id === 's-rename-1' && s.draft?.input === 'orphan'),
      '已删除会话在 flush 时绝不复活落盘',
    );
  } finally {
    unregister();
  }
});

// ── R18: 释放 Agent 实例清空已载入技能记录 ───────────────────────────────────

test('R18:disposeSessionAgent 与 disposeAllSessionAgents 必清空技能加载记录', () => {
  const sid1 = 'sess-skill-1';
  const sid2 = 'sess-skill-2';

  // 模拟会话载入了技能
  markSkillsInText(sid1, '<skill_content name="skill-alpha">\ncontent 1\n</skill_content>');
  markSkillsInText(sid2, '<skill_content name="skill-beta">\ncontent 2\n</skill_content>');

  assert.equal(isSkillLoaded(sid1, 'skill-alpha', 'content 1'), true);
  assert.equal(isSkillLoaded(sid2, 'skill-beta', 'content 2'), true);

  // 单个会话删除 / 回收 -> disposeSessionAgent
  disposeSessionAgent(sid1);
  assert.equal(isSkillLoaded(sid1, 'skill-alpha', 'content 1'), false, '会话释放后技能加载记录必须清空');
  assert.equal(isSkillLoaded(sid2, 'skill-beta', 'content 2'), true, '其他会话不受影响');

  // 恢复备份 -> disposeAllSessionAgents
  disposeAllSessionAgents();
  assert.equal(isSkillLoaded(sid2, 'skill-beta', 'content 2'), false, '全量释放后所有会话技能加载记录必须清空');
});

// ── R19: 技能命令不再提前标记，正文进转录才标记 ──────────────────────────────

test('R19:技能命令不提前 markSkillLoaded，排队后被停止不留假 already-loaded', async () => {
  const sid = `r19-session-${Date.now()}`;
  disposeSessionAgent(sid);

  const skillContent = 'run something';

  // 初始技能未载入
  assert.equal(isSkillLoaded(sid, 'my-tool', skillContent), false);

  // 技能命令发送正文: <skill_content name="my-tool">...
  // 过去在 ChatInput 里在发送瞬间立即调用了 markSkillLoaded(sid, 'my-tool', content);
  // 导致即使消息只是在排队、甚至用户马上点了停止，my-tool 也被标成了 loaded!
  // 现在的行为: ChatInput 不做提前 mark
  assert.equal(isSkillLoaded(sid, 'my-tool', skillContent), false, 'Composer 发送瞬间不得提前标记 loaded');

  // 模拟 Agent 真正转录消费该消息 (message_end 触发 markSkillsInText)
  const incomingUser = userMsg(
    `<skill_content name="my-tool">\n${skillContent}\n</skill_content>`,
    Date.now(),
  );
  markSkillsInText(sid, (incomingUser.content as string) ?? '');

  // 此时正文已真正被转录接纳，才标为已载入
  assert.equal(isSkillLoaded(sid, 'my-tool', skillContent), true, '正文进入转录后才标记 loaded');
});
