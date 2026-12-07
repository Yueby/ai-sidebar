import type { ReactNode } from 'react';
import { i18n } from '#i18n';
import type { RefElementMeta } from '@/lib/types';
import {
  formatFileSize,
  parseAttachedFileTag,
  parseAttachedImageTag,
  type AttachedFileMeta,
} from '@/lib/attachments';
import { elementChipLabel } from '@/lib/elementLabel';
import { FileText, Image as ImageIcon, Link as LinkIcon, SquareMousePointer } from 'lucide-react';
import { FaviconIcon, RefTooltipContent } from './FaviconIcon';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card';

export interface UserMessageImageItem {
  data: string;
  mimeType: string;
}

export interface RenderMarkersOptions {
  images?: readonly UserMessageImageItem[];
  files?: readonly AttachedFileMeta[];
  onPreviewImage?: (img: UserMessageImageItem, index: number) => void;
  onPreviewFile?: (file: AttachedFileMeta) => void;
}

/**
 * 用户消息内内联徽章渲染:
 * 统一在单遍从左到右扫描中解析并渲染四类内联标记:
 * 1. <picked-element …/>
 * 2. <attached-image …/>
 * 3. <attached-file …/>
 * 4. [url: …]
 */

/** 块属性值反转义(serialize 端经 &quot;/&lt;/&gt; 转义) */
function unescapeAttr(value: string): string {
  return value
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** 从自闭合块字符串提取 chip 所需字段 */
function parsePickedElementBlock(block: string): { elementId: number; label: string } | null {
  const elementId = parseInt(/elementId="(\d+)"/.exec(block)?.[1] ?? '', 10);
  if (!Number.isFinite(elementId) || elementId <= 0) return null;
  const label = unescapeAttr(/label="([^"]*)"/.exec(block)?.[1] ?? '');
  return { elementId, label };
}

