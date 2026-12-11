import type { SessionApprovalMode, Settings } from '@/lib/types';
import { settingsItem } from '@/lib/storage';
import { DEFAULT_SETTINGS } from '@/lib/providers';
import { setAppearance } from '../theme';

// ── 全局审批模式单调票据、代际守卫与串行写入队列 ──
let settingsWriteTail: Promise<void> = Promise.resolve();
let globalApprovalTicket = 0;
let approvalModeGeneration = 0;
let activeApprovalTicket: number | null = null;
let approvalModeDirty = false;
const approvalModeDirtyListeners = new Set<() => void>();

function enqueueSettingsWrite<T>(write: () => Promise<T>): Promise<T> {
  const op = settingsWriteTail.then(write);
  settingsWriteTail = op.then(() => {}, () => {});
  return op;
}

function setApprovalModeDirty(dirty: boolean): void {
  if (approvalModeDirty === dirty) return;
  approvalModeDirty = dirty;
  for (const listener of [...approvalModeDirtyListeners]) listener();
}

export function isApprovalModeDirty(): boolean {
  return approvalModeDirty;
}

export function subscribeApprovalModeDirty(listener: () => void): () => void {
  approvalModeDirtyListeners.add(listener);
  return () => {
    approvalModeDirtyListeners.delete(listener);
  };
}

export function clearApprovalModeState(): void {
  approvalModeGeneration++;
  activeApprovalTicket = null;
  setApprovalModeDirty(false);
}

export interface SettingsSlice {
  settings: Settings;
  setSettings: (settings: Settings) => void;
  /** 更新并持久化(init watch 与 UI 处理器共用) */
  updateSettings: (settings: Settings) => Promise<void>;
  /** 全局权限审批模式切换(串行持久化 + 单调票据守卫;ask 立即生效,full 落盘后生效) */
  setApprovalMode: (mode: SessionApprovalMode) => Promise<boolean>;
}

type SliceSet = (
  partial: Partial<SettingsSlice> | ((state: SettingsSlice) => Partial<SettingsSlice>),
) => void;
type SliceGet = () => SettingsSlice & { dismissConfirmGates?: (sessionId?: string) => void };

export function createSettingsSlice(set: SliceSet, get: SliceGet): SettingsSlice {
  return {
    settings: DEFAULT_SETTINGS,

    setSettings: (incoming) => {
      const prevMode = get().settings.approvalMode === 'full' ? 'full' : 'ask';
      // 审批模式写入在途时,watch 回显的是排队中的旧写入结果(如已被用户撤回的 full),
      // 不得覆盖 store 里用户的最新选择;模式以 setApprovalMode 的票据流程为准。
      const settings: Settings =
        activeApprovalTicket !== null ? { ...incoming, approvalMode: prevMode } : incoming;
      const nextMode = settings.approvalMode === 'full' ? 'full' : 'ask';
      setAppearance(settings.appearance);
      set({ settings });
      if (prevMode !== nextMode) {
        get().dismissConfirmGates?.();
      }
    },

    updateSettings: async (settings) => {
      const prevMode = get().settings.approvalMode === 'full' ? 'full' : 'ask';
      const nextMode = settings.approvalMode === 'full' ? 'full' : 'ask';
      const explicitModeChange = prevMode !== nextMode;
      if (explicitModeChange) {
        clearApprovalModeState();
      }
      setAppearance(settings.appearance);
      set((s) => ({
        settings: explicitModeChange
          ? { ...settings, approvalMode: nextMode }
          : { ...settings, approvalMode: s.settings.approvalMode === 'full' ? 'full' : 'ask' },
      }));
      if (explicitModeChange) {
        get().dismissConfirmGates?.();
      }
      await enqueueSettingsWrite(async () => {
        const effectiveMode = explicitModeChange
          ? nextMode
          : (get().settings.approvalMode === 'full' ? 'full' : 'ask');
        await settingsItem.setValue({ ...settings, approvalMode: effectiveMode });
      });
    },

    setApprovalMode: async (mode) => {
      const effectiveMode = get().settings.approvalMode === 'full' ? 'full' : 'ask';
      const hasActiveInFlight = activeApprovalTicket !== null;

      if (effectiveMode === mode && !approvalModeDirty && !hasActiveInFlight) {
        return true;
      }

      const myGen = approvalModeGeneration;
      const myTicket = ++globalApprovalTicket;
      activeApprovalTicket = myTicket;
      const isCurrent = () =>
        approvalModeGeneration === myGen && activeApprovalTicket === myTicket;

      if (mode === 'ask') {
        // Ask 立即生效: 同步更新 store 并全局冲销所有会话的 confirm 门控与 grants
        set((s) => ({
          settings: { ...s.settings, approvalMode: 'ask' },
        }));
        get().dismissConfirmGates?.();
      }

      try {
        const saved = await enqueueSettingsWrite(async () => {
          if (!isCurrent()) return false;
          const latest = get().settings;
          await settingsItem.setValue({ ...latest, approvalMode: mode });
          if (isCurrent()) {
            if (mode === 'full') {
              const previousMode = get().settings.approvalMode === 'full' ? 'full' : 'ask';
              set((s) => ({
                settings: { ...s.settings, approvalMode: 'full' },
              }));
              if (previousMode !== 'full') get().dismissConfirmGates?.();
            }
            return true;
          }
          // full 写入在途期间发生降档为 ask:同 FIFO slot 回写 ask,防盘面残留 full
          if (mode === 'full') {
            const current = get().settings;
            if (current.approvalMode !== 'full') {
              await settingsItem.setValue({ ...current, approvalMode: 'ask' });
            }
          }
          return false;
        });

        if (isCurrent()) {
          if (saved) {
            setApprovalModeDirty(false);
          } else if (mode === 'ask') {
            setApprovalModeDirty(true);
          }
        }
        return saved;
      } catch (err) {
        console.error('[settingsStore] failed to save approvalMode:', mode, err);
        if (isCurrent()) {
          setApprovalModeDirty(true);
        }
        return false;
      } finally {
        if (activeApprovalTicket === myTicket) activeApprovalTicket = null;
      }
    },
  };
}
