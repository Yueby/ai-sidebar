/**
 * E03/E04 回归(CDP 输入原语)。
 *
 * E03:press/down 派发成功后业务 abort 不得截断配对的 release/up —— 那是必要清理,
 *      不是新业务动作;不得重新 attach、不得重发主命令,partial 分类保持不变。
 * E04:首次 attach 成功但立刻取消时,必须留下闲置回收(60s detach),不能永久附加。
 * 用浏览器 API stub + node:test mock timer,不是 Chrome 实测。
 */
import './helpers/browser-stub';
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  cdpLease,
  dispatchTrustedKey,
  dispatchTrustedMouseClick,
  type InputDispatchState,
} from '../lib/cdp';

interface DebuggerStub {
  attachCalls: number[];
  detachCalls: number[];
  commands: { method: string; params: Record<string, unknown> }[];
}

function installDebugger(handlers: {
  attach?: (tabId: number) => void;
  send?: (method: string, params: Record<string, unknown>) => void;
}): { stub: DebuggerStub; restore: () => void } {
  const target = (globalThis as unknown as { browser: { debugger: Record<string, unknown> } }).browser;
  const saved = {
    attach: target.debugger.attach,
    detach: target.debugger.detach,
    sendCommand: target.debugger.sendCommand,
  };
  const stub: DebuggerStub = { attachCalls: [], detachCalls: [], commands: [] };
  target.debugger.attach = async (info: { tabId: number }) => {
    stub.attachCalls.push(info.tabId);
    handlers.attach?.(info.tabId);
  };
  target.debugger.detach = async (info: { tabId: number }) => {
    stub.detachCalls.push(info.tabId);
  };
  target.debugger.sendCommand = async (_info: unknown, method: string, params: Record<string, unknown>) => {
    stub.commands.push({ method, params });
    handlers.send?.(method, params);
    return {};
  };
  return {
    stub,
    restore: () => {
      Object.assign(target.debugger, saved);
    },
  };
}

const mouseTypes = (stub: DebuggerStub): string[] =>
  stub.commands.filter((c) => c.method === 'Input.dispatchMouseEvent').map((c) => String(c.params.type));

const keyTypes = (stub: DebuggerStub): string[] =>
  stub.commands.filter((c) => c.method === 'Input.dispatchKeyEvent').map((c) => String(c.params.type));

test('E03:mousePressed 内 abort 仍恰发一次 mouseReleased(结果 dispatched,不重发 press)', async () => {
  const ac = new AbortController();
  const { stub, restore } = installDebugger({
    send: (_method, params) => {
      if (params.type === 'mousePressed') ac.abort();
    },
  });
  try {
    const state: InputDispatchState = await dispatchTrustedMouseClick(7, 10, 12, cdpLease(), ac.signal);
    assert.equal(state, 'dispatched', 'press+release 都成功 = 已派发');
    assert.deepEqual(mouseTypes(stub), ['mouseMoved', 'mousePressed', 'mouseReleased'], '释放恰一次');
    assert.equal(stub.attachCalls.length, 1, '不得重新 attach');
  } finally {
    restore();
  }
});

test('E03:rawKeyDown 内 abort 仍恰发一次 keyUp(结果 dispatched,不重发 down)', async () => {
  const ac = new AbortController();
  const { stub, restore } = installDebugger({
    send: (_method, params) => {
      if (params.type === 'rawKeyDown') ac.abort();
    },
  });
  try {
    const state = await dispatchTrustedKey(8, 'Enter', 'Enter', 13, 0, cdpLease(), ac.signal);
    assert.equal(state, 'dispatched');
    assert.deepEqual(keyTypes(stub), ['rawKeyDown', 'keyUp'], '抬起恰一次');
    assert.equal(stub.attachCalls.length, 1, '不得重新 attach');
  } finally {
    restore();
  }
});

test('E03:release 失败不降级重发(保持 partial_or_unknown)', async () => {
  const ac = new AbortController();
  const { stub, restore } = installDebugger({
    send: (_method, params) => {
      if (params.type === 'mousePressed') ac.abort();
      if (params.type === 'mouseReleased') throw new Error('release failed');
    },
  });
  try {
    const state = await dispatchTrustedMouseClick(10, 10, 12, cdpLease(), ac.signal);
    assert.equal(state, 'partial_or_unknown', '已按下未确认抬起 = partial');
    assert.deepEqual(mouseTypes(stub), ['mouseMoved', 'mousePressed', 'mouseReleased'], '不重发按下、只尝试一次释放');
  } finally {
    restore();
  }
});

test('E04:首次 attach 后立即取消 → 60s 闲置回收,不永久附加', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const ac = new AbortController();
  const { stub, restore } = installDebugger({
    // attach 成功返回后才取消:连接已建立、命令未发出
    attach: () => ac.abort(),
  });
  try {
    const state = await dispatchTrustedMouseClick(9, 1, 1, cdpLease(), ac.signal);
    assert.equal(state, 'not_dispatched', '未发任何 Input = not_dispatched');
    assert.deepEqual(stub.commands, [], '零命令');
    assert.equal(stub.attachCalls.length, 1, '只 attach 一次');
    assert.ok(!stub.detachCalls.includes(9), '刚取消时还不 detach(不抢其它 lease)');
    t.mock.timers.tick(60_000);
    assert.ok(stub.detachCalls.includes(9), '闲置到期必须 detach,不能永久附加');
  } finally {
    restore();
  }
});
