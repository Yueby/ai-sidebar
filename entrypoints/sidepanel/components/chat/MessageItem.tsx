import React, { memo, useState, useMemo, useRef, useEffect, useCallback } from 'react';
import { i18n } from '#i18n';
import {
  Copy,
  Check,
  Pencil,
  ChevronDown,
  ChevronRight,
  SquareMousePointer,
  Link2,
  FileText,
} from 'lucide-react';
import type { AssistantMessage, ChatMessage, PageRefs, RefElementMeta, ToolResultMessage } from '@/lib/types';
import type { GateRequest } from '@/entrypoints/sidepanel/gateAdapter';
import {
  formatFileSize,
  hasInlineImageMarkers,
  parseAttachedFiles,
  type AttachedFileMeta,
} from '@/lib/attachments';
import { messageText, userMessageImages } from '@/lib/storage';
import { nextRevealLength } from '@/lib/streamSmooth';
import { parsePageRefs } from '@/lib/pageRefs';
import { elementListLabel } from '@/lib/elementLabel';
import type { RenderMarkersOptions, UserMessageImageItem } from './elementMarkerText';
import { renderUserContentWithSkills } from './SkillContentBlock';
import { ActivityTimeline, type ActivityEntry } from './ActivityTimeline';
import { FaviconIcon, RefTooltipContent } from './FaviconIcon';
import { MarkdownView } from './MarkdownView';
import { CompactionRow } from './CompactionRow';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { Message, MessageContent, MessageFooter } from '@/components/ui/message';
import { Bubble, BubbleContent } from '@/components/ui/bubble';
import { Collapsible, CollapsibleTrigger, CollapsibleContent } from '@/components/ui/collapsible';
import { Badge } from '@/components/ui/badge';
import { HoverCard, HoverCardTrigger, HoverCardContent } from '@/components/ui/hover-card';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

interface MessageItemProps {
  message: ChatMessage;
  isStreaming?: boolean;
  isCancelled?: boolean;
  /** 流式期间的思考过程文本(仅 live 气泡用) */
  liveThinking?: string;
  /** 流式期间正在执行的工具原始名列表(仅 live 气泡用) */
  liveToolLabels?: string[];
  /** 按 toolCallId 索引的工具执行结果字典 */
  toolResults?: Map<string, ToolResultMessage>;
  /** 正在执行的工具原始名列表(块卡执行窗口:message_end 物化先于结果返回,补"执行中"徽标) */
  activeToolNames?: string[];
  /** 当前待处理的门控请求(confirm/ask;仅用于状态徽标匹配,交互审批在 App 的独立槽位渲染) */
  activeGateRequest?: GateRequest | null;
  /** 当前待确认总数 (仅当 >1 时在当前待确认卡标题旁提示) */
  pendingGateTotal?: number;
  /** 压缩摘要标记:此消息是 Session.compaction 指向的摘要 user 消息 → 渲染分隔线卡 */
  compactionInfo?: { tokensBefore: number } | null;
  /** 所属会话标识:入场动画抑制的重估边界(跨会话实例复用时解冻) */
  sessionKey: string;
  /** 跳过入场动画:该消息刚从 live 流式气泡接管(内容此前已可见),重播入场动画会"闪一下" */
  suppressEntryAnimation?: boolean;
  /** 编辑并重发用户消息回调(以原消息 timestamp 为定位键, 传入新编辑文本) */
  onEditResend?: (messageTimestamp: number, newText: string) => void;
  /** 外部编辑使能状态(非流式、非门控、非压缩时允许编辑) */
  canEdit?: boolean;
}

export interface AssistantTurnProps {
  messages: AssistantMessage[];
  toolResults?: Map<string, ToolResultMessage>;
  isStreaming?: boolean;
  isCancelled?: boolean;
  streamingContent?: string;
  streamingThinking?: string;
  activeToolNames?: string[];
  liveToolLabels?: string[];
  activeGateRequest?: GateRequest | null;
  pendingGateTotal?: number;
  sessionKey: string;
  suppressEntryAnimation?: boolean;
  liveTimestamp?: number;
}

function formatTokens(count: number): string {
  if (!count) return '0';
  if (count >= 1000) {
    const k = (count / 1000).toFixed(1).replace(/\.0$/, '');
    return `${k}k`;
  }
  return `${count}`;
}

function prefersReducedMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches === true;
}

/**
 * 流式平滑揭示 hook:在 live=true 时用 rAF 自适应追赶上游文本，把 SSE 批量吐包
 * 变成 60fps 顺滑字符流；live 变 false 时同帧直达全文，零拖尾、零重挂闪烁。
 */
