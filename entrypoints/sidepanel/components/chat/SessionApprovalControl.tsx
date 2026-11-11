import React, { useState, useEffect, useRef, useSyncExternalStore } from 'react';
import { i18n } from '#i18n';
import { Shield, ShieldAlert, ChevronDown } from 'lucide-react';
import type { SessionApprovalMode } from '@/lib/types';
import { isSessionModeDirty, subscribeSessionModeDirty } from '@/entrypoints/sidepanel/store/sessionSlice';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Spinner } from '@/components/ui/spinner';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
} from '@/components/ui/dropdown-menu';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogCancel,
  AlertDialogAction,
} from '@/components/ui/alert-dialog';
import { Tooltip, TooltipTrigger, TooltipContent } from '@/components/ui/tooltip';
import { toast } from '@/components/ui/toast';

interface SessionApprovalControlProps {
  sessionId: string | null;
  mode: SessionApprovalMode;
  onSetMode: (mode: SessionApprovalMode) => Promise<boolean>;
  disabled?: boolean;
}

export function SessionApprovalControl({
  sessionId,
  mode = 'ask',
  onSetMode,
  disabled = false,
}: SessionApprovalControlProps) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const targetSessionIdRef = useRef<string | null>(sessionId);
  const opCounterRef = useRef(0);
  const pendingUpgradeRef = useRef(false);

  const isDirty = useSyncExternalStore(
    subscribeSessionModeDirty,
    () => (sessionId ? isSessionModeDirty(sessionId) : false),
  );

  // 会话切换后不串 session: 切换会话时自动关闭弹窗并重置 pending 态
  useEffect(() => {
    targetSessionIdRef.current = sessionId;
    opCounterRef.current++;
    pendingUpgradeRef.current = false;
    setDialogOpen(false);
    setIsSaving(false);
  }, [sessionId]);

  const handleSelectMode = (newMode: SessionApprovalMode) => {
    if (disabled || !sessionId) return;

    if (newMode === 'full') {
      if (mode === 'full') return;
      targetSessionIdRef.current = sessionId;
      setDialogOpen(true);
      return;
    }

    // newMode === 'ask':
    // 允许取消正在在途升档的 full，也允许因 dirty 或重试需要对当前已是 ask 再次调用 onSetMode('ask')
    targetSessionIdRef.current = sessionId;
    if (dialogOpen) setDialogOpen(false);
    if (pendingUpgradeRef.current) {
      pendingUpgradeRef.current = false;
      setIsSaving(false);
      opCounterRef.current++;
    }

    void (async () => {
      try {
        const success = await onSetMode('ask');
        if (!success) {
          toast.error(i18n.t('approvalMode.failedToast'));
        }
      } catch {
        toast.error(i18n.t('approvalMode.failedToast'));
      }
    })();
  };

  const handleConfirmFull = async () => {
    if (pendingUpgradeRef.current || !sessionId || targetSessionIdRef.current !== sessionId) {
      setDialogOpen(false);
      return;
    }
    const capturedSessionId = sessionId;
    const opId = ++opCounterRef.current;
    pendingUpgradeRef.current = true;
    setIsSaving(true);
    try {
      const success = await onSetMode('full');
      if (opCounterRef.current === opId && targetSessionIdRef.current === capturedSessionId) {
        if (!success) {
          toast.error(i18n.t('approvalMode.failedToast'));
        }
      }
    } catch {
      if (opCounterRef.current === opId && targetSessionIdRef.current === capturedSessionId) {
        toast.error(i18n.t('approvalMode.failedToast'));
      }
    } finally {
      if (opCounterRef.current === opId && targetSessionIdRef.current === capturedSessionId) {
        pendingUpgradeRef.current = false;
        setIsSaving(false);
        setDialogOpen(false);
      }
    }
  };

  const handleCancelDialog = () => {
    const capturedSessionId = sessionId;
    const wasSaving = pendingUpgradeRef.current;
    pendingUpgradeRef.current = false;
    opCounterRef.current++;
    setIsSaving(false);
    setDialogOpen(false);

    // 如果在保存 pending 期间点击取消，必须向 store 发出 ask 意图，打断或撤销在途 full
    if (wasSaving && capturedSessionId && targetSessionIdRef.current === capturedSessionId) {
      void (async () => {
        try {
          const success = await onSetMode('ask');
          if (!success) {
            toast.error(i18n.t('approvalMode.failedToast'));
          }
        } catch {
          toast.error(i18n.t('approvalMode.failedToast'));
        }
      })();
    }
  };

  if (!sessionId) return null;

  return (
    <>
      <DropdownMenu>
        <Tooltip>
          <TooltipTrigger
            render={
              <DropdownMenuTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    disabled={disabled}
                    aria-label={mode === 'full' ? i18n.t('approvalMode.full') : i18n.t('approvalMode.ask')}
                  />
                }
              />
            }
          >
            {mode === 'full' ? (
              <>
                <ShieldAlert />
                <Badge variant="secondary">
                  {i18n.t('approvalMode.full')}
                </Badge>
              </>
            ) : (
              <>
                <Shield />
                <span>{i18n.t('approvalMode.ask')}</span>
              </>
            )}
            <ChevronDown />
          </TooltipTrigger>
          <TooltipContent side="top">
            {isDirty
              ? i18n.t('approvalMode.dirtyTooltip')
              : mode === 'full'
                ? i18n.t('approvalMode.fullTooltip')
                : i18n.t('approvalMode.askTooltip')}
          </TooltipContent>
        </Tooltip>

        <DropdownMenuContent align="start" className="w-36">
          <DropdownMenuRadioGroup value={mode}>
            <DropdownMenuRadioItem
              value="ask"
              onClick={() => handleSelectMode('ask')}
            >
              {i18n.t('approvalMode.ask')}
            </DropdownMenuRadioItem>
            <DropdownMenuRadioItem
              value="full"
              onClick={() => handleSelectMode('full')}
            >
              {i18n.t('approvalMode.full')}
            </DropdownMenuRadioItem>
          </DropdownMenuRadioGroup>
        </DropdownMenuContent>
      </DropdownMenu>

      <AlertDialog
        open={dialogOpen}
        onOpenChange={(open) => {
          if (!open) handleCancelDialog();
          else setDialogOpen(true);
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>{i18n.t('approvalMode.dialogTitle')}</AlertDialogTitle>
            <AlertDialogDescription className="whitespace-pre-line">
              {i18n.t('approvalMode.dialogDesc')}
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel
              onClick={(e) => {
                e.preventDefault();
                handleCancelDialog();
              }}
            >
              {i18n.t('approvalMode.dialogCancel')}
            </AlertDialogCancel>
            <AlertDialogAction
              disabled={isSaving}
              onClick={(e) => {
                e.preventDefault();
                void handleConfirmFull();
              }}
            >
              {isSaving && <Spinner className="size-3 shrink-0 mr-1" />}
              {i18n.t('approvalMode.dialogConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
