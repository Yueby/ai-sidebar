import test from 'node:test';
import assert from 'node:assert/strict';
import { nextRevealLength, splitMarkdownBlocks } from '../lib/streamSmooth';

test('nextRevealLength: 平滑追赶积压文本并在有限帧内精准收敛', () => {
  const text = '这是一段模拟 SSE 一次吐出很多字的中文回复，希望在浏览器里像水流一样丝滑地一字一字流出来。';
  let displayed = 0;
  const steps: number[] = [];

  for (let i = 0; i < 60 && displayed < text.length; i++) {
    const next = nextRevealLength(text, displayed, 16.67);
    assert.ok(next > displayed, '每帧必须严格向前推进');
    assert.ok(next <= text.length, '绝不能越界');
    steps.push(next - displayed);
    displayed = next;
  }

  assert.equal(displayed, text.length, '应在合理帧数内完全追平');
  assert.ok(steps.length >= 4, `不应一帧砸完(实际帧数=${steps.length})`);
  assert.ok(steps[0]! >= steps[steps.length - 1]!, '应呈匀减速平滑收敛');
});

test('nextRevealLength: 绝不劈断 UTF-16 surrogate pair emoji', () => {
  const text = 'Hi 🚀🔥✨ ok';
  let displayed = 0;
  while (displayed < text.length) {
    displayed = nextRevealLength(text, displayed, 16.67);
    const slice = text.slice(0, displayed);
    const last = slice.charCodeAt(slice.length - 1);
    assert.ok(
      !(last >= 0xd800 && last <= 0xdbff),
      `切点落在高代理字符后导致 emoji 破损: displayed=${displayed}`,
    );
  }
});

test('nextRevealLength: 超大积压(>600字)快进到末尾附近再收尾，不长时间拖尾', () => {
  const text = 'a'.repeat(1200);
  const next = nextRevealLength(text, 0, 16.67);
  assert.equal(next, 1200 - 48);
});

test('splitMarkdownBlocks: 普通段落、标题与代码块正确拆块且不拆断围栏代码块', () => {
  const md = [
    '# 标题',
    '',
    '第一段正文。',
    '',
    '```ts',
    'const a = 1;',
    '',
    'const b = 2;',
    '```',
    '',
    '尾段正文。',
  ].join('\n');

  const blocks = splitMarkdownBlocks(md);
  assert.equal(blocks.length, 4);
  assert.equal(blocks[0], '# 标题');
  assert.equal(blocks[1], '第一段正文。');
  assert.ok(blocks[2]!.includes('const a = 1;\n\nconst b = 2;'), '围栏内空行不得拆块');
  assert.equal(blocks[3], '尾段正文。');
});

test('splitMarkdownBlocks: 松散无序列表与带空行引用保持整块', () => {
  assert.equal(splitMarkdownBlocks(['- a', '', '- b', '', '- c'].join('\n')).length, 1);
  assert.equal(splitMarkdownBlocks(['> a', '', '> b'].join('\n')).length, 1);
  assert.equal(splitMarkdownBlocks(['段落', '', '- b'].join('\n')).length, 2);
});

test('splitMarkdownBlocks: 松散有序列表与缩进续行保持整块，不重置编号', () => {
  const md = ['1. 第一项', '', '   缩进说明', '', '2. 第二项', '', '后续段落'].join('\n');
  const blocks = splitMarkdownBlocks(md);
  assert.equal(blocks.length, 2);
  assert.ok(blocks[0]!.includes('1. 第一项') && blocks[0]!.includes('2. 第二项'));
  assert.equal(blocks[1], '后续段落');
});

test('splitMarkdownBlocks: 含引用式链接定义时回退整篇单块，保障 CommonMark 正确性', () => {
  const md = '查看 [文档][ref]\n\n[ref]: https://example.com';
  const blocks = splitMarkdownBlocks(md);
  assert.deepEqual(blocks, [md]);
});
