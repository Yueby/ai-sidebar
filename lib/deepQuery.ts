/**
 * 跨开放 shadow root 的选择器查询(DOM 层;分段规则见 domSelector)。
 *
 * 从 entrypoints/content.ts 的 main() 闭包抽出:无闭包状态,只依赖全局 `document`。
 */
import { parseSelectorSteps, splitSelectorGroups, type SelectorStep } from './domSelector';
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

function matchStep(scope: ParentNode, { combinator, selector }: SelectorStep): Element[] {
  switch (combinator) {
    case '>': {
      const ownRoot = (scope as Element).shadowRoot;
      const children = ownRoot ? [...scope.children, ...ownRoot.children] : [...scope.children];
      return children.filter((el) => el.matches(selector));
    }
    case '+': {
      const sibling = (scope as Element).nextElementSibling;
      return sibling?.matches(selector) ? [sibling] : [];
    }
    case '~': {
      const matched: Element[] = [];
      for (let sibling = (scope as Element).nextElementSibling; sibling; sibling = sibling.nextElementSibling) {
        if (sibling.matches(selector)) matched.push(sibling);
      }
      return matched;
    }
    default:
      return queryWithin(scope, selector);
  }
}

/** 仅后代组合器可裁掉被祖先覆盖的 scope,其它组合器需要保留全部起点。 */
function groupDescendDeep(selector: string): Element[] {
  const results = new Set<Element>();
  try {
    for (const group of splitSelectorGroups(selector)) {
      const steps = parseSelectorSteps(group);
      const [first, ...rest] = steps;
      if (!first) continue;
      let matched = queryWithin(document, first.selector);
      for (const step of rest) {
        if (matched.length === 0) break;
        const scopes = step.combinator === ' ' ? uniqueTopScopes(matched) : new Set(matched);
        matched = [];
        for (const scope of scopes) {
          for (const el of matchStep(scope, step)) matched.push(el);
        }
      }
      for (const el of matched) results.add(el);
    }
  } catch {
    return [];
  }
  return [...results];
}
