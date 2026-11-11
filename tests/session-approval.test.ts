import './helpers/browser-stub';
import 'fake-indexeddb/auto';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  requestGate, setGateHandler, setGatePolicyReader, notifySessionApprovalModeChanged,
  clearSessionGateState, flushPendingGates, respondToGate, isGateApproved,
  type GateRequest, type GateResponse,
} from '../lib/gate';
import { createExecuteJsToolDefinition } from '../lib/tools/execute-js';
import { createSaveSkillToolDefinition } from '../lib/tools/save-skill';
import { createClickElementToolDefinition } from '../lib/tools/click-element';
import { createAskUserToolDefinition } from '../lib/tools/ask-user';
import { createOpenPageToolDefinition } from '../lib/tools/open-page';
import { withCdpInputLock } from '../lib/cdp';
import { buildSyncBundle, serializeSyncBundle, parseSyncBlob, decryptSyncBlob } from '../lib/syncPayload';
import { DEFAULT_SETTINGS } from '../lib/providers';
import { sessionToJsonl, jsonlToSession } from '../lib/sessionRecord';
import { sanitizeSessions, createSession } from '../lib/storage';
import { saveSession, listSessions, replaceAllSessions } from '../lib/sessionStore';
import { listSkills } from '../lib/skillStore';
import { PAGE_ACTION_MESSAGE, type Session, type SessionApprovalMode } from '../lib/types';

const modes = new Map<string, SessionApprovalMode>();
const req: GateRequest = { kind: 'confirm', toolName: 'click_element', label: 'click', summary: 'click', grantable: true, grantScope: 'click@1' };
const approve: GateResponse = { kind: 'confirm', approved: true, grant: true };
const deferred = <T>() => { let resolve!: (value: T) => void; const promise = new Promise<T>((r) => { resolve = r; }); return { promise, resolve }; };
const text = (result: any) => result.content[0]?.text ?? '';
const originalTabs = { ...browser.tabs };
const originalDebugger = { ...browser.debugger };
const originalStorageGet = browser.storage.local.get;
const originalStorageSet = browser.storage.local.set;
let scripts = 0;

test.beforeEach(() => {
  clearSessionGateState();
  modes.clear(); modes.set('A', 'ask'); modes.set('B', 'ask');
  setGatePolicyReader((id) => modes.has(id) ? { mode: modes.get(id)! } : undefined);
  scripts = 0;
  browser.scripting.executeScript = (async () => { scripts++; return [{ result: 'ok' }]; }) as never;
});
test.afterEach(() => {
  setGateHandler(null); clearSessionGateState(); setGatePolicyReader(null);
  Object.assign(browser.tabs, originalTabs); Object.assign(browser.debugger, originalDebugger);
  browser.storage.local.get = originalStorageGet; browser.storage.local.set = originalStorageSet;
});

test('Session mode: JSONL + sanitize + actual IDB list preserve full; missing/invalid/new default ask', async () => {
  const session: Session = { id: 'full', title: 'full', messages: [], createdAt: 1000, updatedAt: 2000, approvalMode: 'full' };
  assert.equal(jsonlToSession(sessionToJsonl(session)).approvalMode, 'full');
  assert.equal(sanitizeSessions([session])[0]?.approvalMode, 'full');
  assert.equal(sanitizeSessions([{ ...session, approvalMode: 'invalid' }])[0]?.approvalMode, 'ask');
  const { approvalMode: _, ...legacy } = session;
  assert.equal(jsonlToSession(sessionToJsonl(legacy)).approvalMode, 'ask');
  assert.equal(createSession().approvalMode, 'ask');
  await replaceAllSessions([]); await saveSession(session);
  const restored = await listSessions(); assert.equal(restored[0]?.approvalMode, 'full');
  await replaceAllSessions(restored); assert.equal((await listSessions())[0]?.approvalMode, 'full');
  const bundle = await buildSyncBundle(DEFAULT_SETTINGS, session.id);
  const parsed = await parseSyncBlob(await serializeSyncBundle(bundle));
  assert.equal(parsed.kind, 'bundle');
  if (parsed.kind === 'bundle') assert.equal(sanitizeSessions(parsed.bundle.sessions)[0]?.approvalMode, 'full');
  const encrypted = await serializeSyncBundle(bundle, 'test-password');
  const decrypted = await decryptSyncBlob(encrypted, 'test-password');
  assert.equal(sanitizeSessions(decrypted.sessions)[0]?.approvalMode, 'full');
});

