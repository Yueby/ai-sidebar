/**
 * 正文抽取根选择纯逻辑回归(列表 + 详情多面板页的缺陷)。
 *
 * 契约:
 * ① 并列的多个内容根必须**全部**返回(只取文档序第一个会静默丢掉详情面板);
 * ② 嵌套根去重:article 套在 main 里只算 main(不重复抽取);
 * ③ 隐藏根被过滤(隐藏文本不得进入抽取;全部隐藏时返回空,调用方回退 body)。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { selectContentRoots } from '../lib/contentRoots';

interface FakeEl {
  id: string;
  parent: FakeEl | null;
}

const contains = (a: FakeEl, b: FakeEl): boolean => {
  let node: FakeEl | null = b.parent;
  while (node) {
    if (node === a) return true;
    node = node.parent;
  }
  return false;
};

const el = (id: string, parent: FakeEl | null = null): FakeEl => ({ id, parent });

test('并列两个 main(列表 + 详情)都返回,顺序保持文档序', () => {
  const list = el('list');
  const detail = el('detail');
  const roots = selectContentRoots(
    [
      { el: list, hidden: false },
      { el: detail, hidden: false },
    ],
    contains,
  );
  assert.deepEqual(roots.map((r) => r.id), ['list', 'detail']);
});

test('嵌套根去重:article 套在 main 里只算 main', () => {
  const main = el('main');
  const article = el('article', main);
  const roots = selectContentRoots(
    [
      { el: main, hidden: false },
      { el: article, hidden: false },
    ],
    contains,
  );
  assert.deepEqual(roots.map((r) => r.id), ['main']);
});

test('隐藏根被过滤;全部隐藏时返回空(调用方回退 body)', () => {
  const visible = el('visible');
  const hidden = el('hidden');
  assert.deepEqual(
    selectContentRoots(
      [
        { el: visible, hidden: false },
        { el: hidden, hidden: true },
      ],
      contains,
    ).map((r) => r.id),
    ['visible'],
  );
  assert.deepEqual(selectContentRoots([{ el: hidden, hidden: true }], contains), []);
});
