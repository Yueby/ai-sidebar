/**
 * G01:大块正文的读取预算与续读坐标。
 *
 * 背景(Gmail 实测):短前缀 + 超大 table(或连续大块文本)时,旧的块边界截断
 * 一旦遇到放不下的下一块就整块推给续读 offset —— 首读 16165 字符只返回了 347 字符
 * 源正文,预算几乎全废。本套用例钉住:首读要用满预算、展示 marker 不计源 offset、
 * 连续读取可逐字重建全文(含单行超大块也必须可进展)。
 */
import './helpers/browser-stub';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness, readPageMessage } from './helpers/content-harness';

const TRUNCATION_MARKER = '\n\n…(内容过长已截断)';

function stripMarker(text: string): string {
  return text.endsWith(TRUNCATION_MARKER) ? text.slice(0, -TRUNCATION_MARKER.length) : text;
}

function tableHtml(rows: number): string {
  return Array.from(
    { length: rows },
    (_, i) => `<tr><td>cell-${String(i).padStart(4, '0')}</td><td>${'x'.repeat(70)}</td></tr>`,
  ).join('');
}

/** 独立构造的完整预期 Markdown(不调用生产渲染/截断代码) */
function expectedTableMarkdown(rows: number): string {
  const lines: string[] = [];
  for (let i = 0; i < rows; i++) {
    lines.push(`| cell-${String(i).padStart(4, '0')} | ${'x'.repeat(70)} |`);
    if (i === 0) lines.push('| --- | --- |');
  }
  return lines.join('\n');
}

function expectedFullPage(rows: number): string {
  return `short prefix\n\n${expectedTableMarkdown(rows)}`;
}

test('G01:短前缀 + 18k table 首读用满预算(不再只返回短前缀)', async () => {
  const h = await createHarness(
    `<!doctype html><html><body><main id="root"><p>short prefix</p><table>${tableHtml(200)}</table></main></body></html>`,
  );
  const first = await readPageMessage(h, { root: '#root' });
  const source = stripMarker(String(first.text));
  assert.equal(first.windowStart, 0);
  assert.equal(first.windowEnd, source.length, 'windowEnd 必须是 marker-free 的源结束位置');
  assert.ok(first.totalLength > 17000, `totalLength 应为全文长度: ${first.totalLength}`);
  assert.ok(source.length >= 11000, `首读源正文应接近 12000,实际 ${source.length}`);
  assert.notEqual(String(first.text), 'short prefix', '旧缺陷会只返回短前缀');
});

test('G01:按 windowEnd 连续续读可重建表格全文且不丢单元格', async () => {
  const h = await createHarness(
    `<!doctype html><html><body><main id="root"><p>short prefix</p><table>${tableHtml(200)}</table></main></body></html>`,
  );
  const first = await readPageMessage(h, { root: '#root' });
  let rebuilt = stripMarker(String(first.text));
  let offset = first.windowEnd as number;
  let page = first;
  let guard = 0;
  while (offset < first.totalLength) {
    page = await readPageMessage(h, { root: '#root', offset });
    assert.equal(page.windowStart, offset, '续读窗口必须从请求的 offset 开始');
    rebuilt += page.text;
    if (page.windowEnd === offset) throw new Error('续读 offset 未前进');
    offset = page.windowEnd as number;
    if (++guard > 20) throw new Error('续读未收敛');
  }
  assert.equal(rebuilt.length, first.totalLength, '逐窗拼接必须等于全文长度');
  assert.equal(rebuilt, expectedFullPage(200), '逐窗拼接必须逐字等于独立构造的完整预期正文');
  assert.equal(first.totalLength, expectedFullPage(200).length, 'totalLength 必须等于完整预期长度');
  let last = -1;
  for (let i = 0; i < 200; i++) {
    const at = rebuilt.indexOf(`cell-${String(i).padStart(4, '0')}`);
    assert.ok(at > last, `第 ${i} 个单元格必须在全文顺序中出现且不重复`);
    last = at;
  }
});

test('G01:单行超大块也能首读进展并逐字重建全文', async () => {
  const body = 'y'.repeat(30000);
  const h = await createHarness(`<!doctype html><html><body><main id="root"><p>${body}</p></main></body></html>`);
  const first = await readPageMessage(h, { root: '#root' });
  let rebuilt = stripMarker(String(first.text));
  assert.equal(rebuilt.length, 12000, '首读必须用满 12000 预算');
  let offset = first.windowEnd as number;
  let page = first;
  let guard = 0;
  while (offset < first.totalLength) {
    page = await readPageMessage(h, { root: '#root', offset });
    rebuilt += page.text;
    offset = page.windowEnd as number;
    if (++guard > 10) throw new Error('续读未收敛');
  }
  assert.equal(rebuilt, body, '单行超大块连续读取必须逐字还原');
});

test('G01:tail 实际入口落在文末,窗口与完整全文同一坐标', async () => {
  const h = await createHarness(
    `<!doctype html><html><body><main id="root"><p>short prefix</p><table>${tableHtml(200)}</table></main></body></html>`,
  );
  const expected = expectedFullPage(200);
  const tail = await readPageMessage(h, { root: '#root', section: 'tail' });
  assert.equal(tail.truncated, true);
  assert.equal(tail.totalLength, expected.length);
  assert.equal(tail.windowEnd, expected.length, '尾窗必须结束在全文末尾');
  assert.ok(tail.windowStart > 0, '长文 tail 必须有非零窗口起点');
  assert.equal(tail.text, expected.slice(tail.windowStart), '尾窗文本必须等于全文对应区间(不含 marker)');
  assert.ok(String(tail.text).includes('cell-0199'), '尾窗必须含最后一个单元格');
});