test('full bypasses confirm for real execute_js/save_skill, not ask_user or JS tab validation', async () => {
  modes.set('A', 'full');
  let asks = 0;
  setGateHandler(async (r) => { asks++; assert.equal(r.kind, 'ask'); return { kind: 'ask', answer: 'chosen' }; });
  const js = createExecuteJsToolDefinition([{ id: 1, title: 'page', url: 'https://example.com' }], undefined, 'A');
  assert.match(text(await js.execute('js', { tabId: 1, code: '42' })), /ok/);
  assert.equal(scripts, 1);
  await js.execute('bad-tab', { tabId: 99, code: '42' }); assert.equal(scripts, 1);
  const save = createSaveSkillToolDefinition('A');
  assert.match(text(await save.execute('save', { name: 'approval-test', description: 'testing', content: 'test body' })), /Saved/);
  const guarded = await save.execute('builtin', { name: 'memory', description: 'testing', content: 'overwrite' });
  assert.match(text(guarded), /built-in/);
  assert.equal((await listSkills()).find((s) => s.name === 'approval-test')?.content, 'test body');
  assert.equal(asks, 0);
  assert.match(text(await createAskUserToolDefinition('A').execute('ask', { question: 'choose' })), /chosen/);
  assert.equal(asks, 1);
  assert.deepEqual(await requestGate({ kind: 'ask', question: 'choose' }, 'A'), { kind: 'ask', answer: 'chosen' });
  assert.equal(asks, 2);
});

test('grant is approved+grantable only, session scoped, and not shared A/B', async () => {
  let calls = 0;
  setGateHandler(async () => { calls++; return approve; });
  await requestGate(req, 'A'); await requestGate(req, 'A'); await requestGate(req, 'B');
  assert.equal(calls, 2);
  notifySessionApprovalModeChanged('A');
  setGateHandler(async () => { calls++; return { kind: 'confirm', approved: false, grant: true }; });
  await requestGate(req, 'A'); await requestGate(req, 'A'); assert.equal(calls, 4);
  setGateHandler(async () => { calls++; return approve; });
  const noGrant = { ...req, grantable: false };
  await requestGate(noGrant, 'A'); await requestGate(noGrant, 'A'); assert.equal(calls, 6);
});

test('late approval after flush/abort/handler replacement cannot execute or record grant', async () => {
  for (const cancel of [() => flushPendingGates('A'), (c: AbortController) => c.abort(), () => setGateHandler(null)]) {
    const wait = deferred<GateResponse>();
    const started = deferred<void>();
    setGateHandler(async () => { started.resolve(); return wait.promise; });
    const ctrl = new AbortController();
    const pending = requestGate(req, 'A', ctrl.signal); await started.promise;
    cancel(ctrl); assert.equal(isGateApproved(await pending), false);
    wait.resolve(approve); await Promise.resolve(); await Promise.resolve();
    let calls = 0; setGateHandler(async () => { calls++; return { kind: 'confirm', approved: false }; });
    assert.equal(isGateApproved(await requestGate(req, 'A')), false); assert.equal(calls, 1);
  }
});

test('request IDs prevent old cards settling new request; policy change cancels only same-session confirm', async () => {
  const cards: (GateRequest & { requestId: string })[] = [];
  setGateHandler((r) => { cards.push(r); return new Promise(() => {}); });
  const old = requestGate(req, 'A'); await Promise.resolve();
  const ask = requestGate({ kind: 'ask', question: '?' }, 'A'); await Promise.resolve();
  const other = requestGate(req, 'B'); await Promise.resolve();
  modes.set('A', 'full'); notifySessionApprovalModeChanged('A');
  assert.equal(isGateApproved(await old), false);
  assert.equal(respondToGate(cards[0]!.requestId, approve), false);
  assert.equal(respondToGate(cards[1]!.requestId, { kind: 'ask', answer: 'yes' }), true);
  assert.deepEqual(await ask, { kind: 'ask', answer: 'yes' });
  assert.equal(respondToGate(cards[2]!.requestId, approve), true); assert.ok(isGateApproved(await other));
  modes.set('A', 'ask'); notifySessionApprovalModeChanged('A');
  const fresh = requestGate(req, 'A'); await Promise.resolve();
  assert.notEqual(cards[3]!.requestId, cards[0]!.requestId);
  assert.equal(respondToGate(cards[0]!.requestId, approve), false);
  assert.equal(respondToGate(cards[3]!.requestId, { kind: 'confirm', approved: false }), true); await fresh;
});

