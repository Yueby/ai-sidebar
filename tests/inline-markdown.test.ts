/**
 * 行内 Markdown 片段渲染纯逻辑回归(手写抽取路径的 img/a 分支)。
 *
 * 契约:
 * ① img → `![alt](src)`,alt 优先、title 兜底;emoji 的 alt 必须原样保留;
 * ② 只接受安全 src(http(s)/相对/锚点):data:/javascript:/blob: 只留 alt 文本;
 * ③ a → `[text](href)`,无 href 的伪 link 只留文本,绝不编造 URL。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderInlineImage, renderInlineAnchor } from '../lib/inlineMarkdown';

test('renderInlineImage:emoji alt 原样保留,src 用安全协议', () => {
  assert.equal(renderInlineImage({ alt: '😀', src: 'https://cdn.example.com/e.png' }), '![😀](https://cdn.example.com/e.png)');
  assert.equal(renderInlineImage({ alt: '🎉', src: './emoji-2.png' }), '![🎉](./emoji-2.png)');
  assert.equal(renderInlineImage({ alt: 'a\nb', src: '/x.png' }), '![a b](/x.png)', 'alt 换行归一');
});

test('renderInlineImage:不安全/缺失 src 只留 alt 文本', () => {
  assert.equal(renderInlineImage({ alt: '😀', src: 'data:image/png;base64,AAAA' }), '😀');
  assert.equal(renderInlineImage({ alt: 'x', src: 'javascript:alert(1)' }), 'x');
  assert.equal(renderInlineImage({ alt: 'x', src: '' }), 'x');
  assert.equal(renderInlineImage({ title: '标题图', src: 'https://x/e.png' }), '![标题图](https://x/e.png)', '无 alt 用 title');
});

test('renderInlineAnchor:真实 href → 链接;无 href/javascript 只留文本', () => {
  assert.equal(renderInlineAnchor('./child.html', '子页'), '[子页](./child.html)');
  assert.equal(renderInlineAnchor('https://example.com/status/1', 'status'), '[status](https://example.com/status/1)');
  assert.equal(renderInlineAnchor(null, '引用卡外壳'), '引用卡外壳');
  assert.equal(renderInlineAnchor('', '引用卡外壳'), '引用卡外壳');
  assert.equal(renderInlineAnchor('javascript:void(0)', '点我'), '点我');
  // 空锚文本回退到 href(不产生 []() 空链接)
  assert.equal(renderInlineAnchor('/a', '  '), '[/a](/a)');
});
