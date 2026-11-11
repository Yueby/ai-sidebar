/**
 * G02:contenteditable 字段逻辑文本与 read_element 文本契约。
 *
 * 背景(Gmail 实测):填充值 "Hello,\n\ntext\nmarker" 在 contenteditable 里的真实 DOM 是
 * "Hello,<div><br></div><div>text</div><div>marker</div>";Chrome 的 innerText 会把它读成
 * "Hello,\n\n\ntext\nmarker"(空块多一个换行)。按 innerText 严格比较必然误报 mismatch。
 * 本套用例钉住:字段文本按编辑语义(块=行、BR=换行、空块=空行)读回,read_element text
 * 对可编辑字段使用同一契约,不再用 blocks.join('\n\n') 放大空行。
 */
import './helpers/browser-stub';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, resolveAllMessage, resolveElementMessage } from './helpers/content-harness';
import { editingHostOf, fieldStructureOf, renderFieldText } from '../lib/fieldText';

const PAGE = `<!doctype html><html><body>
  <div id="clean" contenteditable="true">Hello,<div><br></div><div>text</div><div>marker</div></div>
  <div id="nested" contenteditable="true"><div>line-a</div><div><br></div><div><span>line-b</span></div></div>
  <div id="quote" contenteditable="true"><blockquote><div>OLD QUOTE</div></blockquote><div>OLD TAIL</div></div>
  <div id="img" contenteditable="true"><img alt="😀"><span>caption</span></div>
  <div id="empty" contenteditable="true"><div><br></div></div>
  <div id="plain"><p>not editable</p></div>
</body></html>`;

test('G02:renderFieldText 用逻辑行还原空段落(innerText 会给空块多一个换行)', async () => {
  const h = await createHarness(PAGE);
  const clean = h.document.getElementById('clean');
  assert.equal(renderFieldText(clean), 'Hello,\n\ntext\nmarker');
  // 对照:如果按 Chrome innerText 读,同一 DOM 会多一个换行(不能拿它做严格比较)
  assert.notEqual(renderFieldText(clean), 'Hello,\n\n\ntext\nmarker');
});

test('G02:嵌套 DIV/BR 与空块逐行保留,末尾空块剔除', async () => {
  const h = await createHarness(PAGE);
  assert.equal(renderFieldText(h.document.getElementById('nested')), 'line-a\n\nline-b');
  assert.equal(renderFieldText(h.document.getElementById('empty')), '');
});

test('G02:引用包裹层不吞并段落,emoji alt 不丢', async () => {
  const h = await createHarness(PAGE);
  assert.equal(renderFieldText(h.document.getElementById('quote')), 'OLD QUOTE\nOLD TAIL');
  assert.equal(renderFieldText(h.document.getElementById('img')), '😀caption', 'IMG alt 作为字段文本保留');
});

test('G02:read_element text 对可编辑字段使用字段契约(不再 blocks.join 双换行)', async () => {
  const h = await createHarness(PAGE);
  const payload = await resolveElementMessage(h, '#clean');
  assert.equal(payload?.found, true, JSON.stringify(payload));
  assert.equal(payload.text, 'Hello,\n\ntext\nmarker');
});

test('G02:editingHostOf 从编辑器子节点上升,contenteditable=false 是边界', async () => {
  const h = await createHarness(`<!doctype html><html><body>
    <div id="host" contenteditable="true"><blockquote><div id="inner">x</div></blockquote>
      <div contenteditable="false"><span id="locked">y</span></div>
    </div>
  </body></html>`);
  assert.equal(editingHostOf(h.document.getElementById('inner'))?.id, 'host');
  assert.equal(editingHostOf(h.document.getElementById('host'))?.id, 'host');
  assert.equal(editingHostOf(h.document.getElementById('locked')), null, '不可编辑岛不得解析到外层宿主');
  assert.equal(editingHostOf(h.document.getElementById('plain') ?? h.document.body), null);
});

// ── 复核 finding 2/4:可见性一致性与 PRE 根 ─────────────────────────────

test('G02:嵌套 PRE 逐后代替换隐藏子树,保留原始空白', async () => {
  const h = await createHarness(`<!doctype html><html><body>
    <div id="pre" contenteditable="true"><pre>line1
  indented<span hidden>HIDDEN-SENTINEL</span>
line2</pre></div>
  </body></html>`);
  const text = renderFieldText(h.document.getElementById('pre'));
  assert.ok(!text.includes('HIDDEN-SENTINEL'), `PRE 不得泄隐藏正文: ${JSON.stringify(text)}`);
  assert.equal(text, 'line1\n  indented\nline2', 'PRE 必须保留换行与缩进');
});

