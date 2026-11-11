/**
 * E02 回归:排队 follow-up 的工具白名单只授权「本轮真正被注入的那一条」。
 *
 * 原缺陷:prepareNextTurn 每轮 union 全部 pending —— 工具循环里还没消费的消息、
 * one-at-a-time 队列里的第二条,都把它们的 tab 提前开进了 read/execute 白名单。
 * 用真实 pi-agent-core Agent + faux provider 驱动真实 loop(不读私有队列字段)。
 */
import './helpers/browser-stub';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fauxAssistantMessage } from '@earendil-works/pi-ai/providers/faux';
import { Type, createFauxCore } from '@earendil-works/pi-ai';
import type { Context } from '@earendil-works/pi-ai';
import type { AgentTool } from '@earendil-works/pi-agent-core';

import {
  runAgentTurn,
  setAgentOverrides,
  disposeAllSessionAgents,
  enqueueSessionFollowUp,
  cancelQueuedMessage,
} from '../lib/agent';
import { createUserMessage, messageText } from '../lib/storage';
import type { ChatMessage, ProviderConfig } from '../lib/types';

const faux = createFauxCore({ tokensPerSecond: 0 });

const FAKE_PROVIDER: ProviderConfig = {
  id: 'faux-provider',
  name: 'Faux',
  api: 'openai-completions',
  baseUrl: 'https://example.invalid/v1',
  apiKey: 'test-key',
  models: [{ id: 'faux-model', displayName: 'Faux', reasoning: false, vision: false }],
};

const baseOptions = (sessionId: string, userMessage: ChatMessage) => ({
  provider: FAKE_PROVIDER,
  modelId: 'faux-model',
  userMessage: userMessage as never,
  thinkingLevel: 'off' as const,
  sessionId,
});

const toolCallTurn = () =>
  fauxAssistantMessage([{ type: 'toolCall', id: 'call-1', name: 'demo_tool', arguments: {} }]);

/** 输出被 token 上限截断的工具轮:安装版 loop 仍要跑一轮工具修复,尚未 drain follow-up */
const truncatedToolCallTurn = () =>
  fauxAssistantMessage([{ type: 'toolCall', id: 'call-2', name: 'demo_tool', arguments: {} }], {
    stopReason: 'length',
  });

/**
 * 注册 faux + 一个执行期可闸停的工具:工具 execute 挂起 = loop 还没 prepare 下一轮,
 * 测试可在这个窗口里入队/取消 follow-up(真实 loop 时序,不读 Agent 私有队列)。
 */
function installGatedFaux(seen: string[][]): { toolStarted: Promise<void>; releaseTool: () => void } {
  let started: (() => void) | null = null;
  let release: (() => void) | null = null;
  const toolStarted = new Promise<void>((r) => {
    started = r;
  });
  const toolRelease = new Promise<void>((r) => {
    release = r;
  });
  setAgentOverrides({
    resolveModel: () => faux.getModel() as never,
    streamFn: (async (model: never, context: Context) =>
      faux.streamSimple(model as never, context, undefined as never)) as never,
    buildTools: (transcript) => {
      seen.push(transcript.map((m) => messageText(m as ChatMessage)));
      const demo = {
        name: 'demo_tool',
        label: 'demo',
        description: 'demo',
        parameters: Type.Object({}),
        execute: async () => {
          started!();
          await toolRelease;
          return { content: [{ type: 'text', text: 'tool-ok' }], details: {} };
        },
      } as unknown as AgentTool;
      return [demo];
    },
  });
  return { toolStarted, releaseTool: () => release!() };
}

test.afterEach(() => {
  setAgentOverrides(null);
  disposeAllSessionAgents();
});

