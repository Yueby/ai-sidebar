import { useRef, useState } from 'react';
import { toast } from '@/components/ui/toast';
import { Download, Upload, TriangleAlert, CloudUpload, CloudDownload, Eye, EyeOff, FileJson, CloudCog } from 'lucide-react';
import type { Settings, Session } from '@/lib/types';
import { Button, buttonVariants } from '@/components/ui/button';
import { Spinner } from '@/components/ui/spinner';
import { Card } from '@/components/ui/card';
import { InputGroup, InputGroupInput, InputGroupAddon } from '@/components/ui/input-group';
import { cn } from '@/lib/utils';
import { sanitizeSettings } from '@/lib/storage';
import { i18n } from '#i18n';
import { buildSyncBundle, serializeSyncBundle, parseSyncBlob, decryptSyncBlob, formatBytes, type SyncBundle } from '@/lib/syncPayload';
import { webdavProbe, webdavPut, webdavGet, validateConfig, joinDavUrl, type WebdavConfig } from '@/lib/webdav';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Switch } from '@/components/ui/switch';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from '@/components/ui/tooltip';
import { InfoTip } from './InfoTip';

interface SettingsBackupViewProps {
  settings: Settings;
  onUpdateSettings: (settings: Settings) => void;
  /** WebDAV 恢复的全量落盘与 store 刷新由 App 完成(会话/激活项/设置一体替换) */
  onRestoreAll: (bundle: SyncBundle) => void;
  /** 本地最新会话时间(冲突对比展示用) */
  latestLocalSessionAt: number | null;
  /** 当前激活会话(上传快照元数据) */
  activeSessionId: string | null;
}

type DavConfig = Settings['webdav'];

/**
 * 备份视图: 本地导出/导入 + WebDAV 同步(全量快照,手动推拉,冲突手动选边)。
 * 加密开关开 = 密码派生 AES-GCM 加密整个备份;关 = 明文上传(含 API Key,红字警示)。
 */