test('registered policy reader denies missing session; standalone no-reader retains ask', async () => {
  let calls = 0; setGateHandler(async () => { calls++; return approve; });
  assert.equal(isGateApproved(await requestGate(req, 'missing')), false); assert.equal(calls, 0);
  setGatePolicyReader(null);
  assert.ok(isGateApproved(await requestGate(req, 'standalone'))); assert.equal(calls, 1);
});

test('full approval ticket is revoked on downgrade before real JS dispatch', async () => {
  modes.set('A', 'full');
  const js = createExecuteJsToolDefinition([{ id: 1, title: 'page', url: 'https://example.com' }], undefined, 'A');
  const run = js.execute('js', { tabId: 1, code: '42' });
  modes.set('A', 'ask'); notifySessionApprovalModeChanged('A');
  const result = await run; assert.equal(scripts, 0); assert.match(text(result), /denied|cancelled/i);
});

test('save_skill cannot first write after downgrade during storage read', async () => {
  modes.set('A', 'full');
  const started = deferred<void>(), release = deferred<void>(); let writes = 0;
  browser.storage.local.get = (async (...args: any[]) => { started.resolve(); await release.promise; return originalStorageGet.apply(browser.storage.local, args as never); }) as never;
  browser.storage.local.set = (async () => { writes++; }) as never;
  const run = createSaveSkillToolDefinition('A').execute('skill', { name: 'revoked-test', description: 'testing', content: 'body' });
  await started.promise; modes.set('A', 'ask'); notifySessionApprovalModeChanged('A'); release.resolve();
  assert.match(text(await run), /cancelled|revoked/i); assert.equal(writes, 0);
});

test('page confirm cannot dispatch after downgrade while resolve/attach awaits', async () => {
  for (const stage of ['resolve', 'attach'] as const) {
    modes.set('A', 'full'); notifySessionApprovalModeChanged('A');
    const started = deferred<void>(), release = deferred<void>(); let resolves = 0, commands = 0, actions = 0;
    browser.tabs.get = (async () => ({ id: 42, url: 'https://example.com', active: true })) as never;
    browser.tabs.query = (async () => []) as never;
    browser.tabs.sendMessage = (async (_id: number, msg: any) => {
      if (msg.type !== PAGE_ACTION_MESSAGE) return;
      if (msg.action === 'resolve') {
        resolves++; if (stage === 'resolve' && resolves === 2) { started.resolve(); await release.promise; }
        return { ok: true, url: 'https://example.com', title: 'page', centerPoint: { x: 20, y: 20 }, element: { tagName: 'button', preview: 'OK' } };
      }
      actions++; return { ok: true, url: 'https://example.com', title: 'page' };
    }) as never;
    browser.debugger.attach = (async () => { if (stage === 'attach') { started.resolve(); await release.promise; } }) as never;
    browser.debugger.sendCommand = (async () => { commands++; }) as never;
    const run = createClickElementToolDefinition('A').execute(stage, { tabId: 42, selector: 'button' });
    await started.promise; modes.set('A', 'ask'); notifySessionApprovalModeChanged('A'); release.resolve();
    await run; assert.equal(commands, 0, stage); assert.equal(actions, 0, stage);
  }
});

