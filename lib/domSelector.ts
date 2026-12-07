/**
 * 选择器分段的纯逻辑(可单测)。
 *
 * 用途:`read_element` / `read_page mode=tree` 的 `root`/`selector` 需要"跨开放 shadow root"
 * 逐段下潜,而**分段必须引号/括号感知** —— 属性值里带空格是常见写法:
 *   `[aria-label="Save changes"]` 按空白硬切会变成 `[aria-label="Save` 与 `changes"]`,
 * 两段都匹配不到,于是"影子树内的这类选择器永远读不到"(光 DOM 有回退路径,故只在影子里暴露)。
 */

export type SelectorCombinator = ' ' | '>' | '+' | '~';

export interface SelectorStep {
  combinator: SelectorCombinator | null;
  selector: string;
}

/** 组合器和分组逗号只在引号、方括号和圆括号之外生效。 */
function* topLevelCharacters(selector: string): Generator<[number, string]> {
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < selector.length; i += 1) {
    const ch = selector[i]!;
    if (ch === '\\') {
      const escape = /^[\da-f]{1,6}(?:\r\n|[\t\n\f\r ])?/i.exec(selector.slice(i + 1));
      i += escape?.[0].length ?? 1;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '[' || ch === '(') {
      depth += 1;
      continue;
    }
    if (ch === ']' || ch === ')') {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (depth === 0) yield [i, ch];
  }
}

/** 按后代组合器(空白)切分,保留既有调用方看到的显式组合器文本。 */
export function splitSelectorSegments(selector: string): string[] {
  const segments: string[] = [];
  let start = 0;
  for (const [index, ch] of topLevelCharacters(selector)) {
    if (!/\s/.test(ch)) continue;
    if (index > start) segments.push(selector.slice(start, index));
    start = index + 1;
  }
  if (start < selector.length) segments.push(selector.slice(start));
  return segments;
}

export function splitSelectorGroups(selector: string): string[] {
  const groups: string[] = [];
  let start = 0;
  let previousIndex = -1;
  let trailingSpace = 0;
  for (const [index, ch] of topLevelCharacters(selector)) {
    if (ch === ',') {
      if (index - trailingSpace > start) groups.push(selector.slice(start, index - trailingSpace));
      start = index + 1;
      trailingSpace = 0;
    } else if (/[\t\n\f\r ]/.test(ch)) {
      if (index === start) start += 1;
      else trailingSpace = index === previousIndex + 1 ? trailingSpace + 1 : 1;
    } else {
      trailingSpace = 0;
    }
    previousIndex = index;
  }
  if (previousIndex !== selector.length - 1) trailingSpace = 0;
  if (start < selector.length - trailingSpace) groups.push(selector.slice(start, selector.length - trailingSpace));
  return groups;
}

export function parseSelectorSteps(selector: string): SelectorStep[] {
  const steps: SelectorStep[] = [];
  let start = 0;
  let combinator: SelectorCombinator | null = null;
  for (const [index, ch] of topLevelCharacters(selector)) {
    const explicit = ch === '>' || ch === '+' || ch === '~';
    if (!explicit && !/[\t\n\f\r ]/.test(ch)) continue;
    if (index > start) {
      steps.push({ combinator, selector: selector.slice(start, index) });
      combinator = ' ';
    }
    if (explicit && steps.length > 0) combinator = ch;
    start = index + 1;
  }
  if (start < selector.length) steps.push({ combinator, selector: selector.slice(start) });
  return steps;
}
