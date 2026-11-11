/**
 * iframe 内元素的**逐层遮挡判定**(纯逻辑,node 可测)。
 *
 * 只把目标映射成最外层 frame 元素、在顶层文档做一次 `elementFromPoint`,只证明"这一点落在
 * 该 iframe 上",**不能**证明它落在 iframe 内部的目标元素上:iframe 内部自己的 overlay
 * (遮罩/浮层/固定头)依旧会吃掉这次可信点击或把 fill 焦点移到 overlay 上。
 * 因此必须沿 frame 链逐层检查:**每一层用自己的文档做命中测试**,且坐标逐层换算
 * (扣掉 frame 的 border box 原点 + clientLeft/clientTop,与 topViewportRect 同一口径)。
 *
 * 不确定即按遮挡处理(不能冒称"未遮挡"):拿不到文档/命中测试、点外视口(elementFromPoint
 * 返回 null 或抛异常)都返回 true —— 上层据此降级到直接派发到元素的合成路径,
 * 而不是把可信输入点到看不见的 overlay 上。
 */

import type { RectLike } from './frameCoords';

export interface FrameOcclusionNode {
  getBoundingClientRect(): RectLike;
  clientLeft?: number;
  clientTop?: number;
  /** 节点包含关系(unknown 形参以兼容 DOM Element.contains(Node|null)) */
  contains?(node: unknown): boolean;
  ownerDocument?: FrameOcclusionDocument | null;
}

export interface FrameOcclusionDocument {
  elementFromPoint?(x: number, y: number): FrameOcclusionNode | null;
  defaultView?: { frameElement?: FrameOcclusionNode | null } | null;
}

/** frame 链最大层数(与 topViewportRect 同一防环保险) */
const MAX_FRAME_DEPTH = 20;

/** 命中的元素是否代表目标本身(自身/其后代/其祖先:后者兼容 pointer-events 委托) */
function hitCovers(hit: FrameOcclusionNode, target: FrameOcclusionNode): boolean {
  if (hit === target) return true;
  if (typeof target.contains === 'function' && target.contains(hit)) return true;
  if (typeof hit.contains === 'function' && hit.contains(target)) return true;
  return false;
}

/**
 * 顶层视口坐标 (topX, topY) 处的元素是否被遮挡(含 iframe 逐层内部遮挡)。
 * true = 被遮挡或**无法确定**;只有逐层都确认命中目标链时才返回 false。
 */
export function occludedAcrossFrames(
  el: FrameOcclusionNode,
  topX: number,
  topY: number,
): boolean {
  // layers[0] = 元素自身所在文档;向后每层是"包含上一层文档的 frame 元素"
  const layers: { doc: FrameOcclusionDocument | null | undefined; target: FrameOcclusionNode }[] = [
    { doc: el.ownerDocument, target: el },
  ];
  let current = el;
  for (let depth = 0; depth < MAX_FRAME_DEPTH; depth += 1) {
    let frame: FrameOcclusionNode | null = null;
    try {
      frame = current.ownerDocument?.defaultView?.frameElement ?? null;
    } catch {
      // frameElement 跨源访问会抛 SecurityError:链取不全 → 无法判定 → 按遮挡处理
      return true;
    }
    if (!frame) break;
    layers.push({ doc: frame.ownerDocument, target: frame });
    current = frame;
  }
  // 从最外层文档向内逐层:先按本层坐标命中,再扣掉本层 frame 的边框/原点得到内层坐标
  let x = topX;
  let y = topY;
  for (let i = layers.length - 1; i >= 0; i -= 1) {
    const layer = layers[i]!;
    let hit: FrameOcclusionNode | null = null;
    try {
      hit = layer.doc?.elementFromPoint?.(x, y) ?? null;
    } catch {
      // 视口外坐标可能抛异常(而非返回 null):同样按"无法确定"处理
      return true;
    }
    if (!hit || !hitCovers(hit, layer.target)) return true;
    if (i > 0) {
      const rect = layer.target.getBoundingClientRect();
      x -= rect.left + (layer.target.clientLeft ?? 0);
      y -= rect.top + (layer.target.clientTop ?? 0);
    }
  }
  return false;
}