test('full approval cannot first dispatch after waiting for the CDP input lock', async () => {
  modes.set('A', 'full');
  const locked = deferred<void>(), unlock = deferred<void>(), ready = deferred<void>();
  const blocker = withCdpInputLock(async () => { locked.resolve(); await unlock.promise; });
  await locked.promise;
  let resolves = 0, commands = 0, synthetic = 0;
  browser.tabs.get = (async () => ({ id: 43, url: 'https://example.com', active: true })) as never;
  browser.tabs.query = (async () => []) as never;
  browser.tabs.sendMessage = (async (_id: number, msg: any) => {
    if (msg.action === 'resolve') {
      if (++resolves === 2) ready.resolve();
      return { ok: true, url: 'https://example.com', title: '', centerPoint: { x: 1, y: 1 }, element: {} };
    }
    synthetic++; return { ok: true, url: 'https://example.com', title: '' };
  }) as never;
  browser.debugger.sendCommand = (async () => { commands++; }) as never;
  const run = createClickElementToolDefinition('A').execute('lock', { tabId: 43, selector: 'button' });
  await ready.promise; modes.set('A', 'ask'); notifySessionApprovalModeChanged('A'); unlock.resolve();
  await blocker; await run;
  assert.equal(commands, 0); assert.equal(synthetic, 0);
});

test('downgrade after CDP press still pairs release, without synthetic resend', async () => {
  modes.set('A', 'full');
  const types: string[] = []; let actions = 0;
  browser.tabs.get = (async () => ({ id: 44, url: 'https://example.com', active: true })) as never;
  browser.tabs.query = (async () => []) as never;
  browser.tabs.sendMessage = (async (_id: number, msg: any) => {
    if (msg.action === 'click') actions++;
    return { ok: true, url: 'https://example.com', title: '', centerPoint: { x: 1, y: 1 }, element: {} };
  }) as never;
  browser.debugger.sendCommand = (async (_target: any, _method: string, params: any) => {
    types.push(params.type);
    if (params.type === 'mousePressed') { modes.set('A', 'ask'); notifySessionApprovalModeChanged('A'); }
  }) as never;
  const result = await createClickElementToolDefinition('A').execute('release', { tabId: 44, selector: 'button' });
  assert.deepEqual(types, ['mouseMoved', 'mousePressed', 'mouseReleased']);
  assert.equal(actions, 0); assert.match(text(result), /Clicked/);
});

test('open_page does not create a fallback tab after reuse wait is revoked', async () => {
  modes.set('A', 'full');
  const started = deferred<void>(), release = deferred<void>(); let creates = 0;
  browser.tabs.query = (async () => [{ id: 45, url: 'https://example.com', title: 'page' }]) as never;
  browser.tabs.update = (async () => { started.resolve(); await release.promise; throw new Error('tab closed'); }) as never;
  browser.tabs.create = (async () => { creates++; return {}; }) as never;
  const run = createOpenPageToolDefinition('A').execute('reuse', { url: 'https://example.com' });
  await started.promise; modes.set('A', 'ask'); notifySessionApprovalModeChanged('A'); release.resolve();
  await run; assert.equal(creates, 0);
});

test('downgrade while reinjecting content does not dispatch a retried page action', async () => {
  modes.set('A', 'full');
  const started = deferred<void>(), release = deferred<void>(); let attempts = 0;
  browser.tabs.get = (async () => ({ id: 46, url: 'https://example.com', active: true })) as never;
  browser.tabs.query = (async () => []) as never;
  browser.tabs.sendMessage = (async (_id: number, msg: any) => {
    if (msg.action === 'resolve') return { ok: true, url: 'https://example.com', title: '', element: {} };
    attempts++; throw new Error('Receiving end does not exist');
  }) as never;
  browser.scripting.executeScript = (async () => { started.resolve(); await release.promise; return []; }) as never;
  const run = createClickElementToolDefinition('A').execute('inject', { tabId: 46, selector: 'button' });
  await started.promise; modes.set('A', 'ask'); notifySessionApprovalModeChanged('A'); release.resolve();
  await run; assert.equal(attempts, 1, 'Only the failed no-receiver request was attempted, never a new action after revocation');
});

test('ask_user abort cancels its own request; full mode never supplies an answer', async () => {
  modes.set('A', 'full');
  const started = deferred<void>();
  setGateHandler(() => { started.resolve(); return new Promise(() => {}); });
  const controller = new AbortController();
  const run = createAskUserToolDefinition('A').execute('ask', { question: 'choose' }, controller.signal);
  await started.promise; controller.abort();
  assert.match(text(await run), /dismissed/);
});