function useSmoothStreamText(text: string, live: boolean): string {
  const reducedMotion = prefersReducedMotion();
  const [displayedLen, setDisplayedLen] = useState<number>(() => {
    if (!live || reducedMotion) return text.length;
    // 刚挂载时若已有大段文本(如切回进行中的会话)，直接从当前长度接续，不重播打字机
    return text.length > 200 ? text.length : 0;
  });

  const targetRef = useRef(text);
  const displayedRef = useRef(displayedLen);
  const rafRef = useRef<number | null>(null);
  const lastTsRef = useRef<number | null>(null);

  targetRef.current = text;

  useEffect(() => {
    const stopRaf = () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      lastTsRef.current = null;
    };

    if (!live || reducedMotion) {
      stopRaf();
      displayedRef.current = text.length;
      setDisplayedLen(text.length);
      return;
    }

    if (text.length < displayedRef.current) {
      displayedRef.current = text.length;
      setDisplayedLen(text.length);
    }

    if (displayedRef.current >= text.length) return;
    if (rafRef.current !== null) return;

    const tick = (ts: number) => {
      const dt = lastTsRef.current === null ? 16.67 : ts - lastTsRef.current;
      lastTsRef.current = ts;
      const target = targetRef.current;
      const next = nextRevealLength(target, displayedRef.current, dt);
      displayedRef.current = next;
      setDisplayedLen(next);
      if (next < target.length) {
        rafRef.current = window.requestAnimationFrame(tick);
      } else {
        rafRef.current = null;
        lastTsRef.current = null;
      }
    };

    rafRef.current = window.requestAnimationFrame(tick);
  }, [text, live, reducedMotion]);

  useEffect(
    () => () => {
      if (rafRef.current !== null) {
        window.cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
    },
    [],
  );

  if (!live || reducedMotion || displayedLen >= text.length) return text;
  return text.slice(0, displayedLen);
}

/**
 * 文本段渲染器(**组件身份恒定**):live 期间做 rAF 平滑揭示，定型瞬间直达全文。
 * 组件类型在流式与定型之间保持一致，避免 React 卸载重挂整棵 markdown 子树导致“输出完闪一下”。
 */
function SmoothMarkdown({
  text,
  className,
  live,
}: {
  text: string;
  className?: string;
  live: boolean;
}) {
  const shown = useSmoothStreamText(text, live);
  return <MarkdownView content={shown} className={className} live={live} />;
}

/** 引用项来源页网址(tabId → url):元素 chip 的图标与 tooltip 靠它标出“来自哪一页” */
function tabUrlMap(tabs: PageRefs['tabs'] | undefined): Map<number, string> {
  return new Map((tabs ?? []).map((t) => [t.tabId, t.url]));
}

function UserRefSnapshot({ refs }: { refs: PageRefs }) {
  const [open, setOpen] = useState(false);
  const tabs = refs.tabs ?? [];
  const elements = refs.elements ?? [];
  const urlByTabId = tabUrlMap(tabs);
  const total = tabs.length + elements.length;

  if (total === 0) return null;

  const isMany = total > 2;

  const renderItems = () => (
    <TooltipProvider delay={200}>
      <div className="space-y-1">
        {tabs.map((tab, idx) => (
          <Tooltip key={`tab-${idx}`}>
            <TooltipTrigger
              render={
                <Badge
                  variant="outline"
                  className="h-auto max-w-full justify-start rounded px-1.5 py-0.5 text-[10px] font-normal leading-normal gap-1.5 text-foreground/90 bg-foreground/5 border-foreground/10 select-none hover:bg-foreground/10"
                />
              }
            >
              <FaviconIcon url={tab.url} tabId={tab.tabId} className="size-3" />
              <span className="truncate max-w-full">{tab.title || tab.url}</span>
              {tab.focused && (
                <Badge
                  variant="secondary"
                  className="h-auto shrink-0 rounded bg-foreground/8 px-1 py-0 text-[9px] leading-[14px] text-foreground font-medium border-transparent"
                >
                  {i18n.t('messages.current')}
                </Badge>
              )}
            </TooltipTrigger>
            <TooltipContent side="top">
              <RefTooltipContent url={tab.url} detail={`#${tab.tabId}`} />
            </TooltipContent>
          </Tooltip>
        ))}
        {elements.map((elem) => (
          <Tooltip key={`elem-${elem.id}`}>
            <TooltipTrigger
              render={
                <Badge
                  variant="outline"
                  className="h-auto max-w-full justify-start rounded px-1.5 py-0.5 text-[10px] font-normal leading-normal gap-1.5 text-foreground/90 bg-foreground/5 border-foreground/10 select-none hover:bg-foreground/10"
                />
              }
            >
              <span className="font-mono text-muted-foreground shrink-0">{elem.id}.</span>
              {urlByTabId.get(elem.tabId) ? (
                <FaviconIcon url={urlByTabId.get(elem.tabId)!} tabId={elem.tabId} className="size-3" />
              ) : (
                <SquareMousePointer className="size-3 shrink-0 text-muted-foreground" />
              )}
              <span className="truncate max-w-full">{elementListLabel(elem)}</span>
            </TooltipTrigger>
            <TooltipContent side="top">
              <RefTooltipContent
                url={urlByTabId.get(elem.tabId)}
                detail={`#${elem.id}${elem.tagName ? ` · <${elem.tagName.toLowerCase()}>` : ''} · ${elem.selector}`}
              />
            </TooltipContent>
          </Tooltip>
        ))}
      </div>
    </TooltipProvider>
  );

  return (
    <div className="pt-1 mt-1 border-t border-foreground/10 text-xs w-full">
      {isMany ? (
        <Collapsible open={open} onOpenChange={setOpen} className="space-y-1">
          <CollapsibleTrigger
            render={
              <button
                type="button"
                className="flex items-center gap-1 text-[10px] font-medium text-muted-foreground hover:text-foreground select-none transition-colors py-0.5"
              />
            }
          >
            <span>{i18n.t('messages.refCount', { total })}</span>
            {open ? <ChevronDown className="size-2.5" /> : <ChevronRight className="size-2.5" />}
          </CollapsibleTrigger>
          <CollapsibleContent className="animate-in fade-in-0 slide-in-from-top-1 duration-150 motion-reduce:animate-none">
            {renderItems()}
          </CollapsibleContent>
        </Collapsible>
      ) : (
        renderItems()
      )}
    </div>
  );
}

