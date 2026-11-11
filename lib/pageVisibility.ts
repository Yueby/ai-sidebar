/**
 * 页面元素可见性判定(DOM 层,依赖 getComputedStyle;只供 content script 与其测试使用)。
 *
 * 从 entrypoints/content.ts 的 main() 闭包抽出:缓存是**模块级单例**,语义与原先闭包内
 * 的 `let` 完全一致(每个 content script 实例一份)。
 */

/**
 * 计算样式可见性缓存:只保证**单次提取采样**内每个元素一次 getComputedStyle。
 * 绝不能跨请求/跨采样长期持有 —— 同一节点 visible→hidden→visible 切换后旧结论会一直命中
 * (曾致隐藏内容泄漏/漏读)。每次读取入口与重试/稳定等待每轮调用 resetVisibilitySample()。
 */
let visibilityCache = new WeakMap<Element, boolean>();
/** 祖先链隐藏结论缓存(每采样一份):避免每个后代都重走整条祖先链 */
let ancestorHiddenCache = new WeakMap<Element, boolean>();

/** 丢弃上一次采样的可见性结论,下一轮重新按当前 DOM 判定 */
export function resetVisibilitySample(): void {
  visibilityCache = new WeakMap();
  ancestorHiddenCache = new WeakMap();
}

/** 跨 shadow 边界取父元素:shadow root 的直接子节点 parentElement 为 null,改走 host */
export function parentAcrossShadow(node: Element): Element | null {
  if (node.parentElement) return node.parentElement;
  const root = typeof node.getRootNode === 'function' ? node.getRootNode() : null;
  const host = root && (root as ShadowRoot).host;
  return host ?? null;
}

/**
 * 祖先链(含 shadow host)是否使其不渲染:结构性隐藏([hidden]/[aria-hidden])或
 * 计算样式 display:none / opacity:0。
 * 关键:getComputedStyle(后代) 仍报后代自身的 display(浏览器语义),只看目标自身
 * 会把隐藏面板正文当成可见返回。visibility 可被子级覆盖,故只在目标自身上查(见 isHidden)。
 */
function hiddenByAncestors(el: Element): boolean {
  const cached = ancestorHiddenCache.get(el);
  if (cached !== undefined) return cached;
  const parent = parentAcrossShadow(el);
  let hidden = false;
  if (parent) {
    if (parent.matches('script, style, template, noscript, [hidden], [aria-hidden="true"]')) {
      hidden = true;
    } else {
      const style = getComputedStyle(parent);
      hidden = style.display === 'none' || style.opacity === '0' || hiddenByAncestors(parent);
    }
  }
  ancestorHiddenCache.set(el, hidden);
  return hidden;
}

/** 隐藏判定:祖先链上的结构性隐藏([hidden]/[aria-hidden] 等)+ 计算样式(含祖先与 shadow host) */
export function isHidden(el: Element): boolean {
  const cached = visibilityCache.get(el);
  if (cached !== undefined) return cached;
  let hidden =
    el.closest('script, style, template, noscript, [hidden], [aria-hidden="true"]') !== null;
  if (!hidden) {
    const style = getComputedStyle(el);
    hidden =
      style.display === 'none' ||
      style.visibility === 'hidden' ||
      style.opacity === '0' ||
      hiddenByAncestors(el);
  }
  visibilityCache.set(el, hidden);
  return hidden;
}
