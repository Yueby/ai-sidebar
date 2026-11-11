/**
 * 行内 Markdown 片段渲染(纯逻辑,node 可测)。
 *
 * 手写抽取路径的 img/a 分支必须与语义路径(dom-to-semantic-markdown)一致,否则
 * emoji(常写在 img alt)与 status 链接会在段落/列表/单元格里整段丢失(Readability
 * 门控在多根页面上让位手写路径时尤其明显)。
 *
 * 只使用**真实**信息:无 href 的伪 link 不编造 URL;data:/javascript: 等不安全 src
 * 只留 alt 文本。
 */

export interface InlineImageLike {
  alt?: string | null;
  title?: string | null;
  /** 已解析的展示源(currentSrc || src);调用方负责取属性 */
  src?: string | null;
}

/** 允许出现在 Markdown 图片里的 src 前缀(绝对 http(s)、站内相对路径、页内锚点) */
const SAFE_SRC = /^(https?:|\/|\.\/|\.\.\/|#)/i;

/** 行内图片 → Markdown:alt 作文字,src 仅取安全协议(不引入 data:/javascript:) */
export function renderInlineImage(img: InlineImageLike): string {
  const alt = (img.alt || img.title || '').replace(/[\r\n]+/g, ' ').trim();
  const rawSrc = (img.src ?? '').trim();
  return SAFE_SRC.test(rawSrc) ? `![${alt}](${rawSrc})` : alt;
}

/** 行内链接 → Markdown:仅用真实 href(无 href 的伪 link 只留文本,不编造 URL) */
export function renderInlineAnchor(href: string | null | undefined, inner: string): string {
  const h = (href ?? '').trim();
  if (!h || /^javascript:/i.test(h)) return inner;
  const text = inner.trim() || h;
  return `[${text}](${h})`;
}
