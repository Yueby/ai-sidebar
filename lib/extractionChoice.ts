/**
 * 语义抽取 vs 手写可见正文的取舍(纯逻辑,node 可测)。
 *
 * 背景:单 `<main>` 内推广 `<aside>` 与真正正文并列时,Readability 可能只抽到推广
 * (结果过薄),而手写路径按可见语义根渲染能拿到完整正文。多根旁路修不了这种单根内选错。
 *
 * 边界(避免普通 article 页丢失 Readability 的降噪):
 * ① 手写无内容 → 保留语义;语义为空 → 用手写;
 * ② 只有语义**过薄**且手写明显更长时才回退 —— 语义不薄时不换,防止把导航/评论等
 *    被 Readability 降噪掉的正文重新拼进来。
 */
import { isThinText } from './pageTextWindow';

export interface ExtractionCandidate {
  text: string;
}

/** 手写可见语义正文是否应取代 Readability 结果 */
export function preferHandwrittenExtraction(
  semantic: ExtractionCandidate,
  hand: ExtractionCandidate,
): boolean {
  const sem = semantic.text.trim();
  const manual = hand.text.trim();
  if (!manual) return false;
  if (!sem) return true;
  if (!isThinText(sem)) return false;
  if (isThinText(manual)) return false;
  return manual.length - sem.length >= 200;
}
