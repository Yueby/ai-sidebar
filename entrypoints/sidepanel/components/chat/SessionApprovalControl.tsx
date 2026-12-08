import React, { useState, useRef, useSyncExternalStore } from 'react';
import { i18n } from '#i18n';
import { Shield, ShieldAlert, ChevronDown } from 'lucide-react';
import type { SessionApprovalMode } from '@/lib/types';
import { isApprovalModeDirty, subscribeApprovalModeDirty } from '@/entrypoints/sidepanel/store/settingsSlice';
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
  /** 保留可选签名兼容旧调用方;权限模式已升级为全局持久化设置 */
  sessionId?: string | null;
  mode: SessionApprovalMode;
  onSetMode: (mode: SessionApprovalMode) => Promise<boolean>;
  disabled?: boolean;
}

export function SessionApprovalControl({
  mode = 'ask',
  onSetMode,
  disabled = false,
}: SessionApprovalControlProps) {
  const [dialogOpen, setDialogOpen] = useState(false);
  const [isSaving, setIsSaving] = useState(false);
  const opCounterRef = useRef(0);
  const pendingUpgradeRef = useRef(false);

  const isDirty = useSyncExternalStore(
    subscribeApprovalModeDirty,
    isApprovalModeDirty,
  );

  const handleSelectMode = (newMode: SessionApprovalMode) => {
    if (disabled) return;

    if (newMode === 'full') {
      if (mode === 'full') return;
      setDialogOpen(true);
      return;
    }

    // newMode === 'ask':
    // 允许取消正在在途升档的 full，也允许因 dirty 或重试需要对当前已是 ask 再次调用 onSetMode('ask')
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
    if (pendingUpgradeRef.current) {
      setDialogOpen(false);
      return;
    }
    const opId = ++opCounterRef.current;
    pendingUpgradeRef.current = true;
    setIsSaving(true);
    try {
      const success = await onSetMode('full');
      if (opCounterRef.current === opId) {
        if (!success) {
          toast.error(i18n.t('approvalMode.failedToast'));
        }
      }
    } catch {
      if (opCounterRef.current === opId) {
        toast.error(i18n.t('approvalMode.failedToast'));
      }
    } finally {
      if (opCounterRef.current === opId) {
        pendingUpgradeRef.current = false;
        setIsSaving(false);
        setDialogOpen(false);
      }
    }
  };

  const handleCancelDialog = () => {
    const wasSaving = pendingUpgradeRef.current;
    pendingUpgradeRef.current = false;
    opCounterRef.current++;
    setIsSaving(false);
    setDialogOpen(false);

    // 如果在保存 pending 期间点击取消，必须向 store 发出 ask 意图，打断或撤销在途 full
    if (wasSaving) {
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
