/**
 * 单 main 内推广误选的回退决策(纯逻辑)对照测试。
 *
 * 契约:只有语义结果**过薄**且手写可见语义正文明显更长(≥200 字)时才回退手写;
 * 语义不薄 / 手写也薄 / 手写无内容时保留 Readability(避免普通 article 页丢失降噪)。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { preferHandwrittenExtraction } from '../lib/extractionChoice';

const thin = '订阅会员,立即开通。'; // < 200 字
const body = 'x'.repeat(1200);

test('语义过薄 + 手写完整正文 → 回退手写(单 main 内选错推广)', () => {
  assert.equal(preferHandwrittenExtraction({ text: thin }, { text: body }), true);
});

test('语义不薄 → 保留语义(不把被降噪的导航/评论拼回来)', () => {
  assert.equal(preferHandwrittenExtraction({ text: 'y'.repeat(3000) }, { text: 'z'.repeat(6000) }), false);
});

test('语义为空 → 用手写;手写为空 → 保留语义', () => {
  assert.equal(preferHandwrittenExtraction({ text: '' }, { text: body }), true);
  assert.equal(preferHandwrittenExtraction({ text: thin }, { text: '' }), false);
  assert.equal(preferHandwrittenExtraction({ text: thin }, { text: '   ' }), false);
});

test('手写也薄 / 差距不足 200 字 → 不回退', () => {
  assert.equal(preferHandwrittenExtraction({ text: thin }, { text: 'a'.repeat(150) }), false);
  assert.equal(preferHandwrittenExtraction({ text: 'b'.repeat(100) }, { text: 'b'.repeat(280) }), false);
});
