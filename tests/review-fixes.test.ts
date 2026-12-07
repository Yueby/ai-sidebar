/**
 * code review 修复回归:
 * - read_element 目标解析:""/null 占位的可选字段不触发互斥拒绝
 * - gate:换 handler 不得作废其它会话已批准的执行票据;模式切换撤销的卡片与"用户拒绝"可区分
 * - agent 队列:已被 loop drain、尚未入转录的排队消息,不会在取消另一条时被重新入队
 */
import './helpers/browser-stub';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createFauxCore, fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import type { Context } from '@earendil-works/pi-ai';
import { parseReadElementTarget } from '../lib/tools/read-element';
import {
  requestGate, setGateHandler, setGatePolicyReader, notifySessionApprovalModeChanged,
  clearSessionGateState, isGateApproved, gateDeniedResult,
  type GateRequest, type GateResponse,
} from '../lib/gate';
import {
  runAgentTurn, setAgentOverrides, setAgentEventSink, sessionAgentFor, disposeAllSessionAgents,
  enqueueSessionSteering, cancelQueuedMessage,
} from '../lib/agent';
import { createUserMessage, messageText } from '../lib/storage';
import type { ProviderConfig, SessionApprovalMode } from '../lib/types';

// ── read_element:占位值 ──

test('parseReadElementTarget:空串/null 占位字段视为未给,真实目标照常解析', () => {
  assert.deepEqual(parseReadElementTarget({ role: 'button', name: 'Save', selector: '' }), {
    kind: 'locator', role: 'button', name: 'Save', ordinal: undefined,
  });
  assert.deepEqual(parseReadElementTarget({ selector: '#x', role: '', name: '', ordinal: null }), {
    kind: 'selector', selector: '#x',
  });
  assert.deepEqual(parseReadElementTarget({ selector: '#x', locator: null }), { kind: 'selector', selector: '#x' });
  assert.deepEqual(parseReadElementTarget({ role: 'link', name: null, ordinal: null }), {
    kind: 'locator', role: 'link', name: '', ordinal: undefined,
  });
  assert.deepEqual(parseReadElementTarget({ locator: { role: 'button', name: 'ok' }, role: '', name: '' }), {
    kind: 'locator', role: 'button', name: 'ok', ordinal: undefined,
  });
});

test('parseReadElementTarget:占位值不放松真正的互斥与缺失校验', () => {
  const errorOf = (args: unknown) => {
    const parsed = parseReadElementTarget(args);
    assert.equal(parsed.kind, 'error', JSON.stringify(args));
    return (parsed as { message: string }).message;
  };
  assert.match(errorOf({ selector: '', role: '', name: '' }), /Invalid selector/);
  assert.match(errorOf({ selector: '#x', role: 'button' }), /exactly one target/);
  assert.match(errorOf({ selector: '#x', ordinal: 2 }), /exactly one target/);
  assert.match(errorOf({ role: '', name: 'Save' }), /role must be a non-empty string/);
});

// ── gate ──

const modes = new Map<string, SessionApprovalMode>();
const req: GateRequest = { kind: 'confirm', toolName: 'click_element', label: 'click', summary: 'click' };
const approve: GateResponse = { kind: 'confirm', approved: true };

test.beforeEach(() => {
  clearSessionGateState();
  modes.clear(); modes.set('A', 'ask'); modes.set('B', 'ask');
  setGatePolicyReader((id) => modes.has(id) ? { mode: modes.get(id)! } : undefined);
});
test.afterEach(() => {
  setGateHandler(null); clearSessionGateState(); setGatePolicyReader(null);
  setAgentOverrides(null); setAgentEventSink(null); disposeAllSessionAgents();
});

