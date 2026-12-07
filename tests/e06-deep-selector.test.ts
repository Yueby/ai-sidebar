/**
 * E06 回归:深层后代 selector 不得组合爆炸。
 *
 * 缺陷(原实现,实测):单读也走"全量 querySelectorAll + 逐段跨 shadow 下潜",且中间 scopes
 * 不去重 —— 30 层 div / 6 段后代选择器实测 **768214 次 querySelectorAll、约 13 秒**;
 * 而真正唯一的匹配只有 1 个。
 *
 * 修复契约:
 * ① 单读光 DOM 原生命中即返回(不再做分段扫描);
 * ② 多读每轮 matched 去重 + 丢弃被同轮其它 scope 包含的 scope(祖先 scope 的扫描已覆盖
 *    其后代全部匹配,集合与顺序不变),工作量按匹配数有界;
 * ③ 跨 shadow 边界语义顺序保持(单读/多读一致、无重复、文档序)。
 *
 * 计数器是 querySelectorAll 的真实调用次数(linkedom 原型打点),不是计时压测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { querySelectorAllDeep, querySelectorDeep } from '../lib/deepQuery';
import {
  createHarness,
  resolveAllMessage,
  resolveElementMessage,
  type ContentHarness,
} from './helpers/content-harness';

/** 给 document / Element 的 querySelectorAll 打点(只统计真实调用次数) */
function countQueryCalls(harness: ContentHarness): { read: () => number; restore: () => void } {
  const elProto = Object.getPrototypeOf(harness.document.querySelector('div'));
  const docProto = Object.getPrototypeOf(harness.document);
  const originalEl = elProto.querySelectorAll;
  const originalDoc = docProto.querySelectorAll;
  let calls = 0;
  elProto.querySelectorAll = function (this: unknown, selector: string) {
    calls += 1;
    return originalEl.call(this, selector);
  };
  docProto.querySelectorAll = function (this: unknown, selector: string) {
    calls += 1;
    return originalDoc.call(this, selector);
  };
  return {
    read: () => calls,
    restore: () => {
      elProto.querySelectorAll = originalEl;
      docProto.querySelectorAll = originalDoc;
    },
  };
}

function nestedDivs(depth: number): string {
  let html = '<!doctype html><html><body>';
  for (let i = 0; i < depth; i += 1) html += '<div class="nest">';
  html += '<span id="leaf">LEAF</span>';
  for (let i = 0; i < depth; i += 1) html += '</div>';
  return `${html}</body></html>`;
}

const DEEP_SELECTOR = 'div div div div div div span';

test('E06:单读原生 querySelector 命中即返回(30 层 div / 6 段不做分段扫描)', async () => {
  const h = await createHarness(nestedDivs(30));
  const counter = countQueryCalls(h);
  try {
    const res = await resolveElementMessage(h, DEEP_SELECTOR);
    assert.equal(res?.found, true);
    assert.match(String(res?.html), /LEAF/);
    assert.ok(
      counter.read() <= 5,
      `原生命中后不得再做全量/分段扫描,实际 querySelectorAll 调用 ${counter.read()} 次`,
    );
  } finally {
    counter.restore();
  }
});

test('E06:多读每轮 scope 去重且只展开最大 scope(30 层 div / 6 段工作量有界)', async () => {
  const h = await createHarness(nestedDivs(30));
  const counter = countQueryCalls(h);
  try {
    const res = await resolveAllMessage(h, DEEP_SELECTOR, { mode: 'text', limit: 5 });
    assert.equal(res?.total, 1, '嵌套链只有一个 span 匹配');
    assert.equal(res?.items?.length, 1);
    assert.match(res.items[0].text, /LEAF/);
    const calls = counter.read();
    // 旧实现为组合级(实测 768214 次);修复后每轮 ≤ 原生命中 + 每轮一次子树扫描
    assert.ok(calls <= 60, `多读必须按匹配数有界,实际 querySelectorAll 调用 ${calls} 次`);
  } finally {
    counter.restore();
  }
});