test('G02:可编辑字段读取沿祖先计算样式隐藏(单元素 + 批量真实入口)', async () => {
  const h = await createHarness(`<!doctype html><html><body>
    <div id="wrap"><div id="secret" contenteditable="true">SECRET-SENTINEL</div></div>
    <div id="visible" contenteditable="true">VISIBLE-TEXT</div>
  </body></html>`);
  h.setComputedStyle((el: any) => (el?.id === 'wrap' ? { display: 'none' } : {}));

  const single = await resolveElementMessage(h, '#secret');
  assert.equal(single?.found, true, JSON.stringify(single));
  assert.ok(!String(single?.text).includes('SECRET-SENTINEL'), `单元素路径不得泄隐藏正文: ${single?.text}`);

  const batch = await resolveAllMessage(h, '[contenteditable]');
  const batchText = (batch?.items ?? []).map((item: any) => item.text).join('\n');
  assert.ok(!batchText.includes('SECRET-SENTINEL'), `批量路径不得泄隐藏正文: ${batchText}`);
  assert.ok(batchText.includes('VISIBLE-TEXT'), '可见字段仍应返回');
});

test('G02:editable PRE 根保留换行/缩进(与子 PRE 同一语义)', async () => {
  const h = await createHarness(`<!doctype html><html><body><pre id="editor" contenteditable="true">a
  b
	c</pre></body></html>`);
  assert.equal(renderFieldText(h.document.getElementById('editor')), 'a\n  b\n\tc');
});

test('G02:结构检测标记残留 blockquote/缩进包裹,干净宿主为 clean', async () => {
  const h = await createHarness(`<!doctype html><html><body>
    <div id="clean" contenteditable="true"><div>NEW</div></div>
    <div id="double" contenteditable="true"><blockquote><blockquote><div>NEW</div></blockquote></blockquote></div>
    <div id="padded" contenteditable="true"><div id="w"><div>NEW</div></div></div>
  </body></html>`);
  h.setComputedStyle((el: any) =>
    el?.id === 'w' ? { paddingLeft: '12px', marginLeft: '8px' } : {},
  );
  assert.equal(fieldStructureOf(h.document.getElementById('clean')).status, 'clean');
  const double = fieldStructureOf(h.document.getElementById('double'));
  assert.equal(double.status, 'residual');
  assert.match(String(double.detail), /blockquote/);
  const padded = fieldStructureOf(h.document.getElementById('padded'));
  assert.equal(padded.status, 'residual');
  assert.match(String(padded.detail), /indented <div>/);
});

test('G02:IMG alt 是字段文本时也检查引用与缩进包裹,隐藏图片不参与', async () => {
  const h = await createHarness(`<!doctype html><html><body>
    <div id="quote-img" contenteditable="true"><blockquote><img alt="😀"></blockquote></div>
    <div id="pad-img" contenteditable="true"><div id="img-wrapper"><img alt="😀"></div></div>
    <div id="hidden-img" contenteditable="true"><blockquote><img hidden alt="😀"></blockquote></div>
  </body></html>`);
  h.setComputedStyle((el: any) => el?.id === 'img-wrapper' ? { paddingLeft: '12px' } : {});
  for (const id of ['quote-img', 'pad-img']) {
    const host = h.document.getElementById(id);
    assert.equal(renderFieldText(host), '😀');
    assert.equal(fieldStructureOf(host).status, 'residual', `${id} 不得忽略 IMG alt 的包裹`);
    const read = await resolveElementMessage(h, '#' + id);
    assert.equal(read.text, '😀');
  }
  const hidden = h.document.getElementById('hidden-img');
  assert.equal(renderFieldText(hidden), '');
  assert.equal(fieldStructureOf(hidden).status, 'clean');
});

test('G02:零宽字符只在整行占位时消解,正文中的零宽不改写', async () => {
  const h = await createHarness(`<!doctype html><html><body>
    <div id="host" contenteditable="true"><div>\u200b</div><div>a\u200bb</div></div>
  </body></html>`);
  assert.equal(renderFieldText(h.document.getElementById('host')), 'a\u200bb');
});

test('G02:块末尾的占位 <br> 不产生额外空行(回读值与写入值一致)', async () => {
  const h = await createHarness(`<!doctype html><html><body>
    <div id="host" contenteditable="true"><div>a<br></div><div>b</div></div>
    <div id="blank" contenteditable="true"><div>a<br><br></div><div>b</div></div>
  </body></html>`);
  assert.equal(renderFieldText(h.document.getElementById('host')), 'a\nb');
  // 两个 <br> 才是真实空行:对照,避免把“吞掉占位 br”误改成“吞掉所有 br”
  assert.equal(renderFieldText(h.document.getElementById('blank')), 'a\n\nb');
});
