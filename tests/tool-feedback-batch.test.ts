/**
 * 本批工具反馈回归(真实 execute 路径 + 渲染):
 * ① ordinal 越界 → ordinal_out_of_range(候选列表),不再报 ambiguous (1 match);
 * ② read_page text 模式把 root 转发到 content,并在 root 未命中时返回明确错误、不静默读整页。
 */
import './helpers/browser-stub';
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderActionFailure } from '../lib/tools/page-action-shared';
import { createReadPageToolDefinition } from '../lib/tools/read-page';

const textOf = (res: { content: unknown }): string =>
  String((res.content as { type: string; text: string }[])[0]?.text ?? '');

test('renderActionFailure:ordinal 越界独立错误 + 候选列表(不再 ambiguous 1 match)', () => {
  const text = renderActionFailure(7, {
    ok: false,
    url: 'https://x.example/',
    reason: 'out_of_range',
    matches: [{ ordinal: 1, tagName: 'button', preview: '显示原文' }],
  });
  assert.match(text, /ordinal_out_of_range/);
  assert.match(text, /only 1 element/);
  assert.match(text, /Existing candidates:/);
  assert.match(text, /- \[1\] <button> 显示原文/);
  assert.ok(!/ambiguous_locator/.test(text), '越界不得再报 ambiguous');
});

test('read_page:root 转发到 content(text 模式),命中时正常读取', async () => {
  const stub = (globalThis as unknown as {
    browser: { tabs: { get: unknown; sendMessage: unknown } };
  }).browser;
  const originalGet = stub.tabs.get;
  const originalSend = stub.tabs.sendMessage;
  let seenRoot: unknown = 'unset';
  stub.tabs.get = async () => ({ id: 1, url: 'https://x.example/' });
  stub.tabs.sendMessage = async (_id: number, msg: { root?: unknown }) => {
    seenRoot = msg.root;
    return {
      title: 'X',
      url: 'https://x.example/',
      text: 'ARTICLE-ONE-BODY',
      truncated: false,
      totalLength: 16,
      windowStart: 0,
    };
  };
  try {
    const tool = createReadPageToolDefinition([{ id: 1, title: 'X', url: 'https://x.example/' } as never]);
    const res = await tool.execute('c1', { tabId: 1, root: '#article-one' });
    assert.equal(seenRoot, '#article-one', 'root 必须随 text 请求转发到 content');
    assert.match(textOf(res), /ARTICLE-ONE-BODY/);
  } finally {
    stub.tabs.get = originalGet;
    stub.tabs.sendMessage = originalSend;
  }
});

test('read_page:显式 root 未命中 → 明确错误,不静默退回整页', async () => {
  const stub = (globalThis as unknown as {
    browser: { tabs: { get: unknown; sendMessage: unknown } };
  }).browser;
  const originalGet = stub.tabs.get;
  const originalSend = stub.tabs.sendMessage;
  stub.tabs.get = async () => ({ id: 1, url: 'https://x.example/' });
  stub.tabs.sendMessage = async (_id: number, msg: { root?: unknown }) => ({
    title: 'X',
    url: 'https://x.example/',
    text: '',
    error: `No element matches root selector ${JSON.stringify(msg.root)} in this tab. Pass a valid CSS selector, or omit root to read the whole page.`,
  });
  try {
    const tool = createReadPageToolDefinition([{ id: 1, title: 'X', url: 'https://x.example/' } as never]);
    const res = await tool.execute('c1', { tabId: 1, root: '#nope' });
    const text = textOf(res);
    assert.match(text, /read_page_failed/);
    assert.match(text, /No element matches root selector "#nope"/);
  } finally {
    stub.tabs.get = originalGet;
    stub.tabs.sendMessage = originalSend;
  }
});