test('E06:跨 shadow 后代选择器单读/多读取同集合且保持顺序(去冗余 scope 不改变语义)', async () => {
  const h = await createHarness('<!doctype html><html><body><div id="host"></div></body></html>');
  const host = h.document.querySelector('#host');
  const sr = host.attachShadow({ mode: 'open' });
  sr.innerHTML = '<section><p class="item">FIRST</p><p class="item">SECOND</p></section>';

  const single = await resolveElementMessage(h, '#host section p');
  assert.equal(single?.found, true);
  assert.match(String(single?.html), /FIRST/);

  const all = await resolveAllMessage(h, '#host section p', { mode: 'text', limit: 5 });
  assert.equal(all?.items?.length, 2, '批量必须与单读一致命中 shadow 内全部匹配');
  assert.match(all.items[0].text, /FIRST/);
  assert.match(all.items[1].text, /SECOND/);
});

test('E06:嵌套 scope 重叠(祖先与后代都匹配)不产生重复项', async () => {
  const h = await createHarness(
    '<!doctype html><html><body>' +
      '<div class="nest"><div class="nest"><p class="item">INNER</p></div></div>' +
      '<div class="nest"><p class="item">SIBLING</p></div>' +
      '</body></html>',
  );
  const all = await resolveAllMessage(h, 'div div p', { mode: 'text', limit: 10 });
  assert.equal(all?.total, 1, '只有内层 div 的后代 p 满足 div div p');
  assert.deepEqual(all.items.map((item: { text: string }) => item.text), ['INNER']);
  const single = await resolveElementMessage(h, 'div div p');
  assert.match(String(single?.html), /INNER/);
});

test('E06:shadow 内嵌套匹配(外层 .item 含内层 .item)批量返回两项且保持分页顺序', async () => {
  const h = await createHarness('<!doctype html><html><body><div id="host"></div></body></html>');
  const host = h.document.querySelector('#host');
  const sr = host.attachShadow({ mode: 'open' });
  sr.innerHTML = '<div class="item">OUT<div class="item">IN</div></div>';

  const all = await resolveAllMessage(h, '#host .item', { mode: 'html', limit: 5 });
  assert.equal(all?.total, 2, '嵌套 item 两项都必须返回(祖先裁剪只能用于中间 scope)');
  assert.deepEqual(
    all.items.map((item: { index: number }) => item.index),
    [0, 1],
    '结果必须按文档序',
  );
  assert.match(all.items[0].text, /OUT/);
  assert.match(all.items[1].text, /IN/);
  assert.ok(!all.items[1].text.includes('OUT'), '第二项是内层 item');

  const single = await resolveElementMessage(h, '#host .item');
  assert.equal(single?.found, true);
  assert.match(String(single?.html), /OUT/, '单读仍取文档序第一项(外层)');
});

test('E06: shadow combinators retain nested child scopes and deduplicate selector groups', async () => {
  const h = await createHarness('<!doctype html><html><body><div id="host"></div></body></html>');
  const root = h.document.querySelector('#host').attachShadow({ mode: 'open' });
  root.innerHTML = '<div><div><div><span>CHILD</span></div></div></div>' +
    '<section><b>START</b><span class="item">ADJACENT</span><em>GAP</em><span class="item">LATER</span></section>';

  const selector = '#host > section > b+.item, b~.item, div > div > span';
  const single = await resolveElementMessage(h, selector);
  assert.match(String(single?.html), /ADJACENT/);
  const all = await resolveAllMessage(h, selector, { mode: 'text', limit: 10 });
  assert.deepEqual(all?.items.map((item: { text: string }) => item.text), ['ADJACENT', 'LATER', 'CHILD']);

  assert.equal(querySelectorDeep('#host > > section'), null);
  assert.deepEqual(querySelectorAllDeep('#host > > section'), []);
});
