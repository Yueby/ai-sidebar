/**
 * E05 回归:iframe 内部遮挡必须逐层判定。
 *
 * 缺陷(源码可证,原实现):只把目标映射成最外层 frame 元素,在顶层文档做一次
 * `elementFromPoint`;顶层命中该 iframe 就放行 → iframe **内部**的 overlay 依旧会吃掉
 * 可信点击 / 改写 fill 焦点(确认的是 A、点到的是 B)。
 *
 * 修复契约:沿 frame 链逐层用**各自的文档**做命中测试,坐标逐层扣掉 frame 的 border box
 * 原点 + clientLeft/clientTop(与 topViewportRect 同一口径);任何一层不可判定
 * (拿不到命中测试 / 返回 null / 抛异常)一律按遮挡处理,绝不冒称"未遮挡"。
 *
 * 边界:这是纯逻辑 + 假 frame 链验证,不是 Chrome 实测(linkedom 无 iframe 文档)。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './helpers/content-harness';
import { occludedAcrossFrames, type FrameOcclusionDocument, type FrameOcclusionNode } from '../lib/frameOcclusion';
import type { RectLike } from '../lib/frameCoords';

interface FakeDoc extends FrameOcclusionDocument {
  name: string;
  hits: { x: number; y: number }[];
  defaultView: { frameElement: FrameOcclusionNode | null };
}

interface FakeNode extends FrameOcclusionNode {
  name: string;
}

function fakeDoc(name: string, hitAt?: (x: number, y: number) => FrameOcclusionNode | null): FakeDoc {
  const doc: FakeDoc = {
    name,
    hits: [],
    defaultView: { frameElement: null },
    elementFromPoint(x: number, y: number) {
      doc.hits.push({ x, y });
      return hitAt ? hitAt(x, y) : null;
    },
  };
  return doc;
}

function fakeNode(
  name: string,
  ownerDocument: FrameOcclusionDocument | null,
  rect: RectLike,
  opts: { clientLeft?: number; clientTop?: number } = {},
): FakeNode {
  return {
    name,
    ownerDocument,
    clientLeft: opts.clientLeft ?? 0,
    clientTop: opts.clientTop ?? 0,
    getBoundingClientRect: () => rect,
    contains(node: unknown) {
      return node === this;
    },
  };
}

/**
 * 两层 iframe 链:target 在 child 文档;midFrame 在 mid 文档;topFrame 在 top 文档。
 * target 自身矩形 (5,7,10,10) → 中心 (10,12);midFrame 偏移含 border(2,3);
 * topFrame 偏移含 border(1,4)。
 */
function nestedFrames(hitInner: (target: FakeNode, overlay: FakeNode) => FrameOcclusionNode | null) {
  const overlay = fakeNode('overlay', null, { left: 0, top: 0, width: 10, height: 10 });
  const target = fakeNode('target', null, { left: 5, top: 7, width: 10, height: 10 });
  const childDoc = fakeDoc('child');
  const midDoc = fakeDoc('mid');
  const topDoc = fakeDoc('top');
  const midFrame = fakeNode('midFrame', midDoc, { left: 100, top: 50, width: 200, height: 150 }, {
    clientLeft: 2,
    clientTop: 3,
  });
  const topFrame = fakeNode('topFrame', topDoc, { left: 500, top: 300, width: 400, height: 300 }, {
    clientLeft: 1,
    clientTop: 4,
  });
  target.ownerDocument = childDoc;
  overlay.ownerDocument = childDoc;
  childDoc.defaultView.frameElement = midFrame;
  midDoc.defaultView.frameElement = topFrame;
  topDoc.defaultView.frameElement = null;
  childDoc.elementFromPoint = (x, y) => {
    childDoc.hits.push({ x, y });
    return hitInner(target, overlay);
  };
  // 中间层:某点落在 midFrame 上才继续下潜
  midDoc.elementFromPoint = (x, y) => {
    midDoc.hits.push({ x, y });
    return x === 112 && y === 65 ? midFrame : overlay;
  };
  // 顶层:目标点落在 topFrame 上
  topDoc.elementFromPoint = (x, y) => {
    topDoc.hits.push({ x, y });
    return x === 613 && y === 369 ? topFrame : overlay;
  };
  return { target, overlay, childDoc, midDoc, topDoc, midFrame, topFrame };
}

test('E05:顶层只命中 iframe 不再放行 —— iframe 内部 overlay 覆盖目标判为遮挡', () => {
  // 原缺陷直接复现:顶层命中 topFrame(旧实现到此就返回"未遮挡"),但 child 文档命中 overlay
  const f = nestedFrames((_target, overlay) => overlay);
  assert.equal(occludedAcrossFrames(f.target, 613, 369), true, 'iframe 内 overlay 必须判为遮挡');
  // 顶层确实只命中 iframe,证明失败点来自内层检查而不是顶层
  assert.deepEqual(f.topDoc.hits, [{ x: 613, y: 369 }]);
});

test('E05:逐层命中目标链返回未遮挡,嵌套边框/多层偏移坐标一致', () => {
  const f = nestedFrames((target) => target);
  assert.equal(occludedAcrossFrames(f.target, 613, 369), false);
  // 顶层坐标 → 扣除 topFrame 原点+border → mid 坐标 → 再扣 midFrame → child 坐标
  assert.deepEqual(f.topDoc.hits, [{ x: 613, y: 369 }], '顶层用自己的文档坐标');
  assert.deepEqual(f.midDoc.hits, [{ x: 112, y: 65 }], '中间层坐标 = 顶层 - (frame 原点 + clientLeft/Top)');
  assert.deepEqual(f.childDoc.hits, [{ x: 10, y: 12 }], '最内层坐标 = 元素自身矩形中心(嵌套偏移逐层扣完)');
});

