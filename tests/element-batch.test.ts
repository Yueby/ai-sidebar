/**
 * 批量序列化/预算共享 formatter 纯逻辑回归(与 content 选择、工具渲染同一份)。
 * 契约:预算覆盖正文+links+包装+提示;长链接裁剪留痕;放不下的条目由 nextOffset 接管;
 * 硬预算截断不得丢掉继续方式。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  BATCH_TEXT_TOTAL_LIMIT,
  clampBatchLinks,
  formatBatchItem,
  formatBatchOutput,
  selectBatchItems,
  type BatchItem,
} from '../lib/elementBatch';

const item = (over: Partial<BatchItem> = {}): BatchItem => ({
  index: 0,
  tagName: 'article',
  text: 'body',
  truncated: false,
  links: [],
  ...over,
});

test('clampBatchLinks:长 label/href 裁剪留痕;超单项预算记省略数', () => {
  const { links } = clampBatchLinks([{ text: 'L'.repeat(3000), href: `https://e/${'h'.repeat(3000)}` }]);
  assert.equal(links.length, 1);
  assert.ok(links[0]!.text.length <= 160 && links[0]!.text.endsWith('…'));
  assert.ok(links[0]!.href.length <= 400 && links[0]!.href.endsWith('…'));

  const many = Array.from({ length: 10 }, (_, i) => ({ text: `t${i}`, href: `https://e/${'h'.repeat(900)}` }));
  const clamped = clampBatchLinks(many);
  assert.ok(clamped.links.length < many.length);
  assert.ok(clamped.omitted > 0);
});

test('formatBatchItem:边界行 + 正文 + links + 截断标记', () => {
  const text = formatBatchItem(item({ index: 2, text: 'X', truncated: true, links: [{ text: 'a', href: '/a' }], omittedLinks: 3 }));
  assert.match(text, /^--- \[2\] <article> ---/);
  assert.match(text, /\(item truncated due to length\)/);
  assert.match(text, /- "a" → \/a/);
  assert.match(text, /3 more link\(s\) omitted/);
});

test('selectBatchItems:预算放不下的条目由 nextOffset 接管', () => {
  const slice = [item({ index: 0, text: 'T'.repeat(4000), truncated: true, links: [{ text: 'L'.repeat(160), href: `/${'h'.repeat(400)}` }] })];
  const one = selectBatchItems(slice, 1, 0);
  assert.equal(one.items.length, 1);
  assert.equal(one.nextOffset, null);
  assert.equal(one.budgetTruncated, false);

  const many = Array.from({ length: 8 }, (_, i) => item({ index: i, text: 'T'.repeat(4000), truncated: true, links: [{ text: 'L'.repeat(160), href: `/${'h'.repeat(400)}` }] }));
  const selected = selectBatchItems(many, many.length, 0);
  assert.ok(selected.items.length < many.length);
  assert.equal(selected.budgetTruncated, true);
  assert.equal(selected.nextOffset, selected.items.length);
});

test('formatBatchOutput:最终串不超限;硬截断也保留继续方式', () => {
  const oversized = [0, 1, 2].map((i) => item({ index: i, text: 'T'.repeat(4000), truncated: true, links: [{ text: 'L'.repeat(3000), href: `/${'h'.repeat(3000)}` }] }));
  const out = formatBatchOutput({
    tabId: 1,
    selector: '.t',
    mode: 'text',
    items: oversized,
    total: 3,
    itemOffset: 0,
    nextOffset: 2,
    budgetTruncated: true,
  });
  assert.ok(out.length <= BATCH_TEXT_TOTAL_LIMIT, `实际 ${out.length}`);
  assert.match(out, /itemOffset=2/, '硬截断不得丢继续方式');
});