export function SettingsBackupView({ settings, onUpdateSettings, onRestoreAll, latestLocalSessionAt, activeSessionId }: SettingsBackupViewProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState<'export' | 'import' | null>(null);
  const [davBusy, setDavBusy] = useState<'test' | 'upload' | 'restore' | null>(null);
  const [remoteBundle, setRemoteBundle] = useState<SyncBundle | null>(null);
  const [remoteSize, setRemoteSize] = useState<number | null>(null);
  const [needPassword, setNeedPassword] = useState(false);
  const [visiblePassword, setVisiblePassword] = useState<'webdav' | 'encrypt' | null>(null);
  // 远端备份是加密的而本地开关为关时,临时显示密码输入(恢复需要)
  const dav = settings.webdav;

  const updateDav = (patch: Partial<DavConfig>) => {
    onUpdateSettings({ ...settings, webdav: { ...dav, ...patch } });
  };

  const davConfig: WebdavConfig = {
    url: dav.url,
    username: dav.username,
    password: dav.password,
  };

  const handleExport = () => {
    setBusy('export');
    try {
      const payload = {
        app: 'ai-sidebar',
        version: 1,
        exportedAt: new Date().toISOString(),
        settings,
      };
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      const stamp = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');
      a.href = url;
      a.download = `ai-sidebar-backup-${stamp}.json`;
      a.click();
      URL.revokeObjectURL(url);
      toast.success(i18n.t('backup.toast.exportSuccess'));
    } catch {
      toast.error(i18n.t('backup.toast.exportFailed'));
    } finally {
      setBusy(null);
    }
  };

  const handleImportFile = async (file: File) => {
    setBusy('import');
    try {
      const text = await file.text();
      const parsed: unknown = JSON.parse(text);
      const raw =
        parsed && typeof parsed === 'object' && 'settings' in parsed
          ? (parsed as { settings: unknown }).settings
          : parsed;
      const next = sanitizeSettings(raw);
      if (next.providers.length === 0) {
        toast.error(i18n.t('backup.toast.importNoValidConfig'));
        return;
      }
      onUpdateSettings(next);
      toast.success(i18n.t('backup.toast.importSuccess', { count: next.providers.length }));
    } catch {
      toast.error(i18n.t('backup.toast.importInvalidJson'));
    } finally {
      setBusy(null);
    }
  };

  const handleTest = async () => {
    setDavBusy('test');
    try {
      const res = await webdavProbe(davConfig);
      if (res.ok) toast.success(i18n.t('sync.testOk'));
      else toast.error(res.error ?? i18n.t('sync.testFailed'));
    } finally {
      setDavBusy(null);
    }
  };

  const handleUpload = async () => {
    const invalid = validateConfig(davConfig);
    if (invalid) { toast.error(invalid); return; }
    if (dav.encrypt && !dav.encryptPassword) { toast.error(i18n.t('sync.error.needEncryptPassword')); return; }
    setDavBusy('upload');
    try {
      const bundle = await buildSyncBundle(settings, activeSessionId);
      const blob = await serializeSyncBundle(bundle, dav.encrypt ? dav.encryptPassword : undefined);
      await webdavPut(davConfig, dav.remotePath, blob);
      toast.success(i18n.t('sync.uploadSuccess', { size: formatBytes(blob.length) }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : i18n.t('sync.error.network'));
    } finally {
      setDavBusy(null);
    }
  };

  const handleRestoreClick = async () => {
    const invalid = validateConfig(davConfig);
    if (invalid) { toast.error(invalid); return; }
    setDavBusy('restore');
    try {
      const blob = await webdavGet(davConfig, dav.remotePath);
      if (!blob) { toast.info(i18n.t('sync.noRemote')); return; }
      const parsed = await parseSyncBlob(blob);
      if (parsed.kind === 'invalid') { toast.error(parsed.error); return; }
      let bundle: SyncBundle;
      if (parsed.kind === 'encrypted') {
        if (!dav.encryptPassword) {
          setNeedPassword(true);
          toast.error(i18n.t('sync.error.needEncryptPassword'));
          return;
        }
        bundle = await decryptSyncBlob(parsed.blob, dav.encryptPassword);
      } else {
        bundle = parsed.bundle;
      }
      setRemoteSize(blob.length);
      setRemoteBundle(bundle);
    } catch (err) {
      toast.error(err instanceof Error ? err.message : i18n.t('sync.error.network'));
    } finally {
      setDavBusy(null);
    }
  };

  const handleRestoreConfirm = async () => {
    if (!remoteBundle) return;
    const sessions = remoteBundle.sessions;
    // 落盘唯一入口 = App 的 onRestoreAll(内含流式守卫 + IDB 原子替换),视图不直接写
    try {
      await onRestoreAll({ ...remoteBundle, sessions });
      setRemoteBundle(null);
      setNeedPassword(false);
      toast.success(i18n.t('sync.restoreSuccess', { count: sessions.length }));
    } catch (err) {
      toast.error(err instanceof Error ? err.message : i18n.t('sync.error.network'));
    }
  };

  const fmtTime = (ts: number | undefined) => (ts ? new Date(ts).toLocaleString() : '—');

  /** 密码输入(带显示/隐藏切换):visibleKey 区分多个密码框 */
  const renderPasswordInput = (
    visibleKey: 'webdav' | 'encrypt',
    value: string,
    onChange: (v: string) => void,
    placeholderClass = '',
  ) => {
    const visible = visiblePassword === visibleKey;
    return (
      <InputGroup className={cn('h-7', placeholderClass)}>
        <InputGroupInput
          type={visible ? 'text' : 'password'}
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className="text-xs"
        />
        <InputGroupAddon align="inline-end">
          <TooltipProvider delay={200}>
            <Tooltip>
              <TooltipTrigger
                render={
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-xs"
                    onClick={() => setVisiblePassword(visible ? null : visibleKey)}
                    className="text-muted-foreground hover:text-foreground"
                    aria-label={visible ? i18n.t('sync.hidePassword') : i18n.t('sync.showPassword')}
                  >
                    {visible ? <EyeOff className="size-3.5" /> : <Eye className="size-3.5" />}
                  </Button>
                }
              />
              <TooltipContent side="top">
                {visible ? i18n.t('sync.hidePassword') : i18n.t('sync.showPassword')}
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </InputGroupAddon>
      </InputGroup>
    );
  };

  return (
    <div className="space-y-4 text-left animate-in fade-in-0 duration-150 motion-reduce:animate-none">
      {/* 1. 本地备份节 */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-medium text-muted-foreground flex items-center gap-1.5">
            <FileJson className="size-3.5 text-muted-foreground" />
            <span>{i18n.t('backup.title')}</span>
            <InfoTip content={i18n.t('backup.desc')} />
          </h2>
          <span className="text-[10px] text-muted-foreground font-mono">JSON</span>
        </div>

        <Card className="gap-2.5 p-3">
          <div className="flex items-center gap-2">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy !== null}
              onClick={handleExport}
              className="gap-1.5 h-7 text-xs flex-1"
            >
              <Download className="size-3.5" />
              <span>{i18n.t('backup.exportButton')}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={busy !== null}
              onClick={() => fileInputRef.current?.click()}
              className="gap-1.5 h-7 text-xs flex-1"
            >
              <Upload className="size-3.5" />
              <span>{i18n.t('backup.importButton')}</span>
            </Button>
            <input
              ref={fileInputRef}
              type="file"
              accept=".json,application/json"
              className="hidden"
              onChange={(e) => {
                const file = e.target.files?.[0];
                e.target.value = '';
                if (file) void handleImportFile(file);
              }}
            />
          </div>

          {/* 收敛为单行紧凑警示 */}
          <div className="flex items-center gap-1.5 text-[10px] text-warning bg-warning/10 border border-warning/20 rounded-md px-2.5 py-1.5">
            <TriangleAlert className="size-3.5 shrink-0 text-warning" />
            <span className="leading-snug">
              {i18n.t('backup.warning')}
            </span>
          </div>
        </Card>
      </div>

      {/* 2. WebDAV 同步节 */}
      <div className="space-y-1.5">
        <div className="flex items-center justify-between">
          <h2 className="text-xs font-medium text-muted-foreground flex items-center gap-1.5">
            <CloudCog className="size-3.5 text-muted-foreground" />
            <span>{i18n.t('sync.title')}</span>
            <InfoTip content={i18n.t('sync.desc')} />
          </h2>
          <div className="flex items-center gap-1.5">
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={davBusy !== null}
              onClick={handleUpload}
              className="gap-1 h-7 text-xs px-2"
            >
              {davBusy === 'upload' ? <Spinner className="size-3" /> : <CloudUpload className="size-3" />}
              <span>{i18n.t('sync.upload')}</span>
            </Button>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={davBusy !== null}
              onClick={handleRestoreClick}
              className="gap-1 h-7 text-xs px-2"
            >
              {davBusy === 'restore' ? <Spinner className="size-3" /> : <CloudDownload className="size-3" />}
              <span>{i18n.t('sync.restore')}</span>
            </Button>
          </div>
        </div>

        <Card className="gap-0 py-0 divide-y divide-border/60 overflow-hidden text-xs">
          <div className="flex items-center justify-between gap-2 p-2.5">
            <Label className="text-[11px] font-medium text-foreground shrink-0">{i18n.t('sync.urlLabel')}</Label>
            <Input
              value={dav.url}
              onChange={(e) => updateDav({ url: e.target.value })}
              placeholder={i18n.t('sync.urlPlaceholder')}
              className="h-7 text-xs flex-1 max-w-[210px]"
            />
          </div>
          <div className="flex items-center justify-between gap-2 p-2.5">
            <Label className="text-[11px] font-medium text-foreground shrink-0">{i18n.t('sync.usernameLabel')}</Label>
            <Input
              value={dav.username}
              onChange={(e) => updateDav({ username: e.target.value })}
              className="h-7 text-xs flex-1 max-w-[210px]"
            />
          </div>
          <div className="flex items-center justify-between gap-2 p-2.5">
            <Label className="text-[11px] font-medium text-foreground shrink-0">{i18n.t('sync.passwordLabel')}</Label>
            <div className="flex-1 max-w-[210px]">
              {renderPasswordInput('webdav', dav.password, (v) => updateDav({ ...dav, password: v }))}
            </div>
          </div>
          <div className="flex items-center justify-between gap-2 p-2.5">
            <Label className="text-[11px] font-medium text-foreground shrink-0">{i18n.t('sync.pathLabel')}</Label>
            <div className="flex items-center gap-1.5 flex-1 max-w-[210px]">
              <Input
                value={dav.remotePath}
                onChange={(e) => updateDav({ remotePath: e.target.value })}
                className="h-7 text-xs font-mono flex-1 min-w-0"
              />
              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={davBusy !== null}
                onClick={handleTest}
                className="h-7 text-xs px-2 shrink-0"
              >
                {davBusy === 'test' && <Spinner className="size-3" />}
                <span>{i18n.t('sync.testButton')}</span>
              </Button>
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 p-2.5">
            <div className="flex items-center gap-1.5 min-w-0">
              <span className="text-[11px] font-medium text-foreground">{i18n.t('sync.encryptLabel')}</span>
              <InfoTip content={i18n.t('sync.encryptDesc')} />
            </div>
            <Switch
              checked={dav.encrypt}
              onCheckedChange={(v) => updateDav({ encrypt: v === true })}
              className="shrink-0"
            />
          </div>
          {(dav.encrypt || needPassword) && (
            <div className="flex items-center justify-between gap-2 p-2.5">
              <Label className="text-[11px] font-medium text-foreground shrink-0">{i18n.t('sync.encryptPasswordLabel')}</Label>
              <div className="flex-1 max-w-[210px]">
                {renderPasswordInput('encrypt', dav.encryptPassword, (v) => updateDav({ ...dav, encryptPassword: v }))}
              </div>
            </div>
          )}
          {!dav.encrypt && (
            <div className="p-2.5 bg-warning/5">
              <div className="flex items-center gap-1.5 text-[10px] text-warning">
                <TriangleAlert className="size-3.5 shrink-0 text-warning" />
                <span className="leading-snug">{i18n.t('sync.encryptWarning')}</span>
              </div>
            </div>
          )}
        </Card>

        <p className="text-[10px] text-muted-foreground leading-snug px-0.5">
          {i18n.t('sync.remoteHint')}
        </p>
      </div>

      {/* 恢复确认:展示远端/本地时间与会话/技能计数对比,选边由用户显式点击 */}
      <AlertDialog open={remoteBundle !== null} onOpenChange={(open) => !open && setRemoteBundle(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{i18n.t('sync.restoreConfirmTitle')}</AlertDialogTitle>
            <AlertDialogDescription>
              {i18n.t('sync.restoreConfirmDesc', { time: fmtTime(remoteBundle?.exportedAt) })}
            </AlertDialogDescription>
          </AlertDialogHeader>
          {remoteBundle && (
            <div className="rounded-lg border border-border/70 bg-muted/40 px-3 py-2 text-xs space-y-1.5">
              <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-foreground font-medium">
                <span>{i18n.t('sync.restoreConfirmSessions', { count: remoteBundle.sessions.length })}</span>
                {Array.isArray(remoteBundle.skills) && (
                  <>
                    <span className="text-border" aria-hidden="true">·</span>
                    <span>{i18n.t('sync.restoreConfirmSkills', { count: remoteBundle.skills.length })}</span>
                  </>
                )}
              </div>
              {remoteBundle.skills === undefined && (
                <p className="text-[11px] text-muted-foreground leading-snug">
                  {i18n.t('sync.restoreConfirmSkillsLegacy')}
                </p>
              )}
              <div className="border-t border-border/50 pt-1.5 space-y-0.5 text-[11px] text-muted-foreground">
                <div>{i18n.t('sync.restoreConfirmLocal', { time: fmtTime(latestLocalSessionAt ?? 0) })}</div>
                {remoteSize !== null && (
                  <div>{i18n.t('sync.restoreConfirmSize', { size: formatBytes(remoteSize) })}</div>
                )}
              </div>
            </div>
          )}
          <AlertDialogFooter className="flex-row justify-end gap-2">
            <AlertDialogCancel onClick={() => setRemoteBundle(null)}>{i18n.t('sync.cancel')}</AlertDialogCancel>
            <AlertDialogAction
              className={buttonVariants({ variant: 'destructive' })}
              onClick={handleRestoreConfirm}
            >
              {i18n.t('sync.restoreConfirm')}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
