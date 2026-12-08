import React, { useState, useEffect } from 'react';
import type { ModelConfig, ReasoningLevel } from '@/lib/types';
import { REASONING_LEVELS } from '@/lib/types';
import { reasoningLabel } from '@/lib/reasoningLabels';
import { i18n } from '#i18n';
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFooter,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Checkbox } from '@/components/ui/checkbox';
import { Field, FieldContent, FieldGroup, FieldLabel, FieldDescription } from '@/components/ui/field';

interface ModelConfigDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  model: ModelConfig | null;
  onSave: (model: ModelConfig) => void;
}

// 候选档位 = 除 off 外的全部等级,文案统一取自 lib/reasoningLabels(收敛 i18n)
const CANDIDATE_REASONING_LEVELS: Array<{ value: ReasoningLevel; label: string }> = REASONING_LEVELS.filter(
  (l) => l !== 'off',
).map((value) => ({ value, label: reasoningLabel(value).full }));

export function ModelConfigDialog({
  open,
  onOpenChange,
  model,
  onSave,
}: ModelConfigDialogProps) {
  const isEditing = Boolean(model && model.id);

  const [id, setId] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [contextWindow, setContextWindow] = useState<string>('');
  const [maxTokens, setMaxTokens] = useState<string>('');
  const [tools, setTools] = useState(false);
  const [vision, setVision] = useState(false);
  const [reasoning, setReasoning] = useState(false);
  const [canDisableReasoning, setCanDisableReasoning] = useState(true);
  const [reasoningLevels, setReasoningLevels] = useState<ReasoningLevel[]>([]);

  useEffect(() => {
    if (open) {
      if (model) {
        setId(model.id || '');
        setDisplayName(model.displayName || '');
        setContextWindow(model.contextWindow != null ? String(model.contextWindow) : '');
        setMaxTokens(model.maxTokens != null ? String(model.maxTokens) : '');
        setTools(model.tools ?? false);
        setVision(model.vision ?? false);
        setReasoning(model.reasoning ?? false);
        setCanDisableReasoning(model.canDisableReasoning !== false);
        setReasoningLevels(model.reasoningLevels ?? []);
      } else {
        setId('');
        setDisplayName('');
        setContextWindow('128000');
        setMaxTokens('4096');
        setTools(false);
        setVision(false);
        setReasoning(false);
        setCanDisableReasoning(true);
        setReasoningLevels([]);
      }
    }
  }, [open, model]);

  const handleToggleLevel = (level: ReasoningLevel) => {
    setReasoningLevels((prev) => {
      if (prev.includes(level)) {
        return prev.filter((l) => l !== level);
      }
      return [...prev, level];
    });
  };

  const handleSave = () => {
    const trimmedId = id.trim();
    if (!trimmedId) return;

    const config: ModelConfig = {
      id: trimmedId,
      displayName: displayName.trim() || undefined,
      contextWindow: contextWindow.trim() ? parseInt(contextWindow, 10) || undefined : undefined,
      maxTokens: maxTokens.trim() ? parseInt(maxTokens, 10) || undefined : undefined,
      tools,
      vision,
      reasoning,
      canDisableReasoning: reasoning && !canDisableReasoning ? false : undefined,
      reasoningLevels: reasoning && reasoningLevels.length > 0 ? reasoningLevels : undefined,
      prefilled: model?.prefilled,
    };

    onSave(config);
    onOpenChange(false);
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-h-[calc(100dvh-2rem)] flex flex-col">
        <DialogHeader>
          <DialogTitle>
            {isEditing ? i18n.t('modelConfig.editTitle') : i18n.t('modelConfig.addTitle')}
          </DialogTitle>
          <DialogDescription>
            {i18n.t('modelConfig.subtitle')}
          </DialogDescription>
        </DialogHeader>

        <FieldGroup className="flex-1 min-h-0 overflow-y-auto gap-3 py-1 pr-0.5 *:shrink-0">
          {/* Model ID */}
          <Field>
            <FieldLabel className="text-xs">{i18n.t('modelConfig.modelIdLabel')}</FieldLabel>
            <Input
              value={id}
              onChange={(e) => setId(e.target.value)}
              disabled={isEditing}
              placeholder={i18n.t('modelConfig.modelIdPlaceholder')}
              className="h-8 text-xs font-mono"
            />
          </Field>

          {/* Display Name */}
          <Field>
            <FieldLabel className="text-xs">{i18n.t('modelConfig.nameLabel')}</FieldLabel>
            <Input
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder={i18n.t('modelConfig.namePlaceholder')}
              className="h-8 text-xs"
            />
          </Field>

          {/* Token limits: 2-column */}
          <div className="grid grid-cols-2 gap-2">
            <Field>
              <FieldLabel className="text-xs">{i18n.t('modelConfig.contextWindowLabel')}</FieldLabel>
              <Input
                type="number"
                value={contextWindow}
                onChange={(e) => setContextWindow(e.target.value)}
                placeholder="128000"
                className="h-8 text-xs font-mono"
              />
            </Field>
            <Field>
              <FieldLabel className="text-xs">{i18n.t('modelConfig.maxOutputLabel')}</FieldLabel>
              <Input
                type="number"
                value={maxTokens}
                onChange={(e) => setMaxTokens(e.target.value)}
                placeholder="4096"
                className="h-8 text-xs font-mono"
              />
            </Field>
          </div>

          {/* Capability Switches */}
          <div className="rounded-lg border bg-muted/30 p-2.5 space-y-2.5 text-xs">
            <Field orientation="horizontal">
              <FieldLabel className="text-xs font-normal text-foreground">{i18n.t('modelConfig.tools')}</FieldLabel>
              <Switch checked={tools} onCheckedChange={setTools} size="sm" />
            </Field>

            <Field orientation="horizontal">
              <FieldLabel className="text-xs font-normal text-foreground">{i18n.t('modelConfig.vision')}</FieldLabel>
              <Switch checked={vision} onCheckedChange={setVision} size="sm" />
            </Field>

            <div className="space-y-2">
              <Field orientation="horizontal">
                <FieldLabel className="text-xs font-normal text-foreground">{i18n.t('modelConfig.reasoning')}</FieldLabel>
                <Switch checked={reasoning} onCheckedChange={setReasoning} size="sm" />
              </Field>

              {/* Reasoning Levels Multi-select */}
              {reasoning && (
                <div className="pt-2 border-t space-y-2.5 animate-in fade-in duration-150">
                  <Field orientation="horizontal" className="items-center justify-between gap-2">
                    <FieldContent className="gap-0.5 min-w-0">
                      <FieldLabel htmlFor="can-disable-reasoning" className="text-xs font-normal text-foreground">
                        {i18n.t('modelConfig.canDisableReasoning')}
                      </FieldLabel>
                      <FieldDescription className="text-[11px] leading-snug text-muted-foreground">
                        {i18n.t('modelConfig.canDisableReasoningHint')}
                      </FieldDescription>
                    </FieldContent>
                    <Switch
                      id="can-disable-reasoning"
                      checked={canDisableReasoning}
                      onCheckedChange={setCanDisableReasoning}
                      size="sm"
                    />
                  </Field>

                  <div className="space-y-1.5">
                    <FieldDescription className="text-[11px] text-muted-foreground">
                      {i18n.t('modelConfig.supportedLevelsHint')}
                    </FieldDescription>
                    <div className="grid grid-cols-2 gap-2 pt-0.5">
                      {CANDIDATE_REASONING_LEVELS.map((opt) => {
                        const isChecked = reasoningLevels.includes(opt.value);
                        return (
                          <Field key={opt.value} orientation="horizontal" className="gap-1.5">
                            <Checkbox
                              id={`reasoning-${opt.value}`}
                              checked={isChecked}
                              onCheckedChange={() => handleToggleLevel(opt.value)}
                            />
                            <FieldLabel htmlFor={`reasoning-${opt.value}`} className="text-[11px] font-normal text-foreground select-none">
                              {opt.label}
                            </FieldLabel>
                          </Field>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </FieldGroup>

        <DialogFooter className="flex-row justify-end gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={() => onOpenChange(false)}
            className="h-7 text-xs"
          >
            {i18n.t('modelConfig.cancel')}
          </Button>
          <Button
            type="button"
            size="sm"
            disabled={!id.trim()}
            onClick={handleSave}
            className="h-7 text-xs"
          >
            {i18n.t('modelConfig.confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
