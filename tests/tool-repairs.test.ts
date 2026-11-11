/**
 * 阶段 C 页面工具修复回归(R07-R13),真实 content 入口 + 桥接接线。
 *
 * 说明:linkedom 无布局/计算样式/iframe 文档,harness 对 getComputedStyle / getBoundingClientRect /
 * checkVisibility / elementFromPoint / MutationObserver 做最小 mock。这是真实 DOM 树 + 真实 content
 * 代码接线验证,不是 Chrome 实测(CSS/iframe 仍需 Chrome 验收)。
 */
import './helpers/browser-stub';
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createHarness,
  readPageMessage,
  resolveAllMessage,
  resolveElementMessage,
} from './helpers/content-harness';
import {
  PAGE_ACTION_MESSAGE,
  SEARCH_ELEMENT_MESSAGE,
} from '../lib/types';
import { searchElementsInTab } from '../lib/pageContext';
import { createReadPageToolDefinition } from '../lib/tools/read-page';
import { topViewportRect } from '../lib/frameCoords';

const textOf = (res: { content: unknown }): string =>
  String((res.content as { type: string; text: string }[])[0]?.text ?? '');

// ===== R07:CSS 隐藏祖先 / shadow host =====

test('R07:祖先 display:none / opacity:0 时可见文本路径不泄漏;HTML 旧语义保持', async () => {
  const h = await createHarness(
    '<!doctype html><html><body>' +
      '<div id="anc"><p id="target">CSS-HIDDEN-SENTINEL</p></div>' +
      '<div id="shost"></div>' +
      '</body></html>',
  );
  const shost = h.document.querySelector('#shost');
  const sr = shost.attachShadow({ mode: 'open' });
  sr.innerHTML = '<p id="starget">SHADOW-HIDDEN-SENTINEL</p>';
  // 目标自身 display:block,但祖先隐藏(旧实现只看目标自身 → 泄漏)
  h.setComputedStyle((el: { id?: string }) => {
    if (el.id === 'anc') return { display: 'none' };
    if (el.id === 'shost') return { opacity: '0' };
    return {};
  });

  const single = await resolveElementMessage(h, '#target');
  assert.equal(single.text, '', '隐藏祖先下的单元素可见文本必须为空');
  assert.ok(!String(single.text).includes('CSS-HIDDEN-SENTINEL'), '不得泄漏隐藏正文');
  // HTML 读取保持旧语义(本修复只针对可见 text 接口)
  assert.match(String(single.html), /CSS-HIDDEN-SENTINEL/);

  const batch = await resolveAllMessage(h, '#target', { mode: 'text' });
  assert.equal(batch.items.length, 0, '批量可见文本不得包含隐藏项');

  const page = await readPageMessage(h, { root: '#target' });
  assert.ok(!String(page.text).includes('CSS-HIDDEN-SENTINEL'), 'read_page root 不得泄漏隐藏正文');

  // shadow host 隐藏 → shadow 内目标同样不可见(必须穿 shadow 边界查 host)
  const shadowSingle = await resolveElementMessage(h, '#starget');
  assert.equal(shadowSingle.text, '', 'shadow host 隐藏时其内容不可见');
});

// ===== R08:续读源窗口连续 + 展示标记不计源 offset =====

test('R08:read_page 续读 offset 取 marker-free 的 windowEnd(展示标记不计源 offset)', async () => {
  const stub = (globalThis as unknown as {
    browser: { tabs: { get: unknown; sendMessage: unknown } };
  }).browser;
  const originalGet = stub.tabs.get;
  const originalSend = stub.tabs.sendMessage;
  const sourceText = 'A'.repeat(11990);
  const displayText = `${sourceText}\n\n…(内容过长已截断)`;
  stub.tabs.get = async () => ({ id: 1, url: 'https://x.example/' });
  stub.tabs.sendMessage = async () => ({
    title: 'X',
    url: 'https://x.example/',
    text: displayText,
    truncated: true,
    totalLength: 30000,
    windowStart: 0,
    windowEnd: sourceText.length,
  });
  try {
    const tool = createReadPageToolDefinition([{ id: 1, title: 'X', url: 'https://x.example/' } as never]);
    const text = textOf(await tool.execute('c1', { tabId: 1 }));
    assert.match(text, /"offset":11990/, '续读 offset 必须等于 marker-free 的源结束位置');
    assert.ok(
      !text.includes(`"offset":${displayText.length}`),
      '展示用截断标记不得被算进源 offset',
    );
  } finally {
    stub.tabs.get = originalGet;
    stub.tabs.sendMessage = originalSend;
  }
});

