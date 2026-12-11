import React, { useEffect, useState } from 'react';
import { i18n } from '#i18n';
import {
  MEMORY_TEXT_MAX,
  normalizeMemoryText,
  type Memory,
} from '@/lib/memoryFormat';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import {
  Field,
  FieldDescription,
  FieldError,
  FieldGroup,
  FieldLabel,
} from '@/components/ui/field';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { cn } from '@/lib/utils';

interface MemoryDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  memory: Memory | null;
  onSave: (text: string) => Promise<boolean>;
}

export function MemoryDialog({
  open,
  onOpenChange,
  memory,
  onSave,
}: MemoryDialogProps) {
  const [text, setText] = useState('');
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);

  const isEditing = Boolean(memory);

  useEffect(() => {
    if (open) {
      setText(memory?.text ?? '');
      setSubmitted(false);
      setSaving(false);
    }
  }, [open, memory]);

  const normalized = normalizeMemoryText(text);
  const isEmpty = normalized.length === 0;
  const isOverLimit = text.length > MEMORY_TEXT_MAX;
  const showEmptyError = submitted && isEmpty;
  const canSave = !isEmpty && !isOverLimit && !saving;

  const handleSubmit = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    setSubmitted(true);
    if (!canSave) return;

    setSaving(true);
    try {
      const ok = await onSave(text);
      if (ok) {
        onOpenChange(false);
      }
    } finally {
      setSaving(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
      e.preventDefault();
      void handleSubmit();
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent onKeyDown={handleKeyDown}>
        <DialogHeader>
          <DialogTitle>
            {isEditing ? i18n.t('memoryDialog.editTitle') : i18n.t('memoryDialog.addTitle')}
          </DialogTitle>
        </DialogHeader>

        <form onSubmit={handleSubmit} className="flex flex-col gap-4">
          <FieldGroup>
            <Field data-invalid={showEmptyError || isOverLimit}>
              <div className="flex items-center justify-between">
                <FieldLabel htmlFor="memory-text-input">
                  {i18n.t('memoryDialog.textLabel')}
                </FieldLabel>
                <span
                  className={cn(
                    'font-mono text-xs tabular-nums',
                    isOverLimit ? 'text-destructive font-medium' : 'text-muted-foreground',
                  )}
                >
                  {text.length} / {MEMORY_TEXT_MAX}
                </span>
              </div>
              <Textarea
                id="memory-text-input"
                value={text}
                onChange={(e) => setText(e.target.value)}
                placeholder={i18n.t('memoryDialog.textPlaceholder')}
                rows={4}
                autoFocus
                aria-invalid={showEmptyError || isOverLimit}
              />
              {showEmptyError && (
                <FieldError>{i18n.t('memoryDialog.validationEmpty')}</FieldError>
              )}
              {isOverLimit && (
                <FieldError>
                  {i18n.t('memoryDialog.validationTooLong', { max: MEMORY_TEXT_MAX })}
                </FieldError>
              )}
              <FieldDescription className="text-xs leading-relaxed">
                {i18n.t('memoryDialog.textHint')}
              </FieldDescription>
            </Field>
          </FieldGroup>

          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => onOpenChange(false)}
            >
              {i18n.t('memoryDialog.cancel')}
            </Button>
            <Button type="submit" disabled={!canSave}>
              {saving ? i18n.t('app.loading') : i18n.t('memoryDialog.save')}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