test('E05:中间层命中遮挡物(第二层 iframe 被盖)同样判为遮挡', () => {
  const f = nestedFrames((target) => target);
  f.midDoc.elementFromPoint = () => f.overlay;
  assert.equal(occludedAcrossFrames(f.target, 613, 369), true, '中间层被盖必须判为遮挡');
  assert.deepEqual(f.childDoc.hits, [], '中间层已遮挡时不再向内层下潜');
});

test('E05:无法确定不冒称未遮挡(命中测试缺失/返回 null/抛异常)', () => {
  const f = nestedFrames((target) => target);
  // child 文档没有 elementFromPoint → 无法确定 → 按遮挡处理
  const noProbe = fakeDoc('noProbe');
  noProbe.defaultView.frameElement = null;
  f.target.ownerDocument = noProbe;
  assert.equal(occludedAcrossFrames(f.target, 613, 369), true, '缺少命中测试不得视为未遮挡');

  // 恢复 child 文档,但命中点为空(视口外/无元素)
  f.target.ownerDocument = f.childDoc;
  f.childDoc.elementFromPoint = () => null;
  assert.equal(occludedAcrossFrames(f.target, 613, 369), true, '命中 null 不得视为未遮挡');

  // elementFromPoint 抛异常(视口外坐标在浏览器里可能抛)
  f.childDoc.elementFromPoint = () => {
    throw new Error('out of viewport');
  };
  assert.equal(occludedAcrossFrames(f.target, 613, 369), true, '命中测试抛异常不得视为未遮挡');
});

test('E05:frameElement 跨源访问抛异常时按遮挡处理(不把异常抛给调用方)', () => {
  const doc = fakeDoc('doc');
  const target = fakeNode('target', doc, { left: 10, top: 20, width: 10, height: 10 });
  Object.defineProperty(doc, 'defaultView', {
    value: {
      get frameElement(): FrameOcclusionNode | null {
        throw new Error('SecurityError: blocked a frame with origin');
      },
    },
  });
  assert.equal(occludedAcrossFrames(target, 15, 25), true);
});

test('E05:非 iframe 元素仍按自身文档命中判定(单层语义不变)', () => {
  const doc = fakeDoc('doc');
  const target = fakeNode('target', doc, { left: 10, top: 20, width: 10, height: 10 });
  const overlay = fakeNode('overlay', doc, { left: 0, top: 0, width: 10, height: 10 });
  doc.elementFromPoint = () => target;
  assert.equal(occludedAcrossFrames(target, 15, 25), false);
  doc.elementFromPoint = () => overlay;
  assert.equal(occludedAcrossFrames(target, 15, 25), true);
});

test('E05:content 动作 resolve 真实接线改用逐层判定(顶层命中目标=未遮挡,命中 overlay=遮挡)', async () => {
  const h = await createHarness(
    '<!doctype html><html><body><input id="f" value="seed"><div id="overlay"></div></body></html>',
  );
  const input = h.document.querySelector('#f');
  const overlay = h.document.querySelector('#overlay');
  const resolve = () => h.dispatch({ type: 'ai-sidebar/page-action', action: 'resolve', selector: '#f' });

  h.document.elementFromPoint = () => input;
  const clear = await resolve();
  assert.equal(clear?.ok, true);
  assert.equal(clear?.occluded, false, '命中目标自身必须判为未遮挡');

  h.document.elementFromPoint = () => overlay;
  const blocked = await resolve();
  assert.equal(blocked?.occluded, true, '命中 overlay 必须判为遮挡(降级合成,不送可信输入)');

  // 命中测试不可用(视口外/异常)→ 同样按遮挡处理,绝不冒称未遮挡
  h.document.elementFromPoint = () => {
    throw new Error('out of viewport');
  };
  const unknown = await resolve();
  assert.equal(unknown?.occluded, true, '不可判定时不得报 occluded=false');
});

test('E05:content 真实接线跨 frame 链 —— 顶层命中 frame 但子文档命中 overlay 必须报遮挡', async () => {
  const h = await createHarness(
    '<!doctype html><html><body><input id="f" value="seed"><div id="overlay"></div></body></html>',
  );
  const win = h.window as { frameElement?: unknown };
  const input = h.document.querySelector('#f');
  const overlay = h.document.querySelector('#overlay');
  // 本页位于一个 iframe 中:frame 元素 (500,300) + border (1,4),父文档命中它
  const parentDoc = { elementFromPoint: () => frameEl };
  const frameEl = {
    ownerDocument: parentDoc,
    clientLeft: 1,
    clientTop: 4,
    getBoundingClientRect: () => ({ left: 500, top: 300, width: 400, height: 300 }),
    contains: (node: unknown) => node === frameEl,
  };
  Object.defineProperty(win, 'frameElement', { value: frameEl, configurable: true });
  try {
    // 子文档(本页)命中 overlay:旧实现只查顶层 frame → 误报"未遮挡"
    h.document.elementFromPoint = () => overlay;
    const blocked = await h.dispatch({ type: 'ai-sidebar/page-action', action: 'resolve', selector: '#f' });
    assert.equal(blocked?.occluded, true, 'iframe 内 overlay 必须判为遮挡,不得只凭顶层命中 frame 放行');

    // 子文档命中目标自身:逐层都命中目标链 → 未遮挡
    h.document.elementFromPoint = () => input;
    const clear = await h.dispatch({ type: 'ai-sidebar/page-action', action: 'resolve', selector: '#f' });
    assert.equal(clear?.occluded, false, '逐层都命中目标时不得误报遮挡');
  } finally {
    delete (win as { frameElement?: unknown }).frameElement;
  }
});
