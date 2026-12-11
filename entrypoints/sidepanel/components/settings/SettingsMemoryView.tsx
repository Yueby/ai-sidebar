import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { i18n } from '#i18n';
import {
  MEMORY_MAX_ENTRIES,
  MEMORY_PROMPT_BUDGET,
  type Memory,
} from '@/lib/memoryFormat';
import {
  addMemory,
  clearMemories,
  deleteMemory,
  listMemories,
  subscribeMemories,
  updateMemory,
} from '@/lib/memoryStore';
import { Button, buttonVariants } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { Badge } from '@/components/ui/badge';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from '@/components/ui/empty';
import { toast } from '@/components/ui/toast';
import { Brain, Info, Pencil, Plus, Sparkles, Trash2, User } from 'lucide-react';
import { cn } from '@/lib/utils';
import { InfoTip } from './InfoTip';
import { MemoryDialog } from './MemoryDialog';

/** Approximate character reserve for the fixed memory block heading injected into the prompt. */
const MEMORY_HEADING_RESERVE = 180;

function mapMemoryError(error: string): string {
  if (/non-empty/i.test(error)) return i18n.t('settings.memory.errorEmpty');
  if (/sensitive/i.test(error)) return i18n.t('settings.memory.errorSensitive');
  if (/full/i.test(error)) return i18n.t('settings.memory.errorFull', { max: MEMORY_MAX_ENTRIES });
  if (/already has that text|duplicate/i.test(error)) return i18n.t('settings.memory.errorDuplicate');
  if (/not found/i.test(error)) return i18n.t('settings.memory.errorNotFound');
  return i18n.t('settings.memory.errorGeneric');
}

function formatShortDate(timestamp: number): string {
  const date = new Date(timestamp);
  const now = new Date();
  const sameYear = date.getFullYear() === now.getFullYear();
  try {
    return new Intl.DateTimeFormat(
      undefined,
      sameYear
        ? { month: 'short', day: 'numeric' }
        : { year: 'numeric', month: 'short', day: 'numeric' },
    ).format(date);
  } catch {
    return date.toLocaleDateString();
  }
}

function formatFullDate(timestamp: number): string {
  try {
    return new Date(timestamp).toLocaleString();
  } catch {
    return '';
  }
}

function truncatePreview(text: string, maxLen = 48): string {
  return text.length > maxLen ? `${text.slice(0, maxLen).trimEnd()}…` : text;
}

