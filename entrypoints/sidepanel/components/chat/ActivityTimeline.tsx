import React, { useEffect, useMemo, useRef, useState } from 'react';
import { i18n } from '#i18n';
import {
  AlertCircle,
  ArrowDownUp,
  Brain,
  Camera,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Globe,
  HelpCircle,
  Minimize2,
  MousePointerClick,
  Search,
  ShieldAlert,
  Sparkles,
  Terminal,
  Wrench,
} from 'lucide-react';
import type { ToolResultMessage } from '@/lib/types';
import type { GateRequest } from '@/entrypoints/sidepanel/gateAdapter';
import { toolLabel } from '@/lib/toolLabels';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@/components/ui/collapsible';
import { Spinner } from '@/components/ui/spinner';
import { MarkdownView } from './MarkdownView';
import { cn } from '@/lib/utils';

export type ActivityEntry =
  | {
      kind: 'thinking';
      key: string;
      thinking: string;
      isGenerating?: boolean;
    }
  | {
      kind: 'commentary';
      key: string;
      text: string;
    }
  | {
      kind: 'tool';
      key: string;
      id?: string;
      name: string;
      args?: Record<string, unknown>;
      result?: ToolResultMessage | null;
      isExecuting?: boolean;
      isWaitingConfirmation?: boolean;
      isQueued?: boolean;
      gateKind?: 'confirm' | 'ask' | null;
      pendingGateTotal?: number;
    };

function toolCategoryIcon(name: string) {
  switch (name) {
    case 'read_page':
    case 'extract_page':
    case 'fetch_url':
    case 'open_page':
    case 'activate_page':
    case 'close_page':
    case 'search_page':
      return Globe;
    case 'search_web':
    case 'search_element':
      return Search;
    case 'click_element':
    case 'fill_element':
    case 'read_element':
      return MousePointerClick;
    case 'scroll_page':
      return ArrowDownUp;
    case 'screenshot_page':
      return Camera;
    case 'execute_js':
      return Terminal;
    case 'read_skill':
    case 'save_skill':
      return Sparkles;
    case 'save_memory':
      return Brain;
    case 'ask_user':
      return HelpCircle;
    case 'compact_context':
      return Minimize2;
    case 'read_time':
      return Clock;
    default:
      return Wrench;
  }
}

