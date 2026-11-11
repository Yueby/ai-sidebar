/**
 * read_element 新接口回归(真实 execute 接线 + 纯解析):
 * ① mode:'text' 单元素返回可见文本(非 outerHTML);
 * ② all:true 批量分页、逐项边界与真实 links、nextOffset;
 * ③ all:true 与 locator 冲突明确拒绝;
 * ④ ordinal 越界透出明确候选(ordinal_out_of_range),不混 generic 失败。
 */
import './helpers/browser-stub';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createReadElementToolDefinition,
  parseReadElementOptions,
} from '../lib/tools/read-element';

const textOf = (res: { content: unknown }): string =>
  String((res.content as { type: string; text: string }[])[0]?.text ?? '');

/** 全部文本块拼接(单元素可附图说明,不只第一块) */
const allTextOf = (res: { content: unknown }): string =>
  (res.content as { type: string; text?: string }[]).map((c) => c.text ?? '').join('\n');

type Stub = {
  browser: { tabs: { get: unknown; sendMessage: unknown } };
};

const withStub = async <T>(
  handler: (msg: { action?: string; selector?: string; limit?: number; itemOffset?: number }) => unknown,
  run: (tool: ReturnType<typeof createReadElementToolDefinition>) => Promise<T>,
): Promise<T> => {
  const stub = (globalThis as unknown as Stub).browser;
  const originalGet = stub.tabs.get;
  const originalSend = stub.tabs.sendMessage;
  stub.tabs.get = async () => ({ id: 1, url: 'https://x.example/' });
  stub.tabs.sendMessage = async (_id: number, msg: { action?: string; selector?: string; limit?: number; itemOffset?: number }) =>
    handler(msg);
  try {
    return await run(createReadElementToolDefinition([], [], false, new Set([1])));
  } finally {
    stub.tabs.get = originalGet;
    stub.tabs.sendMessage = originalSend;
  }
};

test('parseReadElementOptions:默认 html/all=false/limit=5/itemOffset=0;非法值拒绝', () => {
  assert.deepEqual(parseReadElementOptions({}), { ok: true, options: { mode: 'html', all: false, limit: 5, itemOffset: 0 } });
  assert.deepEqual(parseReadElementOptions({ mode: 'text', all: true, limit: 20, itemOffset: 3 }), {
    ok: true,
    options: { mode: 'text', all: true, limit: 20, itemOffset: 3 },
  });
  for (const bad of [{ mode: 'markdown' }, { all: 'yes' }, { all: true, limit: 21 }, { all: true, limit: 0 }, { all: true, itemOffset: -1 }, { limit: 5 }, { itemOffset: 1 }]) {
    assert.equal(parseReadElementOptions(bad).ok, false, `应被拦下: ${JSON.stringify(bad)}`);
  }
});

test('read_element execute:all:true 与 locator 冲突明确拒绝', async () => {
  const tool = createReadElementToolDefinition([], [], false, new Set([1]));
  const res = await tool.execute('c1', { tabId: 1, all: true, locator: { role: 'button', name: 'ok' } });
  assert.match(textOf(res), /all:true .*requires selector/);
});

test('read_element execute:mode text 单元素返回可见文本', async () => {
  await withStub(
    () => ({ found: true, tagName: 'article', html: '<article>raw</article>', text: 'ARTICLE-ONE-BODY 😀 [子页](./child.html)', textTruncated: false, preview: '', images: [], dpr: 1 }),
    async (tool) => {
      const res = await tool.execute('c1', { tabId: 1, selector: '#article-one', mode: 'text' });
      const text = textOf(res);
      assert.match(text, /visible text/);
      assert.match(text, /ARTICLE-ONE-BODY 😀 \[子页\]\(\.\/child\.html\)/);
      assert.ok(!text.includes('<article>raw</article>'), 'text 模式不得返回 outerHTML');
    },
  );
});

test('read_element execute:all:true 批量返回逐项边界/links/nextOffset', async () => {
  await withStub(
    (msg) => ({
      found: true,
      mode: msg.selector === '.t' ? 'text' : 'html',
      items: [
        { index: 0, tagName: 'article', text: 'A', truncated: false, links: [{ text: '子页', href: './child.html' }] },
        { index: 1, tagName: 'article', text: 'B', truncated: false, links: [] },
      ],
      total: 4,
      itemOffset: 0,
      nextOffset: 2,
      budgetTruncated: false,
    }),
    async (tool) => {
      const res = await tool.execute('c1', { tabId: 1, selector: '.t', all: true, mode: 'text', limit: 2 });
      const text = textOf(res);
      assert.match(text, /items 0-1 of 4/);
      assert.match(text, /--- \[0\] <article> ---/);
      assert.match(text, /- "子页" → \.\/child\.html/);
      assert.match(text, /itemOffset=2/);
    },
  );
});

test('read_element execute:ordinal 越界透出明确候选', async () => {
  await withStub(
    () => ({ error: 'ordinal_out_of_range: only 1 element(s) share this role and name, so the requested ordinal does not exist. Existing candidates: [1] <button> 显示原文. Pass an ordinal in range, or omit ordinal for the first one.' }),
    async (tool) => {
      const res = await tool.execute('c1', { tabId: 1, locator: { role: 'button', name: '显示原文', ordinal: 2 } });
      const text = textOf(res);
      assert.match(text, /ordinal_out_of_range/);
      assert.match(text, /\[1\] <button> 显示原文/);
      assert.ok(!/Failed to read element/.test(text), '不得混入 generic 失败');
    },
  );
});

test('read_element execute:mode text 不附图;默认 html 保留图片行为', async () => {
  const payload = {
    found: true,
    tagName: 'div',
    html: '<div><img src="/e.png"></div>',
    text: 'PLAIN-TEXT',
    textTruncated: false,
    preview: '',
    images: [{ src: '/e.png', alt: '😀', naturalWidth: 1, naturalHeight: 1, rect: { x: 0, y: 0, w: 0, h: 0 } }],
    dpr: 1,
  };
  await withStub(
    () => payload,
    async (tool) => {
      const html = await tool.execute('c1', { tabId: 1, selector: '#x' });
      assert.match(allTextOf(html), /does not support image input/, '默认 html 模式保留图片说明(旧行为)');

      const text = await tool.execute('c2', { tabId: 1, selector: '#x', mode: 'text' });
      const t = allTextOf(text);
      assert.match(t, /PLAIN-TEXT/);
      assert.ok(!/image/i.test(t), `text 模式不得出现任何图片信息: ${t}`);
      assert.ok(!text.content.some((c) => (c as { type: string }).type === 'image'), 'text 模式不得产生 image 块');
    },
  );
});

test('read_element execute:批量最终串受共享预算约束,继续方式不丢', async () => {
  const longLabel = 'L'.repeat(3000);
  const longHref = `https://e.example/${'h'.repeat(3000)}`;
  const items = [0, 1, 2].map((i) => ({
    index: i,
    tagName: 'article',
    text: 'T'.repeat(4000),
    truncated: true,
    links: [{ text: longLabel, href: longHref }],
  }));
  await withStub(
    () => ({ found: true, mode: 'text', items, total: 3, itemOffset: 0, nextOffset: 2, budgetTruncated: true }),
    async (tool) => {
      const res = await tool.execute('c1', { tabId: 1, selector: '.t', all: true, mode: 'text', limit: 5 });
      const t = textOf(res);
      assert.ok(t.length <= 14000, `最终串必须 <=14000,实际 ${t.length}`);
      assert.match(t, /itemOffset=2/, '硬预算截断也不得丢掉继续方式');
    },
  );
});