export function SettingsMemoryView() {
  const [memories, setMemories] = useState<Memory[]>([]);
  const [loading, setLoading] = useState(true);
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());

  const [dialogOpen, setDialogOpen] = useState(false);
  const [editingMemory, setEditingMemory] = useState<Memory | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<Memory | null>(null);
  const [clearConfirmOpen, setClearConfirmOpen] = useState(false);

  const loadList = useCallback(async () => {
    try {
      const list = await listMemories();
      setMemories(list);
    } catch {
      toast.error(i18n.t('settings.memory.loadFailed'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    void listMemories()
      .then((list) => {
        if (active) setMemories(list);
      })
      .catch(() => {
        if (active) toast.error(i18n.t('settings.memory.loadFailed'));
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    const unsubscribe = subscribeMemories((next) => {
      setMemories(next);
      setLoading(false);
    });

    return () => {
      active = false;
      unsubscribe();
    };
  }, []);

  // Walk newest-first against the per-turn prompt character budget so older cut-off entries are marked.
  const omittedIds = useMemo(() => {
    const budget = MEMORY_PROMPT_BUDGET - MEMORY_HEADING_RESERVE;
    const omitted = new Set<string>();
    let used = 0;
    let exceeded = false;
    for (const memory of memories) {
      const cost = memory.text.length + 3;
      if (exceeded || used + cost > budget) {
        exceeded = true;
        omitted.add(memory.id);
      } else {
        used += cost;
      }
    }
    return omitted;
  }, [memories]);

  const isFull = memories.length >= MEMORY_MAX_ENTRIES;

  const openAddDialog = () => {
    if (isFull) return;
    setEditingMemory(null);
    setDialogOpen(true);
  };

  const openEditDialog = (memory: Memory) => {
    setEditingMemory(memory);
    setDialogOpen(true);
  };

  const toggleExpand = (id: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleSave = async (text: string): Promise<boolean> => {
    if (editingMemory) {
      const res = await updateMemory(editingMemory.id, text);
      if (res.ok) {
        toast.success(i18n.t('settings.memory.updateSuccess'));
        await loadList();
        return true;
      }
      toast.error(mapMemoryError(res.error));
      return false;
    }

    const res = await addMemory({ text, source: 'user' });
    if (res.ok) {
      if (res.duplicate) {
        toast.info(i18n.t('settings.memory.duplicateExists'));
      } else {
        toast.success(i18n.t('settings.memory.addSuccess'));
      }
      await loadList();
      return true;
    }
    toast.error(mapMemoryError(res.error));
    return false;
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    const res = await deleteMemory(deleteTarget.id);
    setDeleteTarget(null);
    if (res.ok) {
      toast.success(i18n.t('settings.memory.deleteSuccess'));
      await loadList();
    } else {
      toast.error(mapMemoryError(res.error));
      await loadList();
    }
  };

  const handleConfirmClearAll = async () => {
    const res = await clearMemories();
    setClearConfirmOpen(false);
    if (res.ok) {
      toast.success(i18n.t('settings.memory.clearSuccess'));
      await loadList();
    } else {
      toast.error(mapMemoryError(res.error));
    }
  };

  return (
    <div className="space-y-3.5 animate-in fade-in-0 duration-150 motion-reduce:animate-none">
      {/* Header row: title + count + quiet Clear all + Add */}
      <div className="flex items-center justify-between gap-2 flex-wrap">
        <div className="flex items-center gap-1.5 min-w-0">
          <Brain className="size-3.5 text-muted-foreground shrink-0" />
          <h2 className="text-xs font-semibold text-foreground">
            {i18n.t('settings.memory.title')}
          </h2>
          <span className="font-mono text-[11px] text-muted-foreground tabular-nums">
            {i18n.t('settings.memory.count', {
              count: memories.length,
              max: MEMORY_MAX_ENTRIES,
            })}
          </span>
          <InfoTip content={i18n.t('settings.memory.desc')} side="bottom" />
        </div>

        <div className="flex items-center gap-1.5 shrink-0">
          {memories.length > 0 && (
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => setClearConfirmOpen(true)}
              className="h-7 px-2 text-xs text-muted-foreground hover:text-destructive hover:bg-destructive/10"
            >
              {i18n.t('settings.memory.clearAll')}
            </Button>
          )}

          {isFull ? (
            <TooltipProvider delay={200}>
              <Tooltip>
                <TooltipTrigger
                  render={
                    <span className="inline-flex">
                      <Button
                        type="button"
                        size="xs"
                        disabled
                        className="h-7 px-2 text-xs gap-1"
                      >
                        <Plus className="size-3" />
                        <span>{i18n.t('settings.memory.add')}</span>
                      </Button>
                    </span>
                  }
                />
                <TooltipContent side="bottom">
                  {i18n.t('settings.memory.fullTooltip', { max: MEMORY_MAX_ENTRIES })}
                </TooltipContent>
              </Tooltip>
            </TooltipProvider>
          ) : (
            <Button
              type="button"
              size="xs"
              onClick={openAddDialog}
              className="h-7 px-2 text-xs gap-1"
            >
              <Plus className="size-3" />
              <span>{i18n.t('settings.memory.add')}</span>
            </Button>
          )}
        </div>
      </div>

      {/* Empty state or entries list */}
      {memories.length === 0 && !loading ? (
        <Card className="p-4 border-dashed">
          <Empty className="p-2">
            <EmptyHeader>
              <EmptyMedia variant="icon">
                <Brain className="size-6 text-muted-foreground/60" />
              </EmptyMedia>
              <EmptyTitle className="text-xs">
                {i18n.t('settings.memory.emptyTitle')}
              </EmptyTitle>
              <EmptyDescription className="text-[11px] leading-relaxed">
                {i18n.t('settings.memory.emptyDesc')}
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent className="pt-2 flex flex-col items-center gap-2.5">
              <p className="text-[11px] text-muted-foreground bg-muted/50 border border-border/50 rounded-md px-2.5 py-1.5 leading-snug text-center">
                {i18n.t('settings.memory.emptyExample')}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={openAddDialog}
                className="h-7 text-xs gap-1"
              >
                <Plus className="size-3" />
                <span>{i18n.t('settings.memory.emptyAction')}</span>
              </Button>
            </EmptyContent>
          </Empty>
        </Card>
      ) : (
        <TooltipProvider delay={200}>
          <div className="space-y-2">
            {memories.map((memory) => {
              const isModel = memory.source === 'model';
              const isOmitted = omittedIds.has(memory.id);
              const isExpanded = expandedIds.has(memory.id);

              return (
                <Card
                  key={memory.id}
                  className={cn(
                    'p-2.5 transition-colors group',
                    isOmitted && 'opacity-75 bg-muted/20',
                  )}
                >
                  {/* Top row: source badge + updated date + edit/delete icon buttons */}
                  <div className="flex items-center justify-between gap-2 min-w-0">
                    <div className="flex items-center gap-1.5 min-w-0 flex-1">
                      {isModel ? (
                        <Badge
                          variant="secondary"
                          className="text-[10px] h-4 px-1 py-0 gap-0.5 shrink-0"
                        >
                          <Sparkles className="size-2.5" />
                          <span>{i18n.t('settings.memory.sourceModel')}</span>
                        </Badge>
                      ) : (
                        <Badge
                          variant="outline"
                          className="text-[10px] h-4 px-1 py-0 gap-0.5 shrink-0 text-muted-foreground"
                        >
                          <User className="size-2.5" />
                          <span>{i18n.t('settings.memory.sourceUser')}</span>
                        </Badge>
                      )}

                      <span
                        className="text-[10px] text-muted-foreground tabular-nums truncate"
                        title={formatFullDate(memory.updatedAt)}
                      >
                        {formatShortDate(memory.updatedAt)}
                      </span>
                    </div>

                    <div className="flex items-center gap-0.5 shrink-0 opacity-75 group-hover:opacity-100 transition-opacity">
                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              onClick={() => openEditDialog(memory)}
                              aria-label={i18n.t('settings.memory.edit')}
                              className="size-6 text-muted-foreground hover:text-foreground"
                            >
                              <Pencil className="size-3" />
                              <span className="sr-only">
                                {i18n.t('settings.memory.edit')}
                              </span>
                            </Button>
                          }
                        />
                        <TooltipContent side="top">
                          {i18n.t('settings.memory.edit')}
                        </TooltipContent>
                      </Tooltip>

                      <Tooltip>
                        <TooltipTrigger
                          render={
                            <Button
                              type="button"
                              variant="ghost"
                              size="icon"
                              onClick={() => setDeleteTarget(memory)}
                              aria-label={i18n.t('settings.memory.delete')}
                              className="size-6 text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                            >
                              <Trash2 className="size-3" />
                              <span className="sr-only">
                                {i18n.t('settings.memory.delete')}
                              </span>
                            </Button>
                          }
                        />
                        <TooltipContent side="top">
                          {i18n.t('settings.memory.delete')}
                        </TooltipContent>
                      </Tooltip>
                    </div>
                  </div>

                  {/* Memory text (clamped to 3 lines, click to expand/collapse) */}
                  <button
                    type="button"
                    onClick={() => toggleExpand(memory.id)}
                    aria-expanded={isExpanded}
                    title={
                      isExpanded
                        ? i18n.t('settings.memory.collapseHint')
                        : memory.text
                    }
                    className={cn(
                      'mt-1.5 block w-full text-left text-xs text-foreground leading-relaxed break-words cursor-pointer rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50',
                      !isExpanded && 'line-clamp-3',
                    )}
                  >
                    {memory.text}
                  </button>

                  {/* Cut-off hint when entry exceeds per-turn prompt budget */}
                  {isOmitted && (
                    <div className="mt-1.5 flex items-center gap-1.5 text-[11px] text-muted-foreground bg-muted/50 px-2 py-0.5 rounded border border-border/40">
                      <Info className="size-3 shrink-0 text-muted-foreground/70" />
                      <span className="leading-tight">
                        {i18n.t('settings.memory.overBudgetHint')}
                      </span>
                    </div>
                  )}
                </Card>
              );
            })}
          </div>
        </TooltipProvider>
      )}

      {/* Subtle behavior footnote when entries exist */}
      {memories.length > 0 && (
        <p className="text-[11px] text-muted-foreground leading-relaxed px-0.5">
          {i18n.t('settings.memory.footerNote')}
        </p>
      )}

      {/* Add / Edit Dialog */}
      <MemoryDialog
        open={dialogOpen}
        onOpenChange={setDialogOpen}
        memory={editingMemory}
        onSave={handleSave}
      />

      {/* Single-entry delete confirmation */}
      <AlertDialog
        open={deleteTarget !== null}
        onOpenChange={(open) => !open && setDeleteTarget(null)}
      >
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {i18n.t('settings.memory.deleteConfirmTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {deleteTarget &&
                i18n.t('settings.memory.deleteConfirmDesc', {
                  preview: truncatePreview(deleteTarget.text),
                })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {i18n.t('settings.memory.deleteConfirmCancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              className={buttonVariants({ variant: 'destructive' })}
              onClick={handleConfirmDelete}
            >
              {i18n.t('settings.memory.deleteConfirmAction')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      {/* Clear all confirmation */}
      <AlertDialog open={clearConfirmOpen} onOpenChange={setClearConfirmOpen}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>
              {i18n.t('settings.memory.clearConfirmTitle')}
            </AlertDialogTitle>
            <AlertDialogDescription>
              {i18n.t('settings.memory.clearConfirmDesc', {
                count: memories.length,
              })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>
              {i18n.t('settings.memory.clearConfirmCancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              className={buttonVariants({ variant: 'destructive' })}
              onClick={handleConfirmClearAll}
            >
              {i18n.t('settings.memory.clearConfirmAction')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
