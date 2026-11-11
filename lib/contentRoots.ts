/**
 * 正文抽取根选择(纯逻辑,node 可测)。
 *
 * 背景:旧实现 `document.querySelector('article, main, [role="main"]')` 只取文档序第一个根,
 * 且 Readability 门控通过时独占整条抽取链 —— 列表 + 详情这类**并列多面板页**只会读到列表,
 * 详情面板被静默丢掉(续读同一份单篇来源,offset 也补不出来)。
 *
 * 契约:
 * ① 候选根取**全部**最外层可见节点(去嵌套:article 套在 main 里只算 main);
 * ② 候选全不可见时返回空(调用方回退 body;隐藏文本由渲染层的可见性过滤排除,不拼接);
 * ③ 多根 = 多面板页,Readability 单篇抽取不适用,交回多根手写提取。
 */

export interface RootCandidate<T> {
  el: T;
  hidden: boolean;
}

/**
 * 从候选根中挑出最外层、可见的内容根。
 * contains(a, b) = a 包含 b(真实 DOM 传 (a, b) => a.contains(b))。
 */
export function selectContentRoots<T>(
  candidates: readonly RootCandidate<T>[],
  contains: (a: T, b: T) => boolean,
): T[] {
  const visible = candidates.filter((c) => !c.hidden).map((c) => c.el);
  if (visible.length === 0) return [];
  const top = visible.filter((el) => !visible.some((other) => other !== el && contains(other, el)));
  return top.length > 0 ? top : visible;
}
