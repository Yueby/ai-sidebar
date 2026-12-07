import type { Editor } from '@tiptap/core';
import type { DraftFile, DraftImage, PickedElement } from '@/lib/types';
import { elementChipLabel } from '@/lib/elementLabel';
import { escapeXmlAttr, parseAttachedFileTag, parseAttachedImageTag, serializeDraftFileBlock, serializeDraftImageBlock } from '@/lib/attachments';
import type { InlineBadgeAttrs } from './InlineBadge';

/**
 * TipTap 编辑器状态序列化(单遍遍历):
 * inlineBadge → serialized(消息文本内的自闭合 <picked-element …/> 块,单一表示);
 * hardBreak → \n;段落尾追加 \n。
 */

/** 属性值 HTML 转义:防 selector/label 中的引号/尖括号破坏块结构与气泡渲染正则 */
function escapeAttr(value: string): string {
  return value.replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/** 元素徽章的消息文本表示(自闭合块;与 InlineBadge parseHTML/renderHTML 同标签) */
export function serializePickedElementBlock(attrs: {
  elementId: number;
  tabId: number;
  selector: string;
  tagName: string;
  label: string;
}): string {
  return `<picked-element elementId="${attrs.elementId}" tabId="${attrs.tabId}" selector="${escapeAttr(
    attrs.selector,
  )}" tagName="${escapeAttr(attrs.tagName)}" label="${escapeAttr(attrs.label)}" />`;
}

export interface ExtractedEditorState {
  text: string;
  /** 文本内出现的元素标记号集合(诊断/归一化预留) */
  elementIds: Set<number>;
  imageIds: Set<string>;
  fileIds: Set<string>;
}

function extractFromNode(node: unknown, state: ExtractedEditorState): void {
  if (!node || typeof node !== 'object') return;
  const n = node as {
    type?: string;
    text?: string;
    content?: unknown[];
    attrs?: Partial<InlineBadgeAttrs>;
  };
  if (n.type === 'text') {
    state.text += n.text || '';
    return;
  }
  if (n.type === 'hardBreak') {
    state.text += '\n';
    return;
  }
  if (n.type === 'inlineBadge') {
    if (n.attrs) {
      const id = Number(n.attrs.elementId);
      if (Number.isFinite(id) && id > 0) state.elementIds.add(id);
      if (n.attrs.attachmentId) {
        if (n.attrs.badgeType === 'image') state.imageIds.add(n.attrs.attachmentId);
        if (n.attrs.badgeType === 'file') state.fileIds.add(n.attrs.attachmentId);
      }
      state.text += n.attrs.serialized || '';
    }
    return;
  }
  if (Array.isArray(n.content)) {
    for (const child of n.content) extractFromNode(child, state);
  }
  if (n.type === 'paragraph') state.text += '\n';
}

export function extractEditorState(editor: Editor | null): ExtractedEditorState {
  const state: ExtractedEditorState = {
    text: '', elementIds: new Set(), imageIds: new Set(), fileIds: new Set(),
  };
  if (!editor) return state;
  extractFromNode(editor.getJSON(), state);
  state.text = state.text.replace(/\n$/, '');
  return state;
}

/** 由框选元素构造徽章 attrs(label = 内容预览;serialized = 自闭合块字符串) */
export function buildBadgeAttrs(element: PickedElement): InlineBadgeAttrs {
  const label = elementChipLabel(element);
  const core = {
    elementId: element.elementId,
    tabId: element.tabId,
    selector: element.selector,
    tagName: element.tagName,
    label,
  };
  return {
    badgeType: 'element',
    ...core,
    attachmentId: '',
    fileSize: 0,
    serialized: serializePickedElementBlock(core),
  };
}

const URL_PATTERN = /^https?:\/\/\S+$/i;

/** 粘贴文本是否为单一 URL(无空白/换行;多行或含空格走普通文本) */
export function isSingleUrlText(text: string): boolean {
  return URL_PATTERN.test(text.trim());
}

/** 由粘贴的 URL 构造 url 徽章 attrs(label = 去协议名/尾斜杠的展示名) */
export function buildUrlBadgeAttrs(url: string): InlineBadgeAttrs {
  const label = url.replace(/^https?:\/\//, '').replace(/\/+$/, '');
  return {
    ...nonElementBadge,
    badgeType: 'url',
    label,
    serialized: `[url: ${label}]`,
  };
}

const nonElementBadge = { elementId: 0, tabId: 0, selector: '', tagName: '', attachmentId: '', fileSize: 0 };

export function buildImageBadgeAttrs(img: Pick<DraftImage, 'id' | 'name'>, fallbackLabel = ''): InlineBadgeAttrs {
  const label = img.name || fallbackLabel;
  return {
    ...nonElementBadge,
    badgeType: 'image',
    attachmentId: img.id,
    label,
    serialized: serializeDraftImageBlock({ id: img.id, name: label }),
  };
}

export function buildFileBadgeAttrs(file: Pick<DraftFile, 'id' | 'name' | 'size'>): InlineBadgeAttrs {
  return {
    ...nonElementBadge,
    badgeType: 'file',
    attachmentId: file.id,
    fileSize: file.size,
    label: file.name,
    serialized: serializeDraftFileBlock(file),
  };
}

export function prepareDraftContentForEditor(
  draftInput: string,
  draftImages: readonly DraftImage[] = [],
  draftFiles: readonly DraftFile[] = [],
): string {
  const input = draftInput.replace(/[ \t]*\[(?:element|元素):\d+\]/g, '');
  const imageIds = new Set<string>();
  const fileIds = new Set<string>();
  const toHtml = (tag: string, name: string) => tag.replace(/\s*\/>$/, `></${name}>`);
  const toHtmlText = (text: string) => escapeXmlAttr(text).replace(/\r\n?|\n/g, '</p><p>');
  // HTML parsers require closing tags for custom elements. Escape ordinary draft text before setContent.
  const markers = /<picked-element elementId="\d+" tabId="-?\d+" selector="[^"<>]*" tagName="[^"<>]*" label="[^"<>]*"\s*\/>|<attached-(?:image|file)(?=[\s/>])[^>]*>|\[url:\s*([^\]\r\n]+)\]/g;
  let html = '';
  let end = 0;
  for (const match of input.matchAll(markers)) {
    const [marker, url] = match;
    html += toHtmlText(input.slice(end, match.index));
    end = match.index + marker.length;
    const image = parseAttachedImageTag(marker);
    const file = parseAttachedFileTag(marker);
    if (url !== undefined) {
      html += `<url-ref label="${escapeXmlAttr(url)}"></url-ref>`;
    } else if (image?.id) {
      imageIds.add(image.id);
      html += toHtml(serializeDraftImageBlock({ id: image.id, name: image.name }), 'attached-image');
    } else if (file?.id) {
      fileIds.add(file.id);
      html += toHtml(serializeDraftFileBlock({ id: file.id, name: file.name, size: file.size ?? 0 }), 'attached-file');
    } else if (marker.startsWith('<picked-element ')) {
      html += toHtml(marker, 'picked-element');
    } else {
      html += toHtmlText(marker);
    }
  }
  html += toHtmlText(input.slice(end));
  const extra = [
    ...draftImages.filter((image) => !imageIds.has(image.id)).map((image) => toHtml(serializeDraftImageBlock(image), 'attached-image')),
    ...draftFiles.filter((file) => !fileIds.has(file.id)).map((file) => toHtml(serializeDraftFileBlock(file), 'attached-file')),
  ];
  if (extra.length) html += (input && !/\s$/.test(input) ? ' ' : '') + extra.join(' ');
  return html ? `<p>${html}</p>` : '';
}