test('E02:工具循环的 prepare 不授权尚未注入的排队消息(消费轮才授权)', async () => {
  const seen: string[][] = [];
  const { toolStarted, releaseTool } = installGatedFaux(seen);
  faux.setResponses([toolCallTurn(), fauxAssistantMessage('reply-2'), fauxAssistantMessage('reply-3')]);

  const run = runAgentTurn({ ...baseOptions('e02-toolloop', createUserMessage('first')), history: [] });
  await toolStarted;
  enqueueSessionFollowUp('e02-toolloop', createUserMessage('queued-refs'));
  releaseTool();
  await run;

  const toolLoopBuild = seen.findIndex((texts) => texts.some((t) => t.includes('tool-ok')));
  assert.ok(toolLoopBuild >= 0, `工具轮必须有白名单构建(实际:${JSON.stringify(seen)})`);
  assert.ok(
    !seen[toolLoopBuild]!.some((t) => t.includes('queued-refs')),
    `工具循环里未注入的排队消息不得提前授权(实际:${JSON.stringify(seen)})`,
  );
  assert.ok(
    seen.some((texts) => texts.some((t) => t.includes('queued-refs'))),
    `排队消息被消费的那轮必须授权(实际:${JSON.stringify(seen)})`,
  );
});

test('E02:one-at-a-time 队列只授权第一条,第二条等它自己那轮', async () => {
  const seen: string[][] = [];
  const { toolStarted, releaseTool } = installGatedFaux(seen);
  faux.setResponses([toolCallTurn(), fauxAssistantMessage('reply-2'), fauxAssistantMessage('reply-3')]);

  const run = runAgentTurn({ ...baseOptions('e02-oneat', createUserMessage('first')), history: [] });
  await toolStarted;
  enqueueSessionFollowUp('e02-oneat', createUserMessage('q1'));
  enqueueSessionFollowUp('e02-oneat', createUserMessage('q2'));
  releaseTool();
  await run;

  const firstAuth = seen.findIndex((texts) => texts.some((t) => t.includes('q1')));
  assert.ok(firstAuth >= 0, `q1 被消费的那轮必须授权(实际:${JSON.stringify(seen)})`);
  assert.ok(
    !seen[firstAuth]!.some((t) => t.includes('q2')),
    `q2 同轮不得提前授权(实际:${JSON.stringify(seen[firstAuth])})`,
  );
  assert.ok(
    seen.some((texts) => texts.some((t) => t.includes('q2'))),
    `q2 在它自己那轮必须授权(实际:${JSON.stringify(seen)})`,
  );
});

test('E02:取消排队的消息后不再出现在白名单', async () => {
  const seen: string[][] = [];
  const { toolStarted, releaseTool } = installGatedFaux(seen);
  faux.setResponses([toolCallTurn(), fauxAssistantMessage('reply-2')]);

  const run = runAgentTurn({ ...baseOptions('e02-cancel', createUserMessage('first')), history: [] });
  await toolStarted;
  const queued = createUserMessage('cancelled-refs');
  enqueueSessionFollowUp('e02-cancel', queued);
  assert.equal(cancelQueuedMessage('e02-cancel', queued), true, '目标应被取消');
  releaseTool();
  await run;

  assert.ok(
    !seen.some((texts) => texts.some((t) => t.includes('cancelled-refs'))),
    `取消后不得出现在白名单(实际:${JSON.stringify(seen)})`,
  );
});

test('E02:length 截断的工具轮不得提前授权(仍要跑工具修复轮,消费轮才授权)', async () => {
  const seen: string[][] = [];
  const { toolStarted, releaseTool } = installGatedFaux(seen);
  faux.setResponses([
    toolCallTurn(),
    truncatedToolCallTurn(),
    fauxAssistantMessage('reply-2'),
    fauxAssistantMessage('reply-3'),
  ]);

  const run = runAgentTurn({ ...baseOptions('e02-length', createUserMessage('first')), history: [] });
  await toolStarted;
  enqueueSessionFollowUp('e02-length', createUserMessage('queued-refs'));
  releaseTool();
  await run;

  const repairBuild = seen.find((texts) => texts.some((t) => t.includes('was not executed')));
  assert.ok(repairBuild, `必须有截断后的工具修复轮(实际:${JSON.stringify(seen)})`);
  assert.ok(
    !repairBuild!.some((t) => t.includes('queued-refs')),
    `修复轮的 prepare 不得提前授权(实际:${JSON.stringify(repairBuild)})`,
  );
  assert.ok(
    seen.some((texts) => texts.some((t) => t.includes('queued-refs'))),
    `真正 drain 的消费轮必须授权(实际:${JSON.stringify(seen)})`,
  );
});