/** DEV 性能诊断:MessageItem / AssistantTurn 渲染次数 */
export const messageItemStats = { renders: 0 };

/**
 * Codex 风格无头像助手回合渲染器:
 * - 将同一回合内连续多条 assistant 消息的思考、工具调用、中间解说聚合进一条清爽的可折叠时间线;
 * - 最终答复正文平铺呈现，无头像占位，最大化 320-400px 窄侧边栏阅读宽度;
 * - 回合底部统一呈现一次时间、用量与复制按钮。
 */
export const AssistantTurn = memo(function AssistantTurn({
  messages,
  toolResults,
  isStreaming,
  isCancelled,
  streamingContent,
  streamingThinking,
  activeToolNames,
  liveToolLabels,
  activeGateRequest,
  pendingGateTotal,
  sessionKey,
  suppressEntryAnimation,
  liveTimestamp,
}: AssistantTurnProps) {
  if (import.meta.env?.DEV) messageItemStats.renders += 1;
  const [copied, setCopied] = useState(false);

  const suppressAnimRef = useRef(Boolean(suppressEntryAnimation));
  const lastSessionKeyRef = useRef(sessionKey);
  if (lastSessionKeyRef.current !== sessionKey) {
    lastSessionKeyRef.current = sessionKey;
    suppressAnimRef.current = Boolean(suppressEntryAnimation);
  }

  const pendingGateToolName =
    activeGateRequest?.kind === 'confirm'
      ? activeGateRequest.toolName
      : activeGateRequest?.kind === 'ask'
        ? 'ask_user'
        : null;
  const pendingGateToolCallId = activeGateRequest?.toolCallId ?? null;

  const hasLiveStep = Boolean(
    isStreaming &&
      ((streamingContent && streamingContent.length > 0) ||
        (streamingThinking && streamingThinking.length > 0) ||
        (liveToolLabels && liveToolLabels.length > 0)),
  );

  // 解析本回合的全部过程条目与最终答复正文
  const turnView = useMemo(() => {
    const entries: ActivityEntry[] = [];
    const finalReplyParts: string[] = [];
    const allTextParts: string[] = [];
    let errorMessage: string | undefined;
    let lastUsageInput = 0;
    let totalUsageOutput = 0;
    let lastTimestamp = liveTimestamp ?? 0;

    // 门控匹配退化：首个未出结果的同名 confirm/ask 工具调用
    let firstUnresolvedConfirmCallId: string | null = null;
    if (pendingGateToolName && !pendingGateToolCallId) {
      outer: for (const msg of messages) {
        if (!Array.isArray(msg.content)) continue;
        for (const block of msg.content) {
          if (
            block.type === 'toolCall' &&
            block.name === pendingGateToolName &&
            !toolResults?.has(block.id)
          ) {
            firstUnresolvedConfirmCallId = block.id;
            break outer;
          }
        }
      }
    }

    messages.forEach((msg, msgIdx) => {
      if (msg.timestamp) lastTimestamp = msg.timestamp;
      if (msg.errorMessage) errorMessage = msg.errorMessage;
      if (msg.usage && msg.usage.totalTokens > 0) {
        lastUsageInput = msg.usage.input;
        totalUsageOutput += msg.usage.output;
      }

      const contentBlocks = Array.isArray(msg.content) ? msg.content : [];
      const isFinalMaterializedMsg = !hasLiveStep && msgIdx === messages.length - 1;

      let lastToolIdx = -1;
      if (isFinalMaterializedMsg) {
        for (let k = contentBlocks.length - 1; k >= 0; k--) {
          if (contentBlocks[k]?.type === 'toolCall') {
            lastToolIdx = k;
            break;
          }
        }
      }

      contentBlocks.forEach((block, blockIdx) => {
        if (block.type === 'thinking') {
          if (block.thinking.trim()) {
            entries.push({
              kind: 'thinking',
              key: `think-${msgIdx}-${blockIdx}`,
              thinking: block.thinking,
              isGenerating: false,
            });
          }
          return;
        }

        if (block.type === 'toolCall') {
          const result = block.id ? toolResults?.get(block.id) : null;
          const hasResult = Boolean(result);
          const isWaiting =
            !hasResult &&
            Boolean(
              (pendingGateToolCallId && block.id === pendingGateToolCallId) ||
                (!pendingGateToolCallId &&
                  pendingGateToolName === block.name &&
                  firstUnresolvedConfirmCallId === block.id),
            );
          const isQueued =
            !hasResult &&
            !isWaiting &&
            Boolean(
              pendingGateToolName &&
                (block.name === pendingGateToolName || block.name === 'execute_js'),
            );
          const isExecuting =
            !hasResult && !isWaiting && !isQueued && Boolean(activeToolNames?.includes(block.name));

          entries.push({
            kind: 'tool',
            key: block.id || `tool-${msgIdx}-${blockIdx}`,
            id: block.id,
            name: block.name,
            args: block.arguments,
            result,
            isExecuting,
            isWaitingConfirmation: isWaiting,
            isQueued,
            gateKind: isWaiting ? (activeGateRequest?.kind ?? null) : null,
            pendingGateTotal,
          });
          return;
        }

        if (block.type === 'text' && block.text.trim()) {
          allTextParts.push(block.text);
          if (isFinalMaterializedMsg && blockIdx > lastToolIdx) {
            finalReplyParts.push(block.text);
          } else {
            entries.push({
              kind: 'commentary',
              key: `comment-${msgIdx}-${blockIdx}`,
              text: block.text,
            });
          }
        }
      });
    });

    // 追加流式 live 阶段的思考、工具与正文
    if (hasLiveStep) {
      if (streamingThinking && streamingThinking.trim()) {
        entries.push({
          kind: 'thinking',
          key: 'live-thinking',
          thinking: streamingThinking,
          isGenerating: Boolean(isStreaming) && !(streamingContent && streamingContent.length > 0),
        });
      }
      if (liveToolLabels && liveToolLabels.length > 0) {
        liveToolLabels.forEach((toolName, i) => {
          const isWaiting = !pendingGateToolCallId && pendingGateToolName === toolName;
          const isQueued = !isWaiting && Boolean(pendingGateToolName);
          entries.push({
            kind: 'tool',
            key: `live-tool-${i}-${toolName}`,
            name: toolName,
            isExecuting: !isWaiting && !isQueued,
            isWaitingConfirmation: isWaiting,
            isQueued,
            gateKind: isWaiting ? (activeGateRequest?.kind ?? null) : null,
            pendingGateTotal,
          });
        });
      }
      if (streamingContent) {
        finalReplyParts.push(streamingContent);
        allTextParts.push(streamingContent);
      }
    }

    const finalReplyText = finalReplyParts.join('\n\n');
    const copyText = finalReplyText || allTextParts.join('\n\n');

    return {
      entries,
      finalReplyText,
      copyText,
      errorMessage,
      lastUsageInput,
      totalUsageOutput,
      hasUsage: lastUsageInput > 0 || totalUsageOutput > 0,
      lastTimestamp,
    };
  }, [
    messages,
    toolResults,
    hasLiveStep,
    streamingContent,
    streamingThinking,
    liveToolLabels,
    activeToolNames,
    pendingGateToolName,
    pendingGateToolCallId,
    activeGateRequest?.kind,
    pendingGateTotal,
    isStreaming,
    liveTimestamp,
  ]);

  const isTurnIdle = Boolean(activeGateRequest);
  const showDots =
    Boolean(isStreaming) &&
    !isTurnIdle &&
    turnView.entries.length === 0 &&
    !turnView.finalReplyText;
  const emptyReply =
    !isStreaming &&
    !turnView.errorMessage &&
    !isCancelled &&
    turnView.entries.length === 0 &&
    !turnView.finalReplyText;

  const shouldRenderRow =
    turnView.entries.length > 0 ||
    Boolean(turnView.finalReplyText) ||
    Boolean(turnView.errorMessage) ||
    Boolean(isCancelled) ||
    showDots ||
    emptyReply;

  if (!shouldRenderRow) return null;

  const isStreamingFinalReply = Boolean(isStreaming && hasLiveStep && streamingContent);

  const handleCopy = async () => {
    if (!turnView.copyText) return;
    try {
      await navigator.clipboard.writeText(turnView.copyText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  const showFooter =
    !isStreaming &&
    (Boolean(turnView.copyText) || turnView.hasUsage || turnView.entries.length > 0);

  return (
    <div className="flex flex-col px-3 py-1">
      <Message
        align="start"
        className={cn(
          'group flex flex-col gap-1 py-0.5',
          suppressAnimRef.current
            ? ''
            : 'animate-in fade-in-0 slide-in-from-bottom-1 duration-150 motion-reduce:animate-none',
        )}
      >
        <MessageContent className="min-w-0 w-full items-start gap-1 overflow-hidden">
          {turnView.entries.length > 0 && (
            <ActivityTimeline
              entries={turnView.entries}
              isStreaming={Boolean(isStreaming)}
              activeGateRequest={activeGateRequest}
              sessionKey={sessionKey}
            />
          )}

          {turnView.finalReplyText && (
            <div className="relative min-w-0 w-full max-w-full">
              <SmoothMarkdown
                key="final-reply"
                text={turnView.finalReplyText}
                live={isStreamingFinalReply}
                className={isStreamingFinalReply ? 'md-caret' : undefined}
              />
            </div>
          )}

          {showDots && (
            <div className="flex items-center gap-1 py-1 px-0.5">
              <span className="size-1.5 rounded-full bg-muted-foreground/70 animate-bounce [animation-delay:-0.3s]" />
              <span className="size-1.5 rounded-full bg-muted-foreground/70 animate-bounce [animation-delay:-0.15s]" />
              <span className="size-1.5 rounded-full bg-muted-foreground/70 animate-bounce" />
            </div>
          )}

          {turnView.errorMessage && (
            <Bubble variant="destructive" align="start" className="mt-1 max-w-full">
              <BubbleContent className="text-xs italic leading-relaxed break-all whitespace-pre-wrap rounded-md px-2 py-1">
                {turnView.errorMessage}
              </BubbleContent>
            </Bubble>
          )}

          {isCancelled && (
            <div className="mt-1 text-xs text-muted-foreground">{i18n.t('messages.stopped')}</div>
          )}

          {emptyReply && (
            <div className="text-xs text-muted-foreground italic">
              {i18n.t('messages.emptyReply')}
            </div>
          )}

          {showFooter && (
            <MessageFooter className="w-full justify-between px-0.5 pt-0.5 text-[11px] text-muted-foreground">
              <div className="flex items-center gap-1.5 truncate min-w-0">
                <span>
                  {turnView.lastTimestamp
                    ? new Date(turnView.lastTimestamp).toLocaleTimeString([], {
                        hour: '2-digit',
                        minute: '2-digit',
                      })
                    : ''}
                </span>
                {turnView.hasUsage && (
                  <span className="text-[10px] text-muted-foreground/70 truncate">
                    ↑ {formatTokens(turnView.lastUsageInput)} ↓ {formatTokens(turnView.totalUsageOutput)}
                  </span>
                )}
              </div>

              {turnView.copyText && (
                <TooltipProvider delay={200}>
                  <Tooltip>
                    <TooltipTrigger
                      render={
                        <Button
                          type="button"
                          variant="ghost"
                          size="icon"
                          onClick={handleCopy}
                          className="size-6 opacity-0 group-hover:opacity-100 transition-opacity text-muted-foreground hover:text-foreground shrink-0"
                        />
                      }
                    >
                      {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
                      <span className="sr-only">{i18n.t('messages.copy')}</span>
                    </TooltipTrigger>
                    <TooltipContent side="top">
                      {copied ? i18n.t('messages.copied') : i18n.t('messages.copy')}
                    </TooltipContent>
                  </Tooltip>
                </TooltipProvider>
              )}
            </MessageFooter>
          )}
        </MessageContent>
      </Message>
    </div>
  );
});

/**
 * memo 化单条消息渲染器（主要用于用户消息与压缩分隔行；若直接传入 assistant 消息则委托 AssistantTurn）。
 */
export const MessageItem = memo(function MessageItem({
  message,
  isStreaming,
  isCancelled,
  liveThinking,
  liveToolLabels,
  toolResults,
  activeToolNames,
  activeGateRequest,
  pendingGateTotal,
  compactionInfo,
  sessionKey,
  suppressEntryAnimation,
  onEditResend,
  canEdit: canEditProp,
}: MessageItemProps) {
  if (import.meta.env?.DEV) messageItemStats.renders += 1;
  const [copied, setCopied] = useState(false);
  const [fileCopied, setFileCopied] = useState(false);
  const [isEditing, setIsEditing] = useState(false);
  const [previewImage, setPreviewImage] = useState<{
    data: string;
    mimeType: string;
    index: number;
  } | null>(null);
  const [previewFile, setPreviewFile] = useState<AttachedFileMeta | null>(null);
  const rawText = messageText(message);
  const [editText, setEditText] = useState(rawText);

  const lastSessionKeyRef = useRef(sessionKey);
  if (lastSessionKeyRef.current !== sessionKey) {
    lastSessionKeyRef.current = sessionKey;
    if (isEditing) setIsEditing(false);
    if (previewImage) setPreviewImage(null);
    if (previewFile) setPreviewFile(null);
  }

  const canEdit = canEditProp ?? (!isStreaming && !activeGateRequest);

  useEffect(() => {
    if (!canEdit && isEditing) {
      setIsEditing(false);
    }
  }, [canEdit, isEditing]);

  const handleStartEdit = () => {
    if (!canEdit) return;
    setEditText(rawText);
    setIsEditing(true);
  };

  const handleCancelEdit = () => {
    setIsEditing(false);
    setEditText(rawText);
  };

  const userImages = useMemo(
    () => (message.role === 'user' ? userMessageImages(message) : []),
    [message],
  );
  const userFiles = useMemo(
    () => (message.role === 'user' ? parseAttachedFiles(message.content) : []),
    [message],
  );
  const hasInlineImages = useMemo(() => hasInlineImageMarkers(rawText), [rawText]);

  const handleConfirmResend = () => {
    const trimmed = editText.trim();
    if ((!trimmed && userImages.length === 0 && userFiles.length === 0) || !canEdit || !onEditResend) {
      return;
    }
    setIsEditing(false);
    onEditResend(message.timestamp, trimmed);
  };

  const handleEditKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      handleCancelEdit();
    } else if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      handleConfirmResend();
    }
  };

  const pageRefs = useMemo(
    () => (message.role === 'user' ? parsePageRefs(message.content) : null),
    [message],
  );
  const elementById = useMemo(
    () => new Map((pageRefs?.elements ?? []).map((e) => [e.id, e])),
    [pageRefs],
  );
  const tabUrlById = useMemo(() => tabUrlMap(pageRefs?.tabs), [pageRefs]);

  const handlePreviewImage = useCallback((img: UserMessageImageItem, index: number) => {
    setPreviewImage({ ...img, index });
  }, []);

  const handlePreviewFile = useCallback((file: AttachedFileMeta) => {
    setFileCopied(false);
    setPreviewFile(file);
  }, []);

  const markerOptions = useMemo<RenderMarkersOptions>(
    () => ({
      images: userImages,
      files: userFiles,
      onPreviewImage: handlePreviewImage,
      onPreviewFile: handlePreviewFile,
    }),
    [userImages, userFiles, handlePreviewImage, handlePreviewFile],
  );

  const singleAssistantList = useMemo(
    () => (message.role === 'assistant' ? [message as AssistantMessage] : []),
    [message],
  );

  if (message.role === 'toolResult') return null;

  if (message.role === 'assistant') {
    return (
      <AssistantTurn
        messages={singleAssistantList}
        toolResults={toolResults}
        isStreaming={isStreaming}
        isCancelled={isCancelled}
        streamingContent={isStreaming ? rawText : undefined}
        streamingThinking={liveThinking}
        activeToolNames={activeToolNames}
        liveToolLabels={liveToolLabels}
        activeGateRequest={activeGateRequest}
        pendingGateTotal={pendingGateTotal}
        sessionKey={sessionKey}
        suppressEntryAnimation={suppressEntryAnimation}
      />
    );
  }

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(rawText);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  const handleCopyFile = async () => {
    if (!previewFile) return;
    try {
      await navigator.clipboard.writeText(previewFile.content);
      setFileCopied(true);
      setTimeout(() => setFileCopied(false), 2000);
    } catch {
      // ignore
    }
  };

  // 压缩摘要 user 消息 → 分隔线卡(默认收起徽标,可展开摘要全文)
  if (compactionInfo) {
    return <CompactionRow tokensBefore={compactionInfo.tokensBefore} summary={rawText} />;
  }

  if (isEditing) {
    return (
      <Message
        align="end"
        className="group px-3 py-1 animate-in fade-in-0 duration-150 motion-reduce:animate-none"
      >
        <MessageContent className="w-full max-w-[85%] items-end gap-1.5">
          <div className="w-full rounded-xl border border-border/80 bg-card p-2.5 shadow-xs flex flex-col gap-2">
            {(userImages.length > 0 || userFiles.length > 0) && (
              <div className="flex flex-wrap items-center gap-1.5">
                {userImages.map((img, idx) => (
                  <div
                    key={`edit-img-${idx}`}
                    className="size-9 overflow-hidden rounded-md border border-border/70 bg-muted/40"
                  >
                    <img
                      src={`data:${img.mimeType};base64,${img.data}`}
                      alt={i18n.t('messages.imageAlt', { index: idx + 1 })}
                      className="block size-full object-cover"
                    />
                  </div>
                ))}
                {userFiles.map((file) => (
                  <span key={`edit-file-${file.index}`} className="element-chip cursor-default">
                    <FileText className="size-3 shrink-0 text-muted-foreground" />
                    <span className="element-chip-label">{file.name}</span>
                  </span>
                ))}
              </div>
            )}
            <Textarea
              value={editText}
              onChange={(e) => setEditText(e.target.value)}
              onKeyDown={handleEditKeyDown}
              className="w-full text-xs leading-relaxed min-h-[72px] resize-y bg-background"
              placeholder={i18n.t('composer.placeholder')}
              autoFocus
            />
            <div className="flex items-center gap-1.5 pt-0.5">
              {pageRefs && (pageRefs.tabs.length > 0 || pageRefs.elements.length > 0) && (
                <HoverCard>
                  <HoverCardTrigger
                    delay={200}
                    closeDelay={150}
                    render={
                      <Button
                        type="button"
                        variant="ghost"
                        size="xs"
                        className="h-6 px-1.5 text-xs text-muted-foreground hover:text-foreground gap-1 font-normal select-none"
                      />
                    }
                  >
                    <Link2 className="size-3 shrink-0" />
                    <span>
                      {i18n.t('messages.refCount', {
                        total: pageRefs.tabs.length + pageRefs.elements.length,
                      })}
                    </span>
                  </HoverCardTrigger>
                  <HoverCardContent side="top" align="start" className="w-64 p-2 text-xs">
                    <div className="space-y-1 max-h-48 overflow-y-auto">
                      <TooltipProvider delay={200}>
                        {pageRefs.tabs.map((tab, idx) => (
                          <Tooltip key={`edit-tab-${idx}`}>
                            <TooltipTrigger
                              render={
                                <div className="flex items-center gap-1.5 rounded px-1.5 py-1 text-[11px] hover:bg-muted transition-colors cursor-default select-none min-w-0" />
                              }
                            >
                              <FaviconIcon url={tab.url} tabId={tab.tabId} className="size-3" />
                              <span className="truncate flex-1 text-foreground">
                                {tab.title || tab.url}
                              </span>
                              {tab.focused && (
                                <Badge
                                  variant="secondary"
                                  className="h-auto shrink-0 rounded px-1 py-0 text-[9px] leading-[14px] font-medium"
                                >
                                  {i18n.t('messages.current')}
                                </Badge>
                              )}
                            </TooltipTrigger>
                            <TooltipContent side="top">
                              <RefTooltipContent url={tab.url} detail={`#${tab.tabId}`} />
                            </TooltipContent>
                          </Tooltip>
                        ))}
                        {pageRefs.elements.map((elem) => (
                          <Tooltip key={`elem-${elem.id}`}>
                            <TooltipTrigger
                              render={
                                <div className="flex items-center gap-1.5 rounded px-1.5 py-1 text-[11px] hover:bg-muted transition-colors cursor-default select-none min-w-0" />
                              }
                            >
                              <span className="font-mono text-muted-foreground shrink-0">
                                {elem.id}.
                              </span>
                              {tabUrlById.get(elem.tabId) ? (
                                <FaviconIcon
                                  url={tabUrlById.get(elem.tabId)!}
                                  tabId={elem.tabId}
                                  className="size-3"
                                />
                              ) : (
                                <SquareMousePointer className="size-3 shrink-0 text-muted-foreground" />
                              )}
                              <span className="truncate flex-1 text-foreground">
                                {elementListLabel(elem)}
                              </span>
                            </TooltipTrigger>
                            <TooltipContent side="top">
                              <RefTooltipContent
                                url={tabUrlById.get(elem.tabId)}
                                detail={`#${elem.id}${elem.tagName ? ` · <${elem.tagName.toLowerCase()}>` : ''} · ${elem.selector}`}
                              />
                            </TooltipContent>
                          </Tooltip>
                        ))}
                      </TooltipProvider>
                    </div>
                  </HoverCardContent>
                </HoverCard>
              )}
              <div className="flex-1" />
              <Button
                type="button"
                variant="ghost"
                size="xs"
                onClick={handleCancelEdit}
                className="h-6 px-2 text-xs"
              >
                {i18n.t('messages.cancelResend')}
              </Button>
              <Button
                type="button"
                size="xs"
                disabled={
                  !canEdit || (!editText.trim() && userImages.length === 0 && userFiles.length === 0)
                }
                onClick={handleConfirmResend}
                className="h-6 px-2.5 text-xs gap-1"
              >
                {i18n.t('messages.confirmResend')}
              </Button>
            </div>
          </div>
        </MessageContent>
      </Message>
    );
  }

  const hasText = rawText.trim().length > 0;
  const hasRefs = Boolean(pageRefs && (pageRefs.tabs.length > 0 || pageRefs.elements.length > 0));
  const showLegacyImageGrid = userImages.length > 0 && !hasInlineImages;

  return (
    <Message
      align="end"
      className="group px-3 py-1 animate-in fade-in-0 slide-in-from-bottom-1 duration-150 motion-reduce:animate-none"
    >
      <MessageContent className="max-w-[85%] items-end gap-1.5">
        {showLegacyImageGrid &&
          (userImages.length === 1 ? (
            <button
              type="button"
              onClick={() => setPreviewImage({ ...userImages[0]!, index: 0 })}
              title={i18n.t('messages.imageZoomHint')}
              aria-label={i18n.t('messages.imageZoomHint')}
              className="group/thumb relative block overflow-hidden rounded-lg border border-border/60 bg-muted/40 shadow-2xs transition-colors hover:border-foreground/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-zoom-in"
            >
              <img
                src={`data:${userImages[0]!.mimeType};base64,${userImages[0]!.data}`}
                alt={i18n.t('messages.imageAlt', { index: 1 })}
                className="block max-h-[180px] max-w-[220px] w-auto h-auto object-cover transition-transform duration-150 group-hover/thumb:scale-[1.02] motion-reduce:transition-none"
              />
            </button>
          ) : (
            <div
              className={cn(
                'grid gap-1.5',
                userImages.length === 2
                  ? 'grid-cols-2 max-w-[228px]'
                  : 'grid-cols-3 max-w-[234px]',
              )}
            >
              {userImages.map((img, idx) => (
                <button
                  key={idx}
                  type="button"
                  onClick={() => setPreviewImage({ ...img, index: idx })}
                  title={i18n.t('messages.imageZoomHint')}
                  aria-label={i18n.t('messages.imageZoomHint')}
                  className={cn(
                    'group/thumb relative block aspect-square overflow-hidden rounded-lg border border-border/60 bg-muted/40 shadow-2xs transition-colors hover:border-foreground/30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring cursor-zoom-in',
                    userImages.length === 2 ? 'w-[110px] max-w-full' : 'w-[74px] max-w-full',
                  )}
                >
                  <img
                    src={`data:${img.mimeType};base64,${img.data}`}
                    alt={i18n.t('messages.imageAlt', { index: idx + 1 })}
                    className="block size-full object-cover transition-transform duration-150 group-hover/thumb:scale-[1.03] motion-reduce:transition-none"
                  />
                </button>
              ))}
            </div>
          ))}
        {(hasText || hasRefs) && (
          <Bubble variant="secondary" align="end" className="max-w-full">
            <BubbleContent className="rounded-lg px-3 py-1.5 text-sm shadow-xs">
              {hasText && (
                <div className="whitespace-pre-wrap break-all leading-relaxed">
                  {renderUserContentWithSkills(rawText, elementById, tabUrlById, markerOptions)}
                </div>
              )}
              {pageRefs && <UserRefSnapshot refs={pageRefs} />}
            </BubbleContent>
          </Bubble>
        )}
        <MessageFooter className="px-1 py-0 justify-end gap-1">
          {onEditResend && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              disabled={!canEdit}
              onClick={handleStartEdit}
              className="h-5 px-1.5 opacity-0 disabled:opacity-0 group-hover:opacity-100 group-hover:disabled:opacity-40 transition-opacity text-[11px] text-muted-foreground hover:text-foreground flex items-center gap-1 font-normal disabled:pointer-events-none"
              aria-label={i18n.t('messages.editResend')}
            >
              <Pencil className="size-3" />
              <span>{i18n.t('messages.editResend')}</span>
            </Button>
          )}
          {hasText && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={handleCopy}
              className="h-5 px-1.5 opacity-0 group-hover:opacity-100 transition-opacity text-[11px] text-muted-foreground hover:text-foreground flex items-center gap-1 font-normal"
              aria-label={i18n.t('messages.copy')}
            >
              {copied ? <Check className="size-3" /> : <Copy className="size-3" />}
              <span>{copied ? i18n.t('messages.copied') : i18n.t('messages.copy')}</span>
            </Button>
          )}
        </MessageFooter>
      </MessageContent>

      {/* 图片灯箱预览弹窗 */}
      {userImages.length > 0 && (
        <Dialog
          open={previewImage !== null}
          onOpenChange={(open) => {
            if (!open) setPreviewImage(null);
          }}
        >
          <DialogContent className="max-w-[calc(100vw-1.5rem)] sm:max-w-[min(90vw,640px)] p-2 pt-9 bg-background border border-border shadow-lg">
            <DialogTitle className="sr-only">{i18n.t('messages.imagePreviewTitle')}</DialogTitle>
            <DialogDescription className="sr-only">
              {i18n.t('messages.imagePreviewDesc')}
            </DialogDescription>
            {previewImage && (
              <div className="flex items-center justify-center overflow-hidden rounded-md bg-muted/30">
                <img
                  src={`data:${previewImage.mimeType};base64,${previewImage.data}`}
                  alt={i18n.t('messages.imageAlt', { index: previewImage.index + 1 })}
                  className="max-h-[80dvh] max-w-full object-contain rounded-md"
                />
              </div>
            )}
          </DialogContent>
        </Dialog>
      )}

      {/* 文本/代码文件预览弹窗 */}
      {userFiles.length > 0 && (
        <Dialog
          open={previewFile !== null}
          onOpenChange={(open) => {
            if (!open) setPreviewFile(null);
          }}
        >
          <DialogContent className="max-w-[calc(100vw-1.5rem)] sm:max-w-[min(92vw,560px)] gap-3 p-4 bg-background border border-border shadow-lg">
            <DialogHeader className="pr-8">
              <div className="flex items-center gap-2 min-w-0">
                <FileText className="size-4 shrink-0 text-muted-foreground" />
                <DialogTitle className="truncate text-sm font-medium">
                  {previewFile?.name || i18n.t('messages.filePreviewTitle')}
                </DialogTitle>
                {previewFile && (
                  <Badge
                    variant="secondary"
                    className="h-auto shrink-0 px-1.5 py-0.5 text-[10px] font-mono font-normal"
                  >
                    {formatFileSize(previewFile.size)}
                  </Badge>
                )}
              </div>
              <DialogDescription className="sr-only">
                {i18n.t('messages.filePreviewDesc')}
              </DialogDescription>
            </DialogHeader>

            {previewFile && (
              <div className="flex flex-col gap-2 min-w-0">
                {previewFile.truncated && (
                  <div className="rounded-md border border-border/60 bg-muted/50 px-2.5 py-1.5 text-[11px] text-muted-foreground">
                    {i18n.t('messages.filePreviewTruncated')}
                  </div>
                )}

                <div className="relative">
                  <Button
                    type="button"
                    variant="ghost"
                    size="xs"
                    onClick={handleCopyFile}
                    className="absolute right-2 top-2 z-10 h-6 px-2 text-[11px] text-muted-foreground hover:text-foreground bg-background/80 backdrop-blur-xs gap-1"
                  >
                    {fileCopied ? <Check className="size-3" /> : <Copy className="size-3" />}
                    <span>{fileCopied ? i18n.t('messages.copied') : i18n.t('messages.copy')}</span>
                  </Button>
                  <pre className="max-h-[60dvh] overflow-auto rounded-md border border-border/60 bg-muted/30 p-3 pr-16 font-mono text-[11px] leading-relaxed text-foreground whitespace-pre-wrap break-words select-text">
                    {previewFile.content}
                  </pre>
                </div>
              </div>
            )}
          </DialogContent>
        </Dialog>
      )}
    </Message>
  );
});
