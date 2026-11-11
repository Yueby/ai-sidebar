/**
 * 跨开放 shadow root 的选择器查询(DOM 层;分段规则见 domSelector)。
 *
 * 从 entrypoints/content.ts 的 main() 闭包抽出:无闭包状态,只依赖全局 `document`。
 */
import { splitSelectorSegments } from './domSelector';
import { parentAcrossShadow } from './pageVisibility';

/** 收集一个子树内所有元素,含其后代的开放 shadow root(选择器匹配要跨边界) */
function queryWithin(root: ParentNode, selector: string): Element[] {
  const out: Element[] = [];
  const collect = (node: ParentNode): void => {
    // 入参自身可能就是 shadow 宿主:它的 querySelectorAll 只看光 DOM 子节点,
    // 宿主光 DOM 为空时(常见)不显式下潜就永远查不到 shadow 内部(曾致 #host p 全败)
    const ownRoot = (node as Element).shadowRoot;
    if (ownRoot) collect(ownRoot);
    for (const el of Array.from(node.querySelectorAll('*'))) {
      if (el.matches(selector)) out.push(el);
      if (el.shadowRoot) collect(el.shadowRoot);
    }
  };
  collect(root);
  return out;
}

/** 合法 CSS selector 判定(querySelectorDeep 内部 catch 会把非法 selector 归为 not-found) */
export function isValidCssSelector(selector: string): boolean {
  try {
    document.querySelector(selector);
    return true;
  } catch {
    return false;
  }
}

/**
 * 深度查询(单读):光 DOM 原生命中即返回 —— 深层后代选择器不再走分段跨 shadow 扫描
 * (那是多匹配路径的活,单读只要第一个).原生查不到(典型是 `#host p` 这类跨 shadow
 * 后代)再按段逐层下潜。
 */
export function querySelectorDeep(selector: string): Element | null {
  try {
    const native = document.querySelector(selector);
    if (native) return native;
  } catch {
    return null; // 非法 selector:与旧行为一致按 not-found 处理
  }
  return groupDescendDeep(selector)[0] ?? null;
}

/**
 * 本轮匹配去重 + 丢弃被同轮其它 scope 包含的 scope。
 * 嵌套后代选择器(`div div div …`)下,同名祖先会把同一子树重复展开成组合级路径
 * (30 层 div / 6 段曾达 76 万次 querySelectorAll);祖先 scope 的扫描结果已覆盖其
 * 后代的全部匹配,去掉冗余 scope 不改变匹配集合与顺序,只把工作量压到每轮 O(匹配数)。
 */
function uniqueTopScopes(matched: Element[]): Element[] {
  const unique = Array.from(new Set(matched));
  if (unique.length < 2) return unique;
  const scopeSet = new Set(unique);
  return unique.filter((el) => {
    for (let ancestor = parentAcrossShadow(el); ancestor; ancestor = parentAcrossShadow(ancestor)) {
      if (scopeSet.has(ancestor)) return false;
    }
    return true;
  });
}

/**
 * 多匹配:当前文档 querySelectorAll + 跨 shadow 分段下潜(**与 querySelectorDeep 同一算法**)。
 * 顺序确定、去重。`#shadow-host p` 这类后代选择器在影子树内必须能取到**全部**匹配 ——
 * 旧实现只做 `el.matches(整串)`,影子内的匹配恒为 false → 单读成功、批量零项。
 */
export function querySelectorAllDeep(selector: string): Element[] {
  const out: Element[] = [];
  const seen = new Set<Element>();
  const add = (el: Element): void => {
    if (seen.has(el)) return;
    seen.add(el);
    out.push(el);
  };
  try {
    for (const el of Array.from(document.querySelectorAll(selector))) add(el);
  } catch {
    return out; // 非法 selector:与单读一样按 not-found 处理
  }
  groupDescendDeep(selector).forEach(add);
  return out;
}

/** 分段跨 shadow 下潜(多匹配路径);中间轮去冗余 scope,工作量有界;最后一段是结果,只按身份去重 */
function groupDescendDeep(selector: string): Element[] {
  const segments = splitSelectorSegments(selector);
  if (segments.length < 2) {
    // 单段:可能是 shadow 内部的元素
    try {
      return queryWithin(document, selector);
    } catch {
      return []; // 非法 selector:已回退空结果
    }
  }
  let scopes: ParentNode[] = [document];
  let matched: Element[] = [];
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    matched = [];
    for (const scope of scopes) {
      try {
        matched.push(...queryWithin(scope, segment));
      } catch {
        return [];
      }
    }
    if (matched.length === 0) return [];
    // 中间段的 matched 只是下一轮的扫描范围 → 可裁掉被祖先 scope 覆盖的重复子树;
    // 最后一段是**结果本身** → 只按身份去重:外层 `.item` 内嵌内层 `.item` 两项都要,
    // 祖先裁剪会把合法的嵌套匹配删掉(shadow 内原生 querySelectorAll 无法补回)。
    matched =
      i === segments.length - 1 ? Array.from(new Set(matched)) : uniqueTopScopes(matched);
    scopes = matched;
  }
  return matched;
}
