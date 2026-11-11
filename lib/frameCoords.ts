/**
 * iframe 内元素的**顶层视口坐标**(纯逻辑,node 可测)。
 *
 * 元素在子文档里 `getBoundingClientRect()` 返回的是**该子文档视口**坐标;CDP 的
 * `Input.dispatchMouseEvent` 用的是**顶层**视口坐标。直接把子文档坐标当顶层用,只要 iframe
 * 不在 (0,0) 就会点到错误位置(同源 iframe 里的字段因此"能发现却点不准")。
 * 故必须逐层叠加 frame 偏移与边框(clientLeft/clientTop)。
 */

export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface FrameHostLike {
  getBoundingClientRect(): RectLike;
  /** iframe 边框宽度(内容视口原点相对 border box 的偏移) */
  clientLeft?: number;
  clientTop?: number;
  ownerDocument?: { defaultView?: { frameElement?: FrameHostLike | null } | null } | null;
}

/** 元素在顶层视口中的矩形;元素不在 iframe 内时等于其自身 getBoundingClientRect() */
export function topViewportRect(el: FrameHostLike): RectLike {
  const own = el.getBoundingClientRect();
  let rect: RectLike = { left: own.left, top: own.top, width: own.width, height: own.height };
  let frame = el.ownerDocument?.defaultView?.frameElement ?? null;
  let guard = 0;
  while (frame && guard < 20) {
    const fr = frame.getBoundingClientRect();
    rect = {
      left: rect.left + fr.left + (frame.clientLeft ?? 0),
      top: rect.top + fr.top + (frame.clientTop ?? 0),
      width: rect.width,
      height: rect.height,
    };
    frame = frame.ownerDocument?.defaultView?.frameElement ?? null;
    guard += 1;
  }
  return rect;
}
