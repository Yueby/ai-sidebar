import React, { createContext, useContext } from 'react';
import type { NodeViewProps } from '@tiptap/react';
import { NodeViewWrapper } from '@tiptap/react';
import { FileText, Image as ImageIcon, Link, SquareMousePointer, X } from 'lucide-react';
import { i18n } from '#i18n';
import type { DraftFile, DraftImage } from '@/lib/types';
import { formatFileSize } from '@/lib/attachments';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@/components/ui/hover-card';
import type { InlineBadgeAttrs } from './InlineBadge';

export interface ComposerAttachmentsContextValue {
  imagesById: Map<string, DraftImage>;
  filesById: Map<string, DraftFile>;
}

const EMPTY_ATTACHMENTS_CONTEXT: ComposerAttachmentsContextValue = {
  imagesById: new Map(),
  filesById: new Map(),
};

export const ComposerAttachmentsContext = createContext<ComposerAttachmentsContextValue>(
  EMPTY_ATTACHMENTS_CONTEXT,
);

/**
 * inlineBadge 节点的 React NodeView:
 * NodeViewWrapper as="span" 内联渲染; 叉号 = 整块删除并连带尾随空格 (deleteBadgeWithSpace);
 * 统一承载 url / element / image / file 四类内联徽章。
 */
export function BadgeNodeView({ node, editor, getPos, deleteNode }: NodeViewProps) {
  const { imagesById, filesById } = useContext(ComposerAttachmentsContext);
  const { label, badgeType, elementId, selector, attachmentId, fileSize } =
    node.attrs as InlineBadgeAttrs;

  const draftImg = badgeType === 'image' && attachmentId ? imagesById.get(attachmentId) : undefined;
  const draftFile = badgeType === 'file' && attachmentId ? filesById.get(attachmentId) : undefined;

  /** 整块删除: 节点 + 紧随其后的一个空白字符(若为文本且以空白开头) */
  const deleteBadgeWithSpace = (event: React.MouseEvent) => {
    event.preventDefault();
    event.stopPropagation();

    const pos = getPos();
    if (typeof pos !== 'number') {
      deleteNode();
      return;
    }

    const nodeEnd = pos + node.nodeSize;
    const afterNode = editor.state.doc.nodeAt(nodeEnd);
    const deleteEnd =
      afterNode?.isText && /^[\s\u00a0]/.test(afterNode.text || '') ? nodeEnd + 1 : nodeEnd;

    editor.chain().focus().deleteRange({ from: pos, to: deleteEnd }).run();
  };

  const isAttachment = badgeType === 'image' || badgeType === 'file';
  const removeTitle = i18n.t(
    isAttachment ? 'refBar.removeAttachmentTitle' : 'refBar.removeElementRefTitle',
  );

  let displayLabel = label;
  let title = label;

  if (badgeType === 'element') {
    title = `#${elementId} · ${selector}`;
  } else if (badgeType === 'image') {
    displayLabel = label || draftImg?.name || i18n.t('composer.imageAttachmentAlt');
    title = displayLabel;
  } else if (badgeType === 'file') {
    displayLabel = label || draftFile?.name || i18n.t('messages.fileFallbackLabel');
    const resolvedSize = draftFile?.size ?? fileSize;
    const sizeLabel = resolvedSize > 0 ? formatFileSize(resolvedSize) : '';
    const truncatedLabel = draftFile?.truncated ? i18n.t('composer.fileTruncatedHint') : '';
    title = [displayLabel, sizeLabel, truncatedLabel].filter(Boolean).join(' · ');
  }

  const deleteButton = (
    <button
      type="button"
      className="element-chip-delete"
      onMouseDown={(e) => e.preventDefault()}
      onClick={deleteBadgeWithSpace}
      title={removeTitle}
      aria-label={removeTitle}
    >
      <X className="size-2.5" />
    </button>
  );

  if (badgeType === 'image' && draftImg) {
    const imgSrc = `data:${draftImg.mimeType};base64,${draftImg.data}`;
    return (
      <NodeViewWrapper as="span" className="element-chip" title={title}>
        {deleteButton}
        <HoverCard>
          <HoverCardTrigger
            delay={250}
            closeDelay={100}
            render={<span className="inline-flex items-center gap-1 min-w-0 cursor-default" />}
          >
            <img
              src={imgSrc}
              alt={displayLabel}
              className="size-3.5 rounded-[3px] object-cover shrink-0 border border-border/50"
            />
            <span className="element-chip-label">{displayLabel}</span>
          </HoverCardTrigger>
          <HoverCardContent
            side="top"
            align="start"
            className="w-auto max-w-[196px] p-1.5"
          >
            <div className="flex flex-col gap-1">
              <div className="flex items-center justify-center overflow-hidden rounded bg-muted/40">
                <img
                  src={imgSrc}
                  alt={displayLabel}
                  className="block max-h-[140px] max-w-[180px] object-contain rounded"
                />
              </div>
              <span className="truncate text-[10px] text-muted-foreground px-0.5">
                {displayLabel}
              </span>
            </div>
          </HoverCardContent>
        </HoverCard>
      </NodeViewWrapper>
    );
  }

  const Icon =
    badgeType === 'url'
      ? Link
      : badgeType === 'image'
        ? ImageIcon
        : badgeType === 'file'
          ? FileText
          : SquareMousePointer;

  return (
    <NodeViewWrapper as="span" className="element-chip" title={title}>
      {deleteButton}
      <Icon className="size-3 shrink-0 text-muted-foreground" />
      <span className="element-chip-label">{displayLabel}</span>
    </NodeViewWrapper>
  );
}
