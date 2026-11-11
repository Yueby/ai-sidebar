/**
 * E07 回归:PRE / table 专用渲染不得绕过可见性过滤。
 *
 * 缺陷(原实现):`renderPre` 直接 `pre.textContent`,表格 cell 直接 `inlineOf(cell)` ——
 * 两者都跳过 `isHidden` / `SKIP_TAGS` 后代过滤,`<pre>` 里 `[hidden]` 的 sentinel 与
 * `display:none` 单元格会进入文本(HTML 渲染路径没有这个问题)。
 *
 * 修复契约:
 * ① pre 保留**原始空白/换行**(不坍缩),但跳过隐藏与 SKIP 子树;
 * ② table cell 先过滤自身(含祖先链隐藏),再 inlineOf;
 * ③ 单元素 text / 批量 / 显式 root 三条可见文本路径都过滤;返回的 HTML 保持原行为(不裁剪)。
 *
 * 边界:linkedom 无布局,getComputedStyle 由 harness mock;真实 DOM 树 + 真实 content 接线,
 * 不是 Chrome 实测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createHarness,
  readPageMessage,
  resolveAllMessage,
  resolveElementMessage,
} from './helpers/content-harness';

const PRE_HTML =
  '<!doctype html><html><body>' +
  '<pre id="pre">PUBLIC\n  <span hidden>HIDDEN-SENTINEL</span>\n  <nav>SKIP-SENTINEL</nav>\nline2</pre>' +
  '</body></html>';

const TABLE_HTML =
  '<!doctype html><html><body>' +
  '<table id="t"><tr><td>A</td><td hidden>HIDDEN-CELL</td><td>B</td></tr></table>' +
  '</body></html>';

test('E07:pre 过滤 hidden/SKIP 后代且保留原始空白(单元素文本)', async () => {
  const h = await createHarness(PRE_HTML);
  const res = await resolveElementMessage(h, '#pre');
  assert.equal(res?.found, true);
  assert.ok(!res.text.includes('HIDDEN-SENTINEL'), 'pre 内 [hidden] 不得泄漏');
  assert.ok(!res.text.includes('SKIP-SENTINEL'), 'pre 内 SKIP_TAGS(nav) 不得泄漏');
  assert.match(res.text, /PUBLIC\n  \n  \nline2/, '可见行之间的原始换行/缩进必须保留(不坍缩)');
});

test('E07:pre 内 <br> 仍保留为换行(过滤不改变空白语义)', async () => {
  const h = await createHarness(
    '<!doctype html><html><body><pre id="pre">A1<br><span hidden>HIDDEN</span>B2</pre></body></html>',
  );
  const res = await resolveElementMessage(h, '#pre');
  assert.match(String(res?.text), /A1\nB2/, '<br> 必须换成换行,隐藏段不得插入内容');
  assert.ok(!String(res?.text).includes('HIDDEN'));
});

test('E07:pre 的 HTML 渲染保持原行为(不裁剪隐藏标记)', async () => {
  const h = await createHarness(PRE_HTML);
  const res = await resolveElementMessage(h, '#pre');
  assert.match(String(res.html), /HIDDEN-SENTINEL/, 'raw HTML 是原样返回,过滤只作用于可见文本');
});

test('E07:table cell 自身先过滤([hidden] 单元格不入表)', async () => {
  const h = await createHarness(TABLE_HTML);
  const res = await resolveElementMessage(h, '#t');
  assert.equal(res?.found, true);
  assert.ok(!res.text.includes('HIDDEN-CELL'), '隐藏单元格不得进入表格文本');
  assert.match(res.text, /\| A \|  \| B \|/, '可见单元格保留,隐藏单元格位置为空');
});

test('E07:display:none 单元格同样被过滤(祖先/自身计算样式)', async () => {
  const h = await createHarness(TABLE_HTML.replace(' hidden', ' class="gone"'));
  h.setComputedStyle((el: { className?: string }) =>
    el.className === 'gone' ? { display: 'none' } : {},
  );
  const res = await resolveElementMessage(h, '#t');
  assert.ok(!String(res?.text).includes('HIDDEN-CELL'), 'display:none 单元格不得进入表格文本');
});

test('E07:批量与显式 root 路径保持同一可见语义', async () => {
  const h = await createHarness(
    '<!doctype html><html><body>' +
      '<pre class="code">A1\n<span hidden>BATCH-HIDDEN</span>' +
      '<style>STYLE-SENTINEL</style></pre>' +
      '<pre class="code">A2</pre>' +
      '</body></html>',
  );
  const batch = await resolveAllMessage(h, 'pre.code', { mode: 'text', limit: 10 });
  assert.equal(batch?.items?.length, 2);
  for (const item of batch.items) {
    assert.ok(!String(item.text).includes('BATCH-HIDDEN'), '批量不得泄漏隐藏后代');
    assert.ok(!String(item.text).includes('STYLE-SENTINEL'), '批量不得泄漏 SKIP 后代');
  }
  assert.match(String(batch.items[0].text), /A1/, '可见文本保留');

  const rooted = await readPageMessage(h, { root: 'pre.code' });
  assert.ok(!String(rooted.text).includes('BATCH-HIDDEN'), 'read_page root 不得泄漏隐藏后代');
  assert.match(String(rooted.text), /A1/);
});
