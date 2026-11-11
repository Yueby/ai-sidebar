/**
 * 动作后反馈纯逻辑回归:After 注记 + fill 值回读。
 *
 * 契约(修的是"预览前 80 字符相同就谎报 element state unchanged"的确认缺陷):
 * ① click 注记只陈述目标预览事实,不得出现 unchanged / no change / task complete;
 * ② fill 回读完整 input/textarea/contenteditable 当前值(换行归一后比较),
 *    报告 match/mismatch/unverified;首 80 字符相同但尾部不同必须判 mismatch;
 * ③ 验证只认连接元素:重渲染替换掉的游离节点 unverified;
 * ④ 回读结论绝不回传值本身(敏感全文)。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeFieldValue,
  readFieldValue,
  verifyFillValue,
  checkFillValue,
  renderClickAfterNote,
  renderFillAfterNote,
} from '../lib/actionFeedback';

test('normalizeFieldValue:CRLF/CR → LF、NBSP → 空格、去末尾换行、保留中间换行', () => {
  assert.equal(normalizeFieldValue('a\r\nb'), 'a\nb');
  assert.equal(normalizeFieldValue('a\rb'), 'a\nb');
  assert.equal(normalizeFieldValue('a\u00a0b'), 'a b');
  assert.equal(normalizeFieldValue('line1\nline2\n'), 'line1\nline2');
  assert.equal(normalizeFieldValue('line1\n\nline2'), 'line1\n\nline2', '中间空行保留(不误判匹配)');
});

test('readFieldValue:input/textarea 读 value,contenteditable 读逻辑字段文本,其它返回 null', () => {
  assert.equal(readFieldValue({ localName: 'input', value: 'demo' }), 'demo');
  assert.equal(readFieldValue({ localName: 'textarea', value: 'multi\nline' }), 'multi\nline');
  assert.equal(readFieldValue({ localName: 'div', isContentEditable: true, text: '富文本' }), '富文本');
  assert.equal(readFieldValue({ localName: 'select', value: 'x' }), null);
  assert.equal(readFieldValue({ localName: 'button' }), null);
});

test('verifyFillValue:首 80 字符相同、尾部不同 → mismatch(旧实现会谎报 unchanged)', () => {
  const head = 'x'.repeat(100);
  assert.equal(
    verifyFillValue({ localName: 'input', value: `${head}A` }, `${head}B`),
    'mismatch',
  );
  assert.equal(verifyFillValue({ localName: 'input', value: `${head}A` }, `${head}A`), 'match');
});

test('verifyFillValue:placeholder 存在也以 value 为准(placeholder 不参与核对)', () => {
  // 输入框 placeholder="demo",用户填入 "dem"(删尾一个字符):value 变了 → mismatch
  assert.equal(verifyFillValue({ localName: 'input', value: 'dem' }, 'demo'), 'mismatch');
  // 值等于 placeholder 文本时仍然是 value 比较,不是拿 placeholder 顶替
  assert.equal(verifyFillValue({ localName: 'input', value: 'demo' }, 'demo'), 'match');
});

test('verifyFillValue:contenteditable 换行归一后匹配;末尾换行不算差异', () => {
  assert.equal(
    verifyFillValue(
      { localName: 'div', isContentEditable: true, text: 'line1\r\nline2\n' },
      'line1\nline2',
    ),
    'match',
  );
});

test('verifyFillValue:富文本使用保留段落边界的逻辑文本,无法读回时不猜测', () => {
  // 浏览器中 <div>line1</div><div>line2</div> 的 textContent 不含段落换行。
  const field = { localName: 'div', isContentEditable: true, text: 'line1\nline2', textContent: 'line1line2' };
  assert.equal(verifyFillValue(field, 'line1\nline2'), 'match');
  assert.equal(verifyFillValue(field, 'line1line2'), 'mismatch');
  assert.equal(verifyFillValue({ localName: 'div', isContentEditable: true }, 'line1'), 'unverified');
});

test('checkFillValue:mismatch 只给长度/换行数/首差异下标,不回传正文', () => {
  const check = checkFillValue(
    { localName: 'div', isContentEditable: true, text: 'Hello,\n\n\ntext\nmarker' },
    'Hello,\n\ntext\nmarker',
  );
  assert.equal(check.verdict, 'mismatch');
  assert.deepEqual(check.diagnostics, {
    requestedLength: 19,
    actualLength: 20,
    requestedNewlines: 3,
    actualNewlines: 4,
    firstDiff: 8,
  });
  const note = renderFillAfterNote({ tagName: 'div', preview: 'editor' }, check);
  assert.match(note, /requested 19 chars\/3 newlines/);
  assert.match(note, /actual 20 chars\/4 newlines/);
  assert.match(note, /first difference at index 8/);
  assert.ok(!note.includes('marker'), '诊断不得泄漏字段正文');
});

test('verifyFillValue:游离节点 / 非文本元素 / 非字符串 value → unverified', () => {
  assert.equal(verifyFillValue({ localName: 'input', value: 'x', isConnected: false }, 'x'), 'unverified');
  assert.equal(verifyFillValue({ localName: 'select', value: 'x' }, 'x'), 'unverified');
  assert.equal(verifyFillValue({ localName: 'input', value: 42 }, '42'), 'unverified');
});

test('verifyFillValue:submit=enter 后输入框被清空 → unverified(不算 mismatch)', () => {
  assert.equal(verifyFillValue({ localName: 'input', value: '' }, 'hello', { submitted: true }), 'unverified');
  // 未提交却被清空 → 如实 mismatch
  assert.equal(verifyFillValue({ localName: 'input', value: '' }, 'hello'), 'mismatch');
});

test('renderClickAfterNote:同预览只陈述事实,不出现 unchanged/no change/task complete', () => {
  const note = renderClickAfterNote({ tagName: 'button', preview: '点赞' }, { tagName: 'button', preview: '点赞' });
  assert.match(note, /still resolves to <button> "点赞"/);
  assert.match(note, /same preview as before/);
  for (const banned of ['unchanged', 'no change', 'task complete', 'nothing changed']) {
    assert.ok(!note.includes(banned), `click 注记不得宣称页面未变/任务完成: ${note}`);
  }

  const changed = renderClickAfterNote({ tagName: 'button', preview: '已点赞' }, { tagName: 'button', preview: '点赞' });
  assert.match(changed, /now resolves to <button> "已点赞"/);
  assert.match(changed, /was "点赞"/);
});

test('renderFillAfterNote:三种结论明确;不回传填入的值', () => {
  const after = { tagName: 'input', preview: 'demo' };
  const match = renderFillAfterNote(after, 'match');
  const mismatch = renderFillAfterNote(after, 'mismatch');
  const unverified = renderFillAfterNote(after, 'unverified');
  assert.match(match, /match: the field currently holds the value that was entered/);
  assert.match(mismatch, /mismatch: the field does NOT hold the value/);
  assert.match(unverified, /unverified: the field value could not be read back/);
  // 预览仅展示,值本身绝不回传
  const sensitive = 'SENSITIVE-TOKEN-123';
  for (const note of [match, mismatch, unverified]) {
    assert.ok(!note.includes(sensitive), `fill 注记不得回传填入的值: ${note}`);
    assert.ok(!note.includes('SENSITIVE'), `fill 注记不得回传敏感全文: ${note}`);
  }
});

test('checkFillValue:普通行首空格不做 trim(actual/expected 对称比较)', () => {
  const field = (text: string) => ({ localName: 'div', isContentEditable: true, text });
  assert.equal(checkFillValue(field('  x'), 'x').verdict, 'mismatch', 'actual 前导空格对 expected 无空格必须 mismatch');
  assert.equal(checkFillValue(field('  x'), '  x').verdict, 'match');
  assert.equal(checkFillValue(field('x  '), 'x').verdict, 'mismatch', '行尾空格同样不得被静默删除');
  assert.equal(checkFillValue(field('x  '), 'x  ').verdict, 'match');
});