test('setGateHandler 换 handler:拒绝待决卡片,但不作废任何会话已批准的执行票据', async () => {
  setGateHandler(async () => approve);
  const approvedB = await requestGate(req, 'B');
  assert.equal(isGateApproved(approvedB), true);
  const ticketSignal = (approvedB as { ticket: { signal: AbortSignal } }).ticket.signal;

  setGateHandler(() => new Promise(() => {})); // 旧卡片的新 handler:永不应答
  const pendingA = requestGate(req, 'A');
  await Promise.resolve();
  setGateHandler(async () => approve); // 再次换 handler

  assert.equal(isGateApproved(await pendingA), false, '待决卡片随旧 handler 一并拒绝');
  assert.equal(ticketSignal.aborted, false, '其它会话已批准、可能正在执行的票据不得被中止');
  assert.equal(isGateApproved(approvedB), true);
});

test('模式切换撤销的卡片带 revoked 标记,工具结果不得读作"用户拒绝"', async () => {
  setGateHandler(() => new Promise(() => {}));
  const pending = requestGate(req, 'A');
  await Promise.resolve();
  modes.set('A', 'full');
  notifySessionApprovalModeChanged('A');
  const res = await pending;
  assert.equal(isGateApproved(res), false);
  assert.equal(res.kind === 'confirm' && res.revoked, true);
  const revoked = gateDeniedResult(res, { tabId: 1 });
  assert.match(revoked.content[0]!.text, /did NOT refuse/);
  assert.equal(revoked.details.denied, true);
  assert.equal(revoked.details.revoked, true);
  assert.equal(revoked.details.tabId, 1);
});

test('用户真实拒绝仍是 "User denied permission"', async () => {
  setGateHandler(async () => ({ kind: 'confirm', approved: false }));
  const res = await requestGate(req, 'A');
  const denied = gateDeniedResult(res);
  assert.match(denied.content[0]!.text, /^User denied permission/);
  assert.equal('revoked' in denied.details, false);
});

// ── agent 队列 ──

const faux = createFauxCore({ tokensPerSecond: 0 });
const PROVIDER: ProviderConfig = {
  id: 'faux-provider', name: 'Faux', api: 'openai-completions', baseUrl: 'https://example.invalid/v1',
  apiKey: 'k', models: [{ id: 'faux-model', displayName: 'Faux', reasoning: false, vision: false }],
};

test('cancelQueuedMessage:已被 drain、尚未入转录的消息不会被重排回队列(不重复发送)', async () => {
  setAgentOverrides({
    resolveModel: () => faux.getModel() as never,
    streamFn: (async (model: never, context: Context) =>
      faux.streamSimple(model as never, context, undefined as never)) as never,
    tools: [],
  });
  const first = createUserMessage('first');
  const a = createUserMessage('queued-A');
  const b = createUserMessage('queued-B');
  let release!: () => void;
  const started = new Promise<void>((resolve) => {
    faux.setResponses([
      async () => { resolve(); await new Promise<void>((r) => { release = r; }); return fauxAssistantMessage('r1'); },
      fauxAssistantMessage('r2'),
      fauxAssistantMessage('r-unexpected'),
    ]);
  });
  let cancelled: boolean | null = null;
  setAgentEventSink((sid, event) => {
    // A 的 message_start:此时 A 已被 loop drain,但 message_end 尚未发生(不在 agent.state.messages)
    if (event.type === 'message_start' && event.message === a && cancelled === null) {
      cancelled = cancelQueuedMessage(sid, b);
    }
  });

  const run = runAgentTurn({
    provider: PROVIDER, modelId: 'faux-model', userMessage: first, thinkingLevel: 'off', sessionId: 'q-drain', history: [],
  });
  await started;
  assert.ok(sessionAgentFor('q-drain'));
  enqueueSessionSteering('q-drain', a);
  enqueueSessionSteering('q-drain', b);
  release();
  const result = await run;

  assert.equal(cancelled, true, 'B 仍在队列里,取消成功');
  const texts = result.messages.map((m) => (m.role === 'user' ? messageText(m) : `[${m.role}]`));
  assert.deepEqual(texts, ['first', '[assistant]', 'queued-A', '[assistant]'], 'A 只发送一次,B 被取消');
});