// ===== R09:search_element 桥接透传字段(真实 content 应答) =====

test('R09:search_element 桥接透传 href/value/checked/hint/frames 且保留密码过滤', async () => {
  const h = await createHarness(
    '<!doctype html><html><body>' +
      '<a id="lnk" href="/cart">Cart</a>' +
      '<input id="txt" value="hello">' +
      '<input id="chk" type="checkbox" checked aria-label="Agree">' +
      '<input id="pwd" type="password" value="secret" aria-label="Password">' +
      '<iframe id="cross" src="https://other.example/x"></iframe>' +
      '</body></html>',
  );
  const real = await h.dispatch({ type: SEARCH_ELEMENT_MESSAGE, query: undefined, includeHidden: false });
  assert.ok(Array.isArray(real?.elements), `content 应答应含元素清单: ${JSON.stringify(real)}`);
  // linkedom 不把 checked 属性反射到 .checked,显式设上(桥接验证的是字段透传,不是 linkedom 反射)
  h.document.querySelector('#chk').checked = true;
  const real2 = await h.dispatch({ type: SEARCH_ELEMENT_MESSAGE, query: undefined, includeHidden: false });
  // 先钉住 content 侧确实产出了这些字段(否则桥接透传无从谈起)
  assert.ok(real2.elements.some((e: { href?: string }) => e.href === '/cart'));
  assert.ok(real2.elements.some((e: { value?: string }) => e.value === 'hello'));
  assert.ok(real2.elements.some((e: { checked?: boolean }) => e.checked === true));
  assert.ok(Array.isArray(real2.frames) && real2.frames.some((f: string) => /cross-origin/.test(f)));

  // 桥接层消费同一应答(真实 searchElementsInTab,而非 renderer helper)
  const stub = (globalThis as unknown as {
    browser: { tabs: { get: unknown; sendMessage: unknown } };
  }).browser;
  const originalGet = stub.tabs.get;
  const originalSend = stub.tabs.sendMessage;
  stub.tabs.get = async () => ({ id: 1, url: 'https://x.example/' });
  stub.tabs.sendMessage = async () => real2;
  try {
    const result = await searchElementsInTab(1);
    assert.ok(result);
    const link = result.elements.find((e) => e.role === 'link');
    assert.equal(link?.href, '/cart', '链接去向必须在桥接后可达');
    const text = result.elements.find((e) => e.value === 'hello');
    assert.ok(text, '输入框当前值必须在桥接后可达');
    const check = result.elements.find((e) => e.checked === true);
    assert.ok(check, '勾选状态必须在桥接后可达');
    const pwd = result.elements.find((e) => e.inputType === 'password');
    assert.ok(pwd, '密码字段应在清单里(带 type=password)');
    assert.equal(pwd?.value, undefined, '密码字段绝不回传 value');
    assert.ok(result.frames?.some((f) => /cross-origin/.test(f)), 'iframe 说明必须在桥接后可达');
  } finally {
    stub.tabs.get = originalGet;
    stub.tabs.sendMessage = originalSend;
  }
});

// ===== R10:root 续读提示携带 root =====

test('R10:read_page 限定 root 的续读提示必须携带同一 root', async () => {
  const stub = (globalThis as unknown as {
    browser: { tabs: { get: unknown; sendMessage: unknown } };
  }).browser;
  const originalGet = stub.tabs.get;
  const originalSend = stub.tabs.sendMessage;
  stub.tabs.get = async () => ({ id: 1, url: 'https://x.example/' });
  stub.tabs.sendMessage = async () => ({
    title: 'X',
    url: 'https://x.example/',
    text: 'B'.repeat(12000),
    truncated: true,
    totalLength: 30000,
    windowStart: 0,
    windowEnd: 12000,
  });
  try {
    const tool = createReadPageToolDefinition([{ id: 1, title: 'X', url: 'https://x.example/' } as never]);
    const scoped = textOf(await tool.execute('c1', { tabId: 1, root: '#region' }));
    assert.match(scoped, /"root":"#region"/, '续读调用必须携带 root');
    assert.match(scoped, /"offset":12000/);
    const unscoped = textOf(await tool.execute('c2', { tabId: 1 }));
    assert.ok(!unscoped.includes('"root"'), '无 root 时不得注入');
  } finally {
    stub.tabs.get = originalGet;
    stub.tabs.sendMessage = originalSend;
  }
});

// ===== R11:跨 realm 判型 + 所属窗口 setter + iframe 顶层坐标 =====