/** 从工具参数提炼一行简洁可读摘要，适合窄侧边栏单行展示 */
function formatArgsOneLine(args?: Record<string, unknown>): string {
  if (!args) return '';
  const keys = Object.keys(args);
  if (keys.length === 0) return '';

  // 常见动作工具的语义化摘要
  if (typeof args.url === 'string' && args.url.trim()) {
    return args.url.trim().replace(/^https?:\/\//, '').slice(0, 72);
  }
  if (typeof args.query === 'string' && args.query.trim()) {
    return args.query.trim().slice(0, 72);
  }
  if (typeof args.name === 'string' && args.name.trim()) {
    const role = typeof args.role === 'string' && args.role.trim() ? `${args.role.trim()} ` : '';
    return `${role}"${args.name.trim()}"`.slice(0, 72);
  }
  if (typeof args.selector === 'string' && args.selector.trim()) {
    return args.selector.trim().slice(0, 72);
  }
  if (typeof args.question === 'string' && args.question.trim()) {
    return args.question.trim().slice(0, 72);
  }
  if (typeof args.direction === 'string' && args.direction.trim()) {
    return args.direction.trim();
  }

  if (keys.length === 1) {
    const key = keys[0]!;
    const val = args[key];
    if (typeof val === 'string') return val.trim().slice(0, 72);
    if (typeof val === 'number' || typeof val === 'boolean') return `${key}: ${val}`;
  }

  try {
    const str = JSON.stringify(args);
    return str.length > 72 ? `${str.slice(0, 72)}…` : str;
  } catch {
    return '';
  }
}

function isResultDenied(result?: ToolResultMessage | null): boolean {
  if (!result) return false;
  if (result.details?.denied === true) return true;
  if (!result.content) return false;
  return result.content.some(
    (c) => c.type === 'text' && c.text.includes('User denied permission'),
  );
}

function isResultError(result?: ToolResultMessage | null): boolean {
  return result?.isError === true || isResultDenied(result);
}

/** Codex 风格单行思考条目（无外框，点击展开左侧引导线正文） */
export function ActivityThinkingRow({
  thinking,
  isGenerating = false,
  defaultOpen = false,
}: {
  thinking: string;
  isGenerating?: boolean;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);

  const latestLine = useMemo(() => {
    const lines = thinking
      .split('\n')
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    return lines[lines.length - 1] ?? '';
  }, [thinking]);

  if (!thinking || !thinking.trim()) return null;

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="w-full min-w-0">
      <CollapsibleTrigger
        render={
          <button
            type="button"
            data-open={open}
            className="group/row flex min-h-6 w-full items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left select-none transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
        }
      >
        {isGenerating ? (
          <Spinner className="size-3 shrink-0 text-muted-foreground" />
        ) : (
          <Brain className="size-3 shrink-0 text-muted-foreground/80" />
        )}
        <span
          className={cn(
            'shrink-0 text-xs leading-tight',
            isGenerating ? 'font-medium text-foreground/85' : 'text-muted-foreground',
          )}
        >
          {isGenerating ? i18n.t('messages.thinking') : i18n.t('messages.thinkingDone')}
        </span>
        {!open && latestLine && (
          <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground/65">
            {latestLine}
          </span>
        )}
        {open && <span className="flex-1" />}
        {open ? (
          <ChevronDown className="size-3 shrink-0 text-muted-foreground/70" />
        ) : (
          <ChevronRight className="size-3 shrink-0 text-muted-foreground/70 opacity-0 transition-opacity group-hover/row:opacity-100 group-focus-visible/row:opacity-100" />
        )}
      </CollapsibleTrigger>

      <CollapsibleContent>
        <div className="ml-2.5 my-1 border-l border-border/60 pl-2.5 py-0.5 text-[11px] leading-relaxed text-muted-foreground whitespace-pre-wrap break-words animate-in fade-in-0 slide-in-from-top-1 duration-150 motion-reduce:animate-none">
          {thinking}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Codex 风格单行工具条目（无边框卡片，展开显示原始工具名、参数与结果） */
export function ActivityToolRow({
  name,
  args,
  result,
  isExecuting,
  isWaitingConfirmation,
  isQueued,
  gateKind,
  pendingGateTotal,
}: Omit<Extract<ActivityEntry, { kind: 'tool' }>, 'kind' | 'key'>) {
  const [open, setOpen] = useState(false);
  const label = toolLabel(name);
  const CategoryIcon = toolCategoryIcon(name);

  const denied = useMemo(() => isResultDenied(result), [result]);
  const error = result?.isError === true || denied;
  const isDone = Boolean(result) && !isExecuting && !isWaitingConfirmation && !isQueued;
  const isAskGate = gateKind === 'ask';

  const argsSummary = useMemo(() => formatArgsOneLine(args), [args]);

  const resultText = useMemo(() => {
    if (!result?.content) return '';
    if (denied) return i18n.t('messages.denied');
    return result.content.map((c) => (c.type === 'text' ? c.text : '')).join('');
  }, [result, denied]);

  const isTruncated = resultText.length > 500;
  const displayResultText = isTruncated ? `${resultText.slice(0, 500)}...` : resultText;

  const leadingIcon = isWaitingConfirmation ? (
    isAskGate ? (
      <HelpCircle className="size-3 shrink-0 text-primary" />
    ) : (
      <ShieldAlert className="size-3 shrink-0 text-foreground/80" />
    )
  ) : isExecuting ? (
    <Spinner className="size-3 shrink-0 text-muted-foreground" />
  ) : error ? (
    <AlertCircle className="size-3 shrink-0 text-destructive" />
  ) : isQueued ? (
    <Clock className="size-3 shrink-0 text-muted-foreground/65" />
  ) : (
    <CategoryIcon className="size-3 shrink-0 text-muted-foreground/80" />
  );

  const isActiveOrNotable = Boolean(isWaitingConfirmation || isExecuting || isQueued || error);

  const statusIndicator = isWaitingConfirmation ? (
    <span
      className={cn(
        'shrink-0 text-[10px] font-medium animate-pulse',
        isAskGate ? 'text-primary' : 'text-foreground/80',
      )}
    >
      {isAskGate ? i18n.t('messages.waitingReply') : i18n.t('messages.waitingConfirm')}
      {pendingGateTotal && pendingGateTotal > 1
        ? ` ${i18n.t('messages.pendingGates', { total: pendingGateTotal })}`
        : ''}
    </span>
  ) : isQueued ? (
    <span className="shrink-0 text-[10px] text-muted-foreground/75">
      {i18n.t('messages.queued')}
    </span>
  ) : isExecuting ? (
    <span className="shrink-0 text-[10px] text-muted-foreground animate-pulse">
      {i18n.t('messages.executing')}
    </span>
  ) : denied ? (
    <span className="shrink-0 text-[10px] font-medium text-destructive">
      {i18n.t('messages.userDenied')}
    </span>
  ) : error ? (
    <span className="shrink-0 text-[10px] font-medium text-destructive">
      {i18n.t('messages.failed')}
    </span>
  ) : null;

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="w-full min-w-0">
      <CollapsibleTrigger
        render={
          <button
            type="button"
            data-open={open}
            className={cn(
              'group/row flex min-h-6 w-full items-center gap-1.5 rounded-md px-1.5 py-0.5 text-left select-none transition-colors hover:bg-muted/50 focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring',
              isWaitingConfirmation && (isAskGate ? 'bg-primary/5' : 'bg-muted/50'),
            )}
          />
        }
      >
        {leadingIcon}
        <span
          className={cn(
            'shrink-0 text-xs leading-tight',
            error
              ? 'font-medium text-destructive'
              : isActiveOrNotable
                ? 'font-medium text-foreground/90'
                : 'text-foreground/80',
          )}
        >
          {label}
        </span>
        {argsSummary ? (
          <span className="min-w-0 flex-1 truncate font-mono text-[11px] text-muted-foreground/70">
            {argsSummary}
          </span>
        ) : (
          <span className="flex-1" />
        )}
        {statusIndicator}
        {open ? (
          <ChevronDown className="size-3 shrink-0 text-muted-foreground/70" />
        ) : (
          <ChevronRight
            className={cn(
              'size-3 shrink-0 text-muted-foreground/70 transition-opacity',
              isActiveOrNotable
                ? 'opacity-60 group-hover/row:opacity-100'
                : 'opacity-0 group-hover/row:opacity-100 group-focus-visible/row:opacity-100',
            )}
          />
        )}
      </CollapsibleTrigger>

      <CollapsibleContent>
        <div className="ml-2.5 my-1 border-l border-border/60 pl-2.5 py-1 space-y-1.5 text-[11px] animate-in fade-in-0 slide-in-from-top-1 duration-150 motion-reduce:animate-none">
          <div className="flex items-center gap-1.5 text-[10px] text-muted-foreground">
            <span>{i18n.t('messages.toolNameLabel')}</span>
            <code className="rounded bg-muted/60 px-1 py-0.5 font-mono text-[10px] text-foreground/85">
              {name}
            </code>
          </div>

          {args && Object.keys(args).length > 0 && (
            <div className="space-y-0.5">
              <div className="text-[10px] font-medium text-muted-foreground">
                {i18n.t('messages.callArgs')}
              </div>
              <pre className="max-h-36 overflow-auto rounded bg-muted/40 px-2 py-1.5 font-mono text-[10px] leading-relaxed text-foreground/85 whitespace-pre-wrap break-all">
                {JSON.stringify(args, null, 2)}
              </pre>
            </div>
          )}

          <div className="space-y-0.5">
            <div className="flex items-center justify-between text-[10px] font-medium text-muted-foreground">
              <span>{i18n.t('messages.result')}</span>
              {isTruncated && (
                <span className="text-[9px] text-muted-foreground/70">
                  {i18n.t('messages.resultTruncated', { total: resultText.length })}
                </span>
              )}
            </div>

            {isWaitingConfirmation ? (
              <div className="py-0.5 text-[10px] italic text-muted-foreground">
                {i18n.t('messages.waitingUserConfirm')}
              </div>
            ) : isQueued ? (
              <div className="py-0.5 text-[10px] italic text-muted-foreground">
                {i18n.t('messages.queuedBehind')}
              </div>
            ) : isExecuting ? (
              <div className="py-0.5 text-[10px] italic text-muted-foreground">
                {i18n.t('messages.waitingResult')}
              </div>
            ) : resultText ? (
              <pre
                className={cn(
                  'max-h-48 overflow-auto rounded px-2 py-1.5 font-mono text-[10px] leading-relaxed whitespace-pre-wrap break-all',
                  error
                    ? 'bg-destructive/5 text-destructive border border-destructive/20'
                    : 'bg-muted/40 text-muted-foreground',
                )}
              >
                {displayResultText}
              </pre>
            ) : isDone ? (
              <div className="py-0.5 text-[10px] italic text-muted-foreground">
                {i18n.t('messages.completedNoOutput')}
              </div>
            ) : (
              <div className="py-0.5 text-[10px] italic text-muted-foreground">
                {i18n.t('messages.waitingResultMore')}
              </div>
            )}
          </div>
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

interface ActivityTimelineProps {
  entries: ActivityEntry[];
  isStreaming: boolean;
  activeGateRequest?: GateRequest | null;
  sessionKey: string;
}

/**
 * 回合级 Codex 风格可折叠过程时间线：
 * - 单条纯思考（无工具调用）直接渲染单层 ActivityThinkingRow，避免二次点击嵌套；
 * - 含工具调用或多步过程时聚合为一条清爽的可折叠时间线（运行中/待确认/有错误默认展开，完成后自动收起为单行摘要）。
 */
export function ActivityTimeline({
  entries,
  isStreaming,
  activeGateRequest,
  sessionKey,
}: ActivityTimelineProps) {
  const stats = useMemo(() => {
    let toolCount = 0;
    let thinkingCount = 0;
    let hasError = false;
    let hasWaitingGate = false;
    let isAskGate = false;
    let anyExecuting = false;
    const toolNames: string[] = [];
    let latestActiveLabel = '';

    for (const entry of entries) {
      if (entry.kind === 'thinking') {
        thinkingCount += 1;
        if (entry.isGenerating) {
          latestActiveLabel = i18n.t('messages.thinking');
        }
      } else if (entry.kind === 'tool') {
        toolCount += 1;
        const lbl = toolLabel(entry.name);
        if (toolNames[toolNames.length - 1] !== lbl) {
          toolNames.push(lbl);
        }
        if (entry.isWaitingConfirmation) {
          hasWaitingGate = true;
          if (entry.gateKind === 'ask') isAskGate = true;
          latestActiveLabel = lbl;
        }
        if (entry.isExecuting) {
          anyExecuting = true;
          latestActiveLabel = lbl;
        }
        if (isResultError(entry.result)) {
          hasError = true;
        }
      }
    }

    return {
      toolCount,
      thinkingCount,
      totalSteps: toolCount + thinkingCount,
      hasError,
      hasWaitingGate,
      isAskGate,
      anyExecuting,
      toolNames,
      latestActiveLabel,
    };
  }, [entries]);

  const isActive = Boolean(isStreaming || stats.hasWaitingGate || stats.anyExecuting || activeGateRequest);
  const userToggledRef = useRef(false);
  const lastSessionKeyRef = useRef(sessionKey);
  const prevActiveRef = useRef(isActive);

  const [open, setOpen] = useState<boolean>(() => isActive || stats.hasError);

  if (lastSessionKeyRef.current !== sessionKey) {
    lastSessionKeyRef.current = sessionKey;
    userToggledRef.current = false;
  }

  useEffect(() => {
    const wasActive = prevActiveRef.current;
    prevActiveRef.current = isActive;

    if (userToggledRef.current) return;
    if (isActive && !wasActive) {
      setOpen(true);
    } else if (!isActive && wasActive) {
      setOpen(stats.hasError);
    } else if (stats.hasError && !open) {
      setOpen(true);
    }
  }, [isActive, stats.hasError, open]);

  if (entries.length === 0) return null;

  // 单条纯思考（无工具、无中间文本）直接展示单层思考行，省去多余嵌套
  if (entries.length === 1 && entries[0]!.kind === 'thinking') {
    const only = entries[0]!;
    return (
      <div className="mb-1 w-full">
        <ActivityThinkingRow
          thinking={only.thinking}
          isGenerating={only.isGenerating}
          defaultOpen={false}
        />
      </div>
    );
  }

  const handleOpenChange = (next: boolean) => {
    userToggledRef.current = true;
    setOpen(next);
  };

  let summaryText: string;
  if (stats.hasWaitingGate) {
    summaryText = stats.isAskGate
      ? i18n.t('messages.activityWaitingReply')
      : i18n.t('messages.activityWaiting');
  } else if (isActive) {
    summaryText = i18n.t('messages.activityRunning');
  } else if (stats.toolCount === 0 && stats.thinkingCount > 0) {
    summaryText = i18n.t('messages.thinkingDone');
  } else if (stats.thinkingCount === 0 && stats.toolCount > 0) {
    summaryText =
      stats.toolCount === 1
        ? i18n.t('messages.activityToolDoneSingle')
        : i18n.t('messages.activityToolsDone', { count: stats.toolCount });
  } else {
    summaryText =
      stats.totalSteps === 1
        ? i18n.t('messages.activityStepDoneSingle')
        : i18n.t('messages.activityStepsDone', { count: stats.totalSteps });
  }

  const previewSuffix = isActive
    ? stats.latestActiveLabel
    : !open && stats.toolNames.length > 0
      ? stats.toolNames.slice(0, 3).join(' · ')
      : '';

  const headerIcon = stats.hasWaitingGate ? (
    stats.isAskGate ? (
      <HelpCircle className="size-3 shrink-0 text-primary" />
    ) : (
      <ShieldAlert className="size-3 shrink-0 text-foreground/80" />
    )
  ) : isActive ? (
    <Spinner className="size-3 shrink-0 text-muted-foreground" />
  ) : stats.hasError ? (
    <AlertCircle className="size-3 shrink-0 text-destructive" />
  ) : stats.toolCount === 0 ? (
    <Brain className="size-3 shrink-0 text-muted-foreground/75" />
  ) : (
    <Check className="size-3 shrink-0 text-muted-foreground/75" />
  );

  return (
    <Collapsible open={open} onOpenChange={handleOpenChange} className="mb-1 w-full min-w-0">
      <CollapsibleTrigger
        render={
          <button
            type="button"
            aria-label={i18n.t(open ? 'messages.activityCollapse' : 'messages.activityExpand')}
            className="group/timeline flex min-h-6 w-full items-center gap-1.5 rounded-md px-1 py-0.5 text-left text-xs text-muted-foreground select-none transition-colors hover:bg-muted/40 hover:text-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
          />
        }
      >
        {headerIcon}
        <span
          className={cn(
            'shrink-0 text-xs leading-tight',
            stats.hasWaitingGate || isActive
              ? 'font-medium text-foreground/85'
              : 'font-medium text-muted-foreground group-hover/timeline:text-foreground',
          )}
        >
          {summaryText}
        </span>
        {previewSuffix && (
          <span className="min-w-0 flex-1 truncate text-[11px] text-muted-foreground/65">
            {previewSuffix}
          </span>
        )}
        {!previewSuffix && <span className="flex-1" />}
        {stats.hasError && !open && (
          <span className="shrink-0 text-[10px] font-medium text-destructive">
            {i18n.t('messages.activityFailedHint')}
          </span>
        )}
        {open ? (
          <ChevronDown className="size-3 shrink-0 text-muted-foreground/70" />
        ) : (
          <ChevronRight className="size-3 shrink-0 text-muted-foreground/70" />
        )}
      </CollapsibleTrigger>

      <CollapsibleContent>
        <div className="mt-0.5 ml-1.5 border-l border-border/50 pl-2 space-y-0.5 py-0.5 animate-in fade-in-0 slide-in-from-top-1 duration-150 motion-reduce:animate-none">
          {entries.map((entry) => {
            if (entry.kind === 'thinking') {
              return (
                <ActivityThinkingRow
                  key={entry.key}
                  thinking={entry.thinking}
                  isGenerating={entry.isGenerating}
                />
              );
            }
            if (entry.kind === 'commentary') {
              return (
                <div
                  key={entry.key}
                  className="px-1.5 py-0.5 text-[11px] leading-relaxed text-muted-foreground/85"
                >
                  <MarkdownView content={entry.text} />
                </div>
              );
            }
            return (
              <ActivityToolRow
                key={entry.key}
                id={entry.id}
                name={entry.name}
                args={entry.args}
                result={entry.result}
                isExecuting={entry.isExecuting}
                isWaitingConfirmation={entry.isWaitingConfirmation}
                isQueued={entry.isQueued}
                gateKind={entry.gateKind}
                pendingGateTotal={entry.pendingGateTotal}
              />
            );
          })}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}
