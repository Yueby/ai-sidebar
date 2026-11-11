/**
 * content 真实读取路径回归(linkedom 真实 DOM + 真实 content main() 接线)。
 *
 * 复现并钉住 review 的 4 个 P1:
 * ① 可见性缓存跨请求陈旧(visible→hidden→visible);
 * ② 批量预算只扣正文,links/包装未计入 → 最终串可超限;
 * ③ 根渲染绕过根级隐藏/SKIP_TAGS 过滤 → 隐藏裸文本泄漏;
 * ④ 容器直接嵌套 IMG/A 未走行内渲染 → emoji/href 丢失。
 *
 * 说明:linkedom 不实现浏览器布局/计算样式,harness 对 getComputedStyle 做了 mock;
 * 这是真实 DOM 树 + 真实 content 代码接线验证,不是 Chrome 实测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  createHarness,
  readPageMessage,
  resolveAllMessage,
  resolveElementMessage,
} from './helpers/content-harness';
import { BATCH_TEXT_TOTAL_LIMIT, formatBatchOutput } from '../lib/elementBatch';

test('P1-3:隐藏裸文本根不泄漏;SKIP_TAGS 根不渲染其子节点', async () => {
  const h = await createHarness(
    '<!doctype html><html><body><div id="x" hidden>SECRET</div><p id="y">VISIBLE</p><nav id="nav"><p>NAVTEXT</p></nav></body></html>',
  );
  const hidden = await resolveElementMessage(h, '#x');
  assert.equal(hidden.text, '', '隐藏根必须返回空文本,不得泄漏 SECRET');
  assert.ok(!hidden.text.includes('SECRET'));

  const visible = await resolveElementMessage(h, '#y');
  assert.match(visible.text, /VISIBLE/);

  const nav = await readPageMessage(h, { root: '#nav' });
  assert.ok(!String(nav.text).includes('NAVTEXT'), 'SKIP_TAGS(nav) 根不得渲染其子节点');
});

test('P1-4:容器直接嵌套 IMG/A/BR 走行内渲染并保持相邻次序', async () => {
  const h = await createHarness(
    '<!doctype html><html><body><div id="d">Hello <img alt="😀" src="/e.png"><a href="/child">go</a><br>next</div></body></html>',
  );
  const d = await resolveElementMessage(h, '#d');
  assert.match(d.text, /!\[😀\]\(\/e\.png\)/, 'IMG 必须渲染为图片 Markdown');
  assert.match(d.text, /\[go\]\(\/child\)/, 'A 必须保留 href');
  assert.match(d.text, /Hello[\s\S]*!\[😀\]\(\/e\.png\)[\s\S]*\[go\]\(\/child\)[\s\S]*next/, '相邻文本/图片/链接/换行顺序保持');
});

test('P1-1:可见性缓存按采样重建(visible→hidden→visible,单 text / 批量 / 显式 root)', async () => {
  const h = await createHarness('<!doctype html><html><body><div id="v">VISIBLE-TEXT</div></body></html>');
  const node = () => h.document.querySelector('#v') as { setAttribute: (k: string, v: string) => void; removeAttribute: (k: string) => void };

  // 单元素 text
  assert.match((await resolveElementMessage(h, '#v')).text, /VISIBLE-TEXT/);
  node().setAttribute('hidden', '');
  assert.equal((await resolveElementMessage(h, '#v')).text, '', '隐藏后不得命中上一轮 visible 缓存');
  node().removeAttribute('hidden');
  assert.match((await resolveElementMessage(h, '#v')).text, /VISIBLE-TEXT/, '重新可见后必须再次读到');

  // 批量 all:true
  assert.equal((await resolveAllMessage(h, '#v', { mode: 'text' })).items.length, 1);
  node().setAttribute('hidden', '');
  assert.equal((await resolveAllMessage(h, '#v', { mode: 'text' })).items.length, 0, '批量不得命中陈旧 visible');
  node().removeAttribute('hidden');
  assert.equal((await resolveAllMessage(h, '#v', { mode: 'text' })).items.length, 1, '批量重新可见后必须再次枚举');

  // 显式 root(read_page)
  assert.match(String((await readPageMessage(h, { root: '#v' })).text), /VISIBLE-TEXT/);
  node().setAttribute('hidden', '');
  assert.equal(String((await readPageMessage(h, { root: '#v' })).text), '', 'read_page root 不得命中陈旧 visible');
  node().removeAttribute('hidden');
  assert.match(String((await readPageMessage(h, { root: '#v' })).text), /VISIBLE-TEXT/, 'root 重新可见后必须再次读到');
});

test('P1-2:批量预算覆盖正文+links+包装,最终串不超限且分页准确', async () => {
  const longLabel = 'L'.repeat(3000);
  const longHref = `https://example.com/${'h'.repeat(3000)}`;
  const item = `<article class="item">body <a href="${longHref}">${longLabel}</a></article>`;
  const h = await createHarness(`<!doctype html><html><body>${item}${item}${item}</body></html>`);
  const batch = await resolveAllMessage(h, 'article.item', { mode: 'text', limit: 5 });

  const finalText = formatBatchOutput({
    tabId: 1,
    selector: 'article.item',
    mode: batch.mode,
    items: batch.items,
    total: batch.total,
    itemOffset: batch.itemOffset,
    nextOffset: batch.nextOffset,
    budgetTruncated: batch.budgetTruncated,
  });
  assert.ok(
    finalText.length <= BATCH_TEXT_TOTAL_LIMIT,
    `最终序列化文本必须 <= ${BATCH_TEXT_TOTAL_LIMIT},实际 ${finalText.length}`,
  );
  // 长链接被安全裁剪并留痕
  for (const it of batch.items) {
    for (const link of it.links) {
      assert.ok(link.text.length <= 160, `link label 未裁剪: ${link.text.length}`);
      assert.ok(link.href.length <= 400, `link href 未裁剪: ${link.href.length}`);
    }
  }
  // 单条(正文 4000 + links)放不下 3 条 → 预算截断,nextOffset 指向第一条未返回项
  assert.equal(batch.budgetTruncated, true);
  assert.ok(batch.items.length < 3);
  assert.equal(batch.nextOffset, batch.items.length);
  assert.match(finalText, new RegExp(`itemOffset=${batch.nextOffset}`), '必须给出继续方式');
});