test('R11:同源 iframe 元素(非本窗口实例)仍可文本输入并成功填充', async () => {
  const h = await createHarness('<!doctype html><html><body><input id="f" value="seed"></body></html>');
  const g = globalThis as unknown as Record<string, unknown>;
  const saved = {
    i: g.HTMLInputElement,
    t: g.HTMLTextAreaElement,
    s: g.HTMLSelectElement,
  };
  // 模拟同源 iframe:元素不属于本窗口构造器 realm(instanceof 全部为 false,localName 仍为 input)
  g.HTMLInputElement = class {};
  g.HTMLTextAreaElement = class {};
  g.HTMLSelectElement = class {};
  try {
    const resolved = await h.dispatch({ type: PAGE_ACTION_MESSAGE, action: 'resolve', selector: '#f' });
    assert.equal(resolved?.ok, true, JSON.stringify(resolved));
    assert.equal(resolved?.canTextInput, true, '跨 realm 的文本输入必须判为可文本输入');

    const filled = await h.dispatch({
      type: PAGE_ACTION_MESSAGE,
      action: 'fill',
      selector: '#f',
      value: 'HELLO',
    });
    assert.equal(filled?.ok, true, `跨 realm 填充不得报 unsupported_element: ${JSON.stringify(filled)}`);
    assert.equal(h.document.querySelector('#f').value, 'HELLO', '值必须真正写入(所属窗口 setter)');
  } finally {
    g.HTMLInputElement = saved.i;
    g.HTMLTextAreaElement = saved.t;
    g.HTMLSelectElement = saved.s;
  }
});

test('R11:iframe 内元素的 CDP 坐标按顶层视口逐层叠加 frame 偏移', () => {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const frame: any = {
    getBoundingClientRect: () => ({ left: 300, top: 200, width: 800, height: 600 }),
    clientLeft: 0,
    clientTop: 0,
    ownerDocument: { defaultView: { frameElement: null } },
  };
  const inner: any = {
    getBoundingClientRect: () => ({ left: 5, top: 7, width: 100, height: 20 }),
    ownerDocument: { defaultView: { frameElement: frame } },
  };

  const rect = topViewportRect(inner);
  assert.deepEqual(rect, { left: 305, top: 207, width: 100, height: 20 }, '必须叠加 frame 偏移');
  // 顶层文档里的元素不加偏移
  const plain: any = {
    getBoundingClientRect: () => ({ left: 12, top: 34, width: 5, height: 6 }),
    ownerDocument: { defaultView: { frameElement: null } },
  };
  assert.deepEqual(topViewportRect(plain), { left: 12, top: 34, width: 5, height: 6 });
});

test('R11:嵌套 iframe 顶层坐标逐层累加边框与多层偏移', () => {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const outerFrame: any = {
    getBoundingClientRect: () => ({ left: 100, top: 50, width: 800, height: 600 }),
    clientLeft: 4,
    clientTop: 6,
    ownerDocument: { defaultView: { frameElement: null } },
  };
  const innerFrame: any = {
    getBoundingClientRect: () => ({ left: 20, top: 30, width: 400, height: 300 }),
    clientLeft: 2,
    clientTop: 3,
    ownerDocument: { defaultView: { frameElement: outerFrame } },
  };
  const el: any = {
    getBoundingClientRect: () => ({ left: 7, top: 9, width: 50, height: 10 }),
    ownerDocument: { defaultView: { frameElement: innerFrame } },
  };
  // 内层边框 (2,3) + 外层边框 (4,6):left = 7 + (20+2) + (100+4) = 133; top = 9 + (30+3) + (50+6) = 98
  assert.deepEqual(
    topViewportRect(el),
    { left: 133, top: 98, width: 50, height: 10 },
    '嵌套 frame 必须逐层累加偏移与边框',
  );
});

