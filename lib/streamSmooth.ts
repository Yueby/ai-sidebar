/**
 * 流式消息渲染纯计算工具(零浏览器依赖，便于 Node 单测)：
 * 1. nextRevealLength: rAF 自适应平滑追赶步长，消除 SSE 批量吐包导致的“一段一段”顿挫感；
 * 2. splitMarkdownBlocks: 按顶层块切分 Markdown，冻结已闭合块、流式期间只重解析尾部活跃块。
 */

/** 单帧最短/最长步长钳位(ms)：防后台标签挂起导致单帧 dt 异常 */
const MIN_FRAME_MS = 8;
const MAX_FRAME_MS = 50;
const BASE_FRAME_MS = 16.67;
/** 积压超过该阈值(如从后台切回)时快进到接近末尾再缓动收尾，避免长时间拖尾 */
const FAST_FORWARD_THRESHOLD = 600;
const FAST_FORWARD_TAIL = 48;

/** 若切点恰好落在 UTF-16 高代理字符后(会拆断 emoji)，再前进一步补全代理对 */
function alignSurrogatePair(text: string, index: number): number {
  if (index <= 0 || index >= text.length) return index;
  const prevCode = text.charCodeAt(index - 1);
  if (prevCode >= 0xd800 && prevCode <= 0xdbff) {
    return Math.min(text.length, index + 1);
  }
  return index;
}

/**
 * 计算下一帧应揭示的字符长度：
 * - 积压少时每帧稳步推进 1~2 字；
 * - 积压多时按指数比例匀减速追赶(每 16.67ms 约推进积压的 24%)；
 * - 积压超大时快进到末尾附近再平滑收尾。
 */
export function nextRevealLength(text: string, displayed: number, dtMs: number): number {
  const target = text.length;
  if (displayed >= target) return target;
  const safeDisplayed = Math.max(0, displayed);
  const backlog = target - safeDisplayed;

  if (backlog > FAST_FORWARD_THRESHOLD) {
    return alignSurrogatePair(text, target - FAST_FORWARD_TAIL);
  }

  const dt = Math.min(Math.max(dtMs, MIN_FRAME_MS), MAX_FRAME_MS);
  const frames = dt / BASE_FRAME_MS;
  const minStep = Math.max(1, Math.round(1.5 * frames));
  const chaseStep = Math.ceil(backlog * (1 - Math.pow(0.76, frames)));
  const next = Math.min(target, safeDisplayed + Math.max(minStep, chaseStep));
  return alignSurrogatePair(text, next);
}

/** 引用式链接或脚注定义(如 `[id]: https://...` / `[^1]: ...`)存在时回退整篇解析，保证 100% CommonMark 正确性 */
const LINK_REF_DEF_RE = /^\s{0,3}\[[^\]]+\]:\s+/m;
const FENCE_OPEN_RE = /^\s{0,3}(`{3,}|~{3,})/;
const ORDERED_LIST_RE = /^\s{0,3}\d+[.)]\s+/;
const BULLET_LIST_RE = /^\s{0,3}[-*+]\s+/;
const BLOCKQUOTE_RE = /^\s{0,3}>/;
const INDENTED_CONTINUATION_RE = /^(?: {2,}|\t)/;

/**
 * 将 Markdown 文本拆分为顶层块(用于流式冻结已完成块、仅重解析尾部活跃块)：
 * - 严格感知 ``` / ~~~ 代码围栏，绝不在代码块中间切分；
 * - 遇到空行后若下一非空行是缩进续行或有序列表项，不切分(防破坏列表缩进或重置编号)；
 * - 含引用式链接/脚注定义时返回整段 `[content]`。
 */
export function splitMarkdownBlocks(content: string): string[] {
  if (!content) return [];
  if (LINK_REF_DEF_RE.test(content)) return [content];

  const lines = content.split('\n');
  const blocks: string[] = [];
  let current: string[] = [];
  let fenceChar: string | null = null;
  let fenceLen = 0;
  let sawBlankSinceContent = false;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;

    if (fenceChar) {
      current.push(line);
      const closeRe = new RegExp(`^\\s{0,3}${fenceChar}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }

    const isBlank = /^\s*$/.test(line);
    if (isBlank) {
      if (current.length > 0) {
        current.push(line);
        sawBlankSinceContent = true;
      }
      continue;
    }

    if (sawBlankSinceContent && current.length > 0) {
      const blockHead = current[0] ?? '';
      const shouldKeepAttached =
        INDENTED_CONTINUATION_RE.test(line) ||
        ORDERED_LIST_RE.test(line) ||
        // 松散列表 / 带空行的引用:同类标记续接,避免拆成多个 <ul> / <blockquote>
        (BULLET_LIST_RE.test(line) && (BULLET_LIST_RE.test(blockHead) || ORDERED_LIST_RE.test(blockHead))) ||
        (BLOCKQUOTE_RE.test(line) && BLOCKQUOTE_RE.test(blockHead));
      if (!shouldKeepAttached) {
        const flushed = current.join('\n').trimEnd();
        if (flushed) blocks.push(flushed);
        current = [];
      }
      sawBlankSinceContent = false;
    }

    const fenceOpen = FENCE_OPEN_RE.exec(line);
    if (fenceOpen) {
      fenceChar = fenceOpen[1]![0]!;
      fenceLen = fenceOpen[1]!.length;
    }

    current.push(line);
  }

  const tail = current.join('\n').trimEnd();
  if (tail) blocks.push(tail);
  return blocks.length > 0 ? blocks : [content];
}
