/**
 * E08 回归:稳定等待的 root 必须每轮重新按 selector 解析。
 *
 * 缺陷(原实现):`rootEl` 在进入采样前只解析一次;SPA 用同 ID 新节点替换 root 后,
 * 采样继续读**已游离的旧节点** —— 等不到新内容、误判"稳定"把旧文本当结果返回,
 * 且 root 消失时也不报错(读旧快照继续跑,最终返回过期正文)。
 *
 * 修复契约:
 * ① 每次 sample(首提/过薄重试/每轮稳定等待)重新按 root selector 解析;
 * ② root 消失 → 明确 error(不 fallback 整页、不读游离旧节点);
 * ③ waitText / offset 与最后一轮真实节点一致(同 ID 替换后读到新内容,offset 相对新内容)。
 *
 * 边界:linkedom + harness mock;真实 DOM 树 + 真实 content 接线,不是 Chrome 实测。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createHarness } from './helpers/content-harness';

const READ_PAGE = 'ai-sidebar/read-page';

function readRoot(
  h: Awaited<ReturnType<typeof createHarness>>,
  opts: { waitStableMs?: number; waitText?: string; offset?: number } = {},
): Promise<any> {
  return h.dispatch({
    type: READ_PAGE,
    section: 'head',
    offset: opts.offset ?? 0,
    root: '#root',
    waitStableMs: opts.waitStableMs ?? 0,
    waitText: opts.waitText,
  });
}

/** 同 ID 替换 root 节点(SPA 常见:整块重渲染) */
function replaceRoot(h: Awaited<ReturnType<typeof createHarness>>, text: string): void {
  const old = h.document.querySelector('#root');
  const next = h.document.createElement('div');
  next.id = 'root';
  next.textContent = text;
  old.parentNode.replaceChild(next, old);
}

const LONG_NEW = `NEW-${'x'.repeat(300)}`;

test('E08:等待期间同 ID 替换后读到新节点内容(waitText 命中新文本)', async () => {
  const h = await createHarness('<!doctype html><html><body><div id="root">OLD</div></body></html>');
  // 初始文本过薄(<200)→ 稳定等待继续采样;550ms 时整块替换为同 ID 新节点
  setTimeout(() => replaceRoot(h, LONG_NEW), 550);
  const res = await readRoot(h, { waitStableMs: 1500, waitText: 'NEW-' });
  assert.ok(!res.error, `不得报错:${String(res.error ?? '')}`);
  assert.match(String(res.text), /NEW-/, '必须读到替换后的新节点,不能返回游离旧节点的 OLD');
  assert.ok(!String(res.text).includes('OLD'), '不得把旧节点当快照返回');
});

test('E08:等待期间 root 消失 → 明确 error,不回退整页、不返回旧快照', async () => {
  const h = await createHarness(
    '<!doctype html><html><body><div id="root">OLD</div><p>WHOLE-PAGE-TEXT</p></body></html>',
  );
  const root = h.document.querySelector('#root');
  setTimeout(() => root.remove(), 550);
  const res = await readRoot(h, { waitStableMs: 1500, waitText: 'NEW-' });
  assert.match(String(res.error ?? ''), /disappeared from the page while sampling/, 'root 消失必须明确报错');
  assert.equal(res.text, '', '不得返回游离旧节点的文本');
  assert.ok(!String(res.text).includes('WHOLE-PAGE-TEXT'), '绝不回退整页');
});

test('E08:同 ID 替换后 offset 以新节点为准(waitText 与窗口一致)', async () => {
  const h = await createHarness('<!doctype html><html><body><div id="root">OLD</div></body></html>');
  setTimeout(() => replaceRoot(h, LONG_NEW), 550);
  const res = await readRoot(h, { waitStableMs: 1500, waitText: 'NEW-', offset: 4 });
  assert.ok(!res.error, `不得报错:${String(res.error ?? '')}`);
  assert.equal(res.windowStart, 4, 'offset 相对新节点全文,不从旧节点/整页起算');
  assert.equal(res.text, LONG_NEW.slice(4, 4 + String(res.text).length));
  assert.ok(String(res.text).startsWith('x'), '窗口必须落在替换后的新内容上');
  assert.ok(!String(res.text).includes('OLD'));
});