test('R11:同源 iframe 文本填充必须走所属窗口原生 setter(fallback 赋值不得蒙混)', async () => {
  /* eslint-disable @typescript-eslint/no-explicit-any */
  const h = await createHarness('<!doctype html><html><body><input id="f" value="seed"></body></html>');
  const input = h.document.querySelector('#f');
  const calls: string[] = [];

  // 伪造“所属窗口”为另一个 realm:其 HTMLInputElement.prototype.value 有记录 setter
  const ownerProto: any = {};
  Object.defineProperty(ownerProto, 'value', {
    configurable: true,
    get(this: any) {
      return this.__ownerValue;
    },
    set(this: any, v: unknown) {
      calls.push(`owner:${String(v)}`);
      this.__ownerValue = v;
    },
  });
  const fakeView = { HTMLInputElement: { prototype: ownerProto } };

  // ownerDocument 用 Proxy:defaultView 指向伪窗口,其余转发真实文档(focus/select 仍可用)
  const realDoc = input.ownerDocument;
  const proxyDoc = new Proxy(realDoc, {
    get(t: any, prop: string | symbol) {
      if (prop === 'defaultView') return fakeView;
      const v = Reflect.get(t, prop, t);
      return typeof v === 'function' ? v.bind(t) : v;
    },
  });
  Object.defineProperty(input, 'ownerDocument', { configurable: true, get: () => proxyDoc });

  // 本窗口 fallback 路径的 setter:记录为 fallback,断言其不被调用
  const localProto = h.window.HTMLInputElement.prototype;
  const localDesc = Object.getOwnPropertyDescriptor(localProto, 'value')!;
  Object.defineProperty(localProto, 'value', {
    configurable: true,
    get: localDesc.get,
    set(this: any, v: unknown) {
      calls.push(`fallback:${String(v)}`);
      localDesc.set!.call(this, v);
    },
  });

  try {
    const filled = await h.dispatch({
      type: PAGE_ACTION_MESSAGE,
      action: 'fill',
      selector: '#f',
      value: 'HELLO',
    });
    assert.equal(filled?.ok, true, `填充应成功: ${JSON.stringify(filled)}`);
    assert.deepEqual(calls, ['owner:HELLO'], '必须且只能走所属窗口原生 setter(fallback 不得蒙混)');
    assert.equal(input.__ownerValue, 'HELLO', '值经所属窗口 setter 写入');
  } finally {
    Object.defineProperty(localProto, 'value', localDesc);
  }
});

// ===== R12:动作失败 reason 不被降级 =====

test('R12:action_failed / no_element_at_point 透传,未知 reason 归为 action_failed', async () => {
  const { performPageAction } = await import('../lib/pageContext');
  const stub = (globalThis as unknown as {
    browser: { tabs: { get: unknown; sendMessage: unknown; update?: unknown } };
  }).browser;
  const originalGet = stub.tabs.get;
  const originalSend = stub.tabs.sendMessage;
  stub.tabs.get = async () => ({ id: 1, url: 'https://x.example/', active: true });
  try {
    for (const reason of ['action_failed', 'no_element_at_point'] as const) {
      stub.tabs.sendMessage = async () => ({ ok: false, url: 'https://x.example/', reason });
      const res = await performPageAction(1, 'click', { locator: { role: 'button', name: 'x' } });
      assert.equal(res?.ok, false);
      assert.equal((res as { reason: string }).reason, reason, `${reason} 不得被降级为 not_found`);
    }
    // 未知 reason → action_failed(而不是误报元素不存在)
    stub.tabs.sendMessage = async () => ({ ok: false, url: 'https://x.example/', reason: 'weird_new_reason' });
    const unknown = await performPageAction(1, 'click', { locator: { role: 'button', name: 'x' } });
    assert.equal((unknown as { reason: string }).reason, 'action_failed', '未知 reason 必须归为 action_failed');
  } finally {
    stub.tabs.get = originalGet;
    stub.tabs.sendMessage = originalSend;
  }
});

// ===== R13:跨 shadow 分段解析单/多一致 =====

test('R13:跨 shadow 后代选择器单读与批量共享分段解析(批量不再零项)', async () => {
  const h = await createHarness('<!doctype html><html><body><div id="host"></div></body></html>');
  const host = h.document.querySelector('#host');
  const sr = host.attachShadow({ mode: 'open' });
  sr.innerHTML = '<p class="item">FIRST</p><p class="item">SECOND</p>';

  const single = await resolveElementMessage(h, '#host p');
  assert.equal(single?.found, true, '单读应命中 shadow 内元素');
  assert.match(String(single?.html), /FIRST/);

  const all = await resolveAllMessage(h, '#host p', { mode: 'text', limit: 5 });
  assert.equal(all?.items?.length, 2, '批量必须与单读一致地解析跨 shadow 选择器');
  assert.match(all.items[0].text, /FIRST/);
  assert.match(all.items[1].text, /SECOND/);

  const page1 = await resolveAllMessage(h, '#host p', { mode: 'text', limit: 1, itemOffset: 0 });
  assert.equal(page1.items.length, 1);
  assert.equal(page1.nextOffset, 1, '分页 nextOffset 指向第一条未返回项');
  const page2 = await resolveAllMessage(h, '#host p', { mode: 'text', limit: 1, itemOffset: 1 });
  assert.equal(page2.items.length, 1);
  assert.equal(page2.nextOffset, null);
});