/** 单条元素引用 chip(url = 来源页网址,由调用方按 tabId 解析) */
function ElementChip({
  label,
  el,
  fallbackId,
  url,
}: {
  label: string;
  el: RefElementMeta | undefined;
  fallbackId: number;
  url?: string;
}) {
  const fallback = !el;
  return (
    <TooltipProvider delay={200}>
      <Tooltip>
        <TooltipTrigger
          render={
            <span
              className={`element-chip cursor-default ${fallback ? 'element-chip-unknown' : 'select-all'}`}
            />
          }
        >
          {el && url ? (
            <FaviconIcon url={url} tabId={el.tabId} className="size-3" />
          ) : (
            <SquareMousePointer className="size-3 shrink-0 text-muted-foreground" />
          )}
          <span className="element-chip-label">{el ? elementChipLabel(el) : label}</span>
        </TooltipTrigger>
        <TooltipContent side="top">
          {el ? (
            <RefTooltipContent
              url={url}
              detail={`#${el.id}${el.tagName ? ` · <${el.tagName.toLowerCase()}>` : ''} · ${el.selector}`}
            />
          ) : (
            `#${fallbackId}`
          )}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function ImageAttachmentChip({
  img,
  index,
  label,
  onPreview,
}: {
  img: UserMessageImageItem | undefined;
  index: number;
  label: string;
  onPreview?: (img: UserMessageImageItem, index: number) => void;
}) {
  if (!img) {
    return (
      <TooltipProvider delay={200}>
        <Tooltip>
          <TooltipTrigger
            render={<span className="element-chip element-chip-unknown cursor-default" />}
          >
            <ImageIcon className="size-3 shrink-0 text-muted-foreground" />
            <span className="element-chip-label">{label}</span>
          </TooltipTrigger>
          <TooltipContent side="top">{i18n.t('messages.attachmentMissing')}</TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }

  const src = `data:${img.mimeType};base64,${img.data}`;
  return (
    <HoverCard>
      <HoverCardTrigger
        delay={250}
        closeDelay={100}
        render={
          <button
            type="button"
            onClick={() => onPreview?.(img, index)}
            className="element-chip element-chip-interactive"
            aria-label={i18n.t('messages.imageZoomHint')}
          />
        }
      >
        <img
          src={src}
          alt={label}
          className="size-3.5 rounded-[3px] object-cover shrink-0 border border-border/50"
        />
        <span className="element-chip-label">{label}</span>
      </HoverCardTrigger>
      <HoverCardContent side="top" align="center" className="w-auto max-w-[200px] p-1.5">
        <div className="flex flex-col gap-1">
          <div className="flex items-center justify-center overflow-hidden rounded bg-muted/40">
            <img
              src={src}
              alt={label}
              className="block max-h-[140px] max-w-[184px] object-contain rounded"
            />
          </div>
          <div className="flex items-center justify-between gap-2 px-0.5 text-[10px] text-muted-foreground">
            <span className="truncate">{label}</span>
            <span className="shrink-0 opacity-75">{i18n.t('messages.imageZoomHint')}</span>
          </div>
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}

function FileAttachmentChip({
  file,
  fallbackName,
  fallbackSize,
  onPreview,
}: {
  file: AttachedFileMeta | undefined;
  fallbackName: string;
  fallbackSize?: number;
  onPreview?: (file: AttachedFileMeta) => void;
}) {
  const label = file?.name || fallbackName || i18n.t('messages.fileFallbackLabel');
  const sizeText =
    file?.size !== undefined
      ? formatFileSize(file.size)
      : fallbackSize !== undefined
        ? formatFileSize(fallbackSize)
        : '';
  const detail = [
    label,
    sizeText,
    file?.truncated ? i18n.t('composer.fileTruncatedHint') : '',
  ]
    .filter(Boolean)
    .join(' · ');

  if (!file) {
    return (
      <TooltipProvider delay={200}>
        <Tooltip>
          <TooltipTrigger
            render={<span className="element-chip element-chip-unknown cursor-default" />}
          >
            <FileText className="size-3 shrink-0 text-muted-foreground" />
            <span className="element-chip-label">{label}</span>
          </TooltipTrigger>
          <TooltipContent side="top">
            {detail || i18n.t('messages.attachmentMissing')}
          </TooltipContent>
        </Tooltip>
      </TooltipProvider>
    );
  }

  return (
    <TooltipProvider delay={200}>
      <Tooltip>
        <TooltipTrigger
          render={
            <button
              type="button"
              onClick={() => onPreview?.(file)}
              className="element-chip element-chip-interactive"
              aria-label={i18n.t('messages.fileClickHint')}
            />
          }
        >
          <FileText className="size-3 shrink-0 text-muted-foreground" />
          <span className="element-chip-label">{label}</span>
        </TooltipTrigger>
        <TooltipContent side="top">
          <div className="flex flex-col gap-0.5 max-w-[240px]">
            <span className="truncate font-medium">{detail}</span>
            <span className="text-[10px] opacity-75">{i18n.t('messages.fileClickHint')}</span>
          </div>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

function UrlBadgeChip({ label }: { label: string }) {
  return (
    <TooltipProvider delay={200}>
      <Tooltip>
        <TooltipTrigger render={<span className="element-chip cursor-default select-all" />}>
          <LinkIcon className="size-3 shrink-0 text-muted-foreground" />
          <span className="element-chip-label">{label}</span>
        </TooltipTrigger>
        <TooltipContent side="top">
          <span className="max-w-[240px] break-all">{label}</span>
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}

export function renderMarkersInText(
  text: string,
  elementById: Map<number, RefElementMeta> | null | undefined,
  tabUrlById?: Map<number, string>,
  options?: RenderMarkersOptions,
): ReactNode[] {
  const parts: ReactNode[] = [];
  const regex =
    /<picked-element\s+[^>]*>|<attached-image(?=[\s/>])[^>]*>|<attached-file(?=[\s/>])[^>]*>|\[url:\s*([^\]\r\n]+)\]/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    if (match.index > lastIndex) parts.push(text.slice(lastIndex, match.index));
    const token = match[0];
    const urlLabel = match[1];

    if (urlLabel !== undefined) {
      parts.push(<UrlBadgeChip key={`url-${match.index}`} label={urlLabel.trim()} />);
    } else if (token.startsWith('<attached-image')) {
      const parsed = parseAttachedImageTag(token);
      if (!parsed) {
        parts.push(token);
      } else {
        const idx = parsed.index ? parsed.index - 1 : -1;
        const img = idx >= 0 ? options?.images?.[idx] : undefined;
        const label =
          parsed.name ||
          (parsed.index
            ? i18n.t('messages.imageAlt', { index: parsed.index })
            : i18n.t('messages.imageFallbackLabel'));
        parts.push(
          <ImageAttachmentChip
            key={`img-${parsed.index ?? 0}-${match.index}`}
            img={img}
            index={idx >= 0 ? idx : 0}
            label={label}
            onPreview={options?.onPreviewImage}
          />,
        );
      }
    } else if (token.startsWith('<attached-file')) {
      const parsed = parseAttachedFileTag(token);
      if (!parsed) {
        parts.push(token);
      } else {
        const file = parsed.index
          ? options?.files?.find((f) => f.index === parsed.index)
          : undefined;
        parts.push(
          <FileAttachmentChip
            key={`file-${parsed.index ?? 0}-${match.index}`}
            file={file}
            fallbackName={parsed.name}
            fallbackSize={parsed.size}
            onPreview={options?.onPreviewFile}
          />,
        );
      }
    } else {
      const parsed = parsePickedElementBlock(token);
      if (!parsed) {
        parts.push(token);
      } else {
        const el = elementById?.get(parsed.elementId);
        parts.push(
          <ElementChip
            key={`elem-${parsed.elementId}-${match.index}`}
            label={parsed.label}
            el={el}
            fallbackId={parsed.elementId}
            url={el ? tabUrlById?.get(el.tabId) : undefined}
          />,
        );
      }
    }

    lastIndex = regex.lastIndex;
  }

  if (lastIndex < text.length) parts.push(text.slice(lastIndex));
  return parts;
}
