import type { Session, SessionDraft, SessionApprovalMode } from '@/lib/types';
import { saveSession, writeSessionApprovalMode } from '@/lib/sessionStore';
import { notifySessionApprovalModeChanged } from '../gateAdapter';

/** 空草稿(每次新建对象,避免共享可变引用) */
export const cloneEmptyDraft = (): SessionDraft => ({
  input: '',
  refTabs: [],
  pickedElements: [],
});
export const EMPTY_DRAFT: SessionDraft = { input: '', refTabs: [], pickedElements: [] };

/** 草稿持久化防抖窗口(ms):逐键输入只进内存,合并写 IndexedDB */
const DRAFT_SAVE_DEBOUNCE_MS = 400;

// ── 草稿防抖队列(模块级;StrictMode 双挂载幂等:drain 即清、定时器重启式覆盖)──
const pendingDraftSaves = new Map<string, Session>();
let draftSaveTimer: ReturnType<typeof setTimeout> | null = null;
let latestSessionsGetter: (() => Session[]) | null = null;

/** 注册最新会话列表获取器(createSessionSlice 启动时绑定,测试环境也可显式绑定) */
export function registerSessionGetter(getter: () => Session[]): () => void {
  latestSessionsGetter = getter;
  return () => {
    if (latestSessionsGetter === getter) latestSessionsGetter = null;
  };
}

/** 立即落盘所有待写草稿(五处边界调用:切换/新建/删除/发送/卸载) */
export async function flushDraftSaves(): Promise<void> {
  if (draftSaveTimer) {
    clearTimeout(draftSaveTimer);
    draftSaveTimer = null;
  }
  if (pendingDraftSaves.size === 0) return;
  const pending = new Map(pendingDraftSaves);
  pendingDraftSaves.clear();
  const currentSessions = latestSessionsGetter?.() ?? [];
  const saves: Promise<void>[] = [];
  for (const [id, s] of pending.entries()) {
    // R17: 必须始终以 store 中最新会话元数据（title / customTitle / messages 等）为准，
    // 绝不能用防抖入队时的旧快照覆盖重命名或 AI 命名
    const latest = currentSessions.find((x) => x.id === id);
    if (latestSessionsGetter && !latest) {
      // 若存在 getter 且最新列表中已无该会话，说明已被删除，绝不复活落盘
      continue;
    }
    const toSave: Session = latest
      ? {
          ...latest,
          draft: latest.draft ?? s.draft,
        }
      : s;
    // 失败不再静默吞掉:草稿未落盘时重开面板会丢输入,至少留下可诊断的错误日志
    saves.push(
      saveSession(toSave).catch((err) => {
        console.error('[sessionStore] pending draft save failed:', id, err);
      }),
    );
  }
  await Promise.all(saves);
}

/** 更新待落盘队列中的会话快照(重命名/AI命名等元数据更新时同步,避免旧快照覆盖) (R17) */
export function updatePendingDraftSession(session: Session): void {
  if (pendingDraftSaves.has(session.id)) {
    pendingDraftSaves.set(session.id, session);
  }
}

/** 摘除某会话的待发草稿(删除会话/发送清空草稿前,防复活) */
export function dropPendingDraftSave(id: string): void {
  pendingDraftSaves.delete(id);
}

/** 仅供测试: 获取待落盘会话数量 */
export function getPendingDraftSaveCountForTest(): number {
  return pendingDraftSaves.size;
}

/** 清空全部待落盘草稿(WebDAV 恢复前调用:防 400ms 窗口内的旧会话对象回滚已恢复数据) */
export function clearPendingDraftSaves(): void {
	pendingDraftSaves.clear();
	if (draftSaveTimer != null) {
		clearTimeout(draftSaveTimer);
		draftSaveTimer = null;
	}
}

// ── 会话模式单调票据与代际守卫(防 ABA、在途 IO 迟到复活、取消保护) ──
let globalModeTicket = 0;
let modeGeneration = 0;
const sessionTickets = new Map<string, number>();
const sessionModeDirty = new Map<string, boolean>();

/** 仅返回当前已生效模式，普通持久化 provider 绝不能返回 pending full */
export function getEffectiveSessionMode(sessionId: string): SessionApprovalMode | undefined {
  return latestSessionsGetter?.().find((s) => s.id === sessionId)?.approvalMode;
}

export function isSessionModeDirty(sessionId: string): boolean {
  return sessionModeDirty.get(sessionId) === true;
}

// dirty 标志是模块级 Map(命令代码同步读写),渲染侧经 useSyncExternalStore 订阅:
// 直接在 render 里读 Map 不是响应式的,"重试"提示会滞后/残留。
const modeDirtyListeners = new Set<() => void>();

export function subscribeSessionModeDirty(listener: () => void): () => void {
  modeDirtyListeners.add(listener);
  return () => {
    modeDirtyListeners.delete(listener);
  };
}

function setModeDirty(sessionId: string, dirty: boolean): void {
  if ((sessionModeDirty.get(sessionId) === true) === dirty) return;
  if (dirty) sessionModeDirty.set(sessionId, true);
  else sessionModeDirty.delete(sessionId);
  for (const listener of [...modeDirtyListeners]) listener();
}

export function clearSessionModeState(sessionId?: string): void {
  if (sessionId === undefined) {
    modeGeneration++;
    sessionTickets.clear();
    const hadDirty = sessionModeDirty.size > 0;
    sessionModeDirty.clear();
    if (hadDirty) for (const listener of [...modeDirtyListeners]) listener();
  } else {
    // 设为墓碑标记 -1，确保无论在途写何时结束都绝不匹配
    sessionTickets.set(sessionId, -1);
    setModeDirty(sessionId, false);
  }
}

export interface SessionSlice {
  sessions: Session[];
  activeSessionId: string | null;
  loaded: boolean;
  setSessions: (sessions: Session[]) => void;
  setActiveSessionId: (id: string | null) => void;
  setLoaded: (loaded: boolean) => void;
  /** 提交会话数组变更并把涉及会话的最新对象放入防抖写盘队列(风险①:set 先于入队,顺序不可换) */
  commitSessions: (next: Session[], changedIds: string[]) => void;
  patchDraftOf: (sessionId: string, mutator: (d: SessionDraft) => SessionDraft) => void;
  patchActiveDraft: (mutator: (d: SessionDraft) => SessionDraft) => void;
  /** 会话权限模式切换(带串行持久化与序号守卫) */
  setSessionApprovalMode: (sessionId: string, mode: SessionApprovalMode) => Promise<boolean>;
}

type SliceSet = (
  partial: Partial<SessionSlice> | ((state: SessionSlice) => Partial<SessionSlice>),
) => void;
type SliceGet = () => SessionSlice & { dismissConfirmGates?: (sessionId: string) => void };

/** 当前活动会话(渲染 selector 与命令代码 getState() 共用) */
export function selectCurrentSession(state: {
  sessions: Session[];
  activeSessionId: string | null;
}): Session | null {
  return state.sessions.find((s) => s.id === state.activeSessionId) ?? state.sessions[0] ?? null;
}

export function createSessionSlice(set: SliceSet, get: SliceGet): SessionSlice {
  latestSessionsGetter = () => get().sessions;

  return {
    sessions: [],
    activeSessionId: null,
    loaded: false,

    setSessions: (sessions) => set({ sessions }),
    setActiveSessionId: (activeSessionId) => set({ activeSessionId }),
    setLoaded: (loaded) => set({ loaded }),

    commitSessions: (next, changedIds) => {
      // 风险①:先 set 后入队(渲染一致性依赖同步可见)
      set({ sessions: next });
      for (const id of changedIds) {
        const s = next.find((x) => x.id === id);
        if (s) pendingDraftSaves.set(id, s);
      }
      if (draftSaveTimer) clearTimeout(draftSaveTimer);
      draftSaveTimer = setTimeout(flushDraftSaves, DRAFT_SAVE_DEBOUNCE_MS);
    },

    patchDraftOf: (sessionId, mutator) => {
      const prev = get().sessions;
      const idx = prev.findIndex((s) => s.id === sessionId);
      if (idx < 0) return;
      const session = prev[idx]!;
      const nextDraft = mutator(session.draft ?? cloneEmptyDraft());
      if (nextDraft === session.draft) return; // 无变化:不渲染不落盘
      const next = [...prev];
      next[idx] = { ...session, draft: nextDraft };
      get().commitSessions(next, [sessionId]);
    },

    patchActiveDraft: (mutator) => {
      const id = get().activeSessionId;
      if (id) get().patchDraftOf(id, mutator);
    },

    setSessionApprovalMode: async (sessionId, mode) => {
      const currentSessions = get().sessions;
      const target = currentSessions.find((s) => s.id === sessionId);
      if (!target) return false;

      const effectiveMode = target.approvalMode === 'full' ? 'full' : 'ask';
      const isDirty = sessionModeDirty.get(sessionId) === true;
      const currentTicket = sessionTickets.get(sessionId);
      const hasActiveInFlight = currentTicket !== undefined && currentTicket !== -1;

      // 只有在已生效模式与目标一致、非 dirty 失败重试、且无在途操作时，才幂等早返回
      if (
        effectiveMode === mode &&
        !isDirty &&
        !hasActiveInFlight &&
        target.approvalMode !== undefined
      ) {
        return true;
      }

      const myGen = modeGeneration;
      const myTicket = ++globalModeTicket;
      sessionTickets.set(sessionId, myTicket);
      const isCurrent = () =>
        modeGeneration === myGen &&
        sessionTickets.get(sessionId) === myTicket &&
        Boolean(get().sessions.some((s) => s.id === sessionId));

      if (mode === 'ask') {
        // 1. Ask 立即生效: 同步更新 store 并通知 gate 撤销 confirm 与 grants
        set({
          sessions: get().sessions.map((item) =>
            item.id === sessionId ? { ...item, approvalMode: 'ask' } : item,
          ),
        });
        const updated = get().sessions.find((s) => s.id === sessionId);
        if (updated) updatePendingDraftSession(updated);
        get().dismissConfirmGates?.(sessionId);
      }

      try {
        const saved = await writeSessionApprovalMode(sessionId, mode, {
          isCurrent,
          getLatest: () => get().sessions.find((s) => s.id === sessionId),
          publish: (savedMode) => {
            // 在同一 FIFO slot 事务提交后同步调用 (不可 await)
            // 必须 merge 最新 store state (保留 IO 期间新 title / draft / messages)
            const previousMode = get().sessions.find((item) => item.id === sessionId)?.approvalMode === 'full' ? 'full' : 'ask';
            set({
              sessions: get().sessions.map((item) =>
                item.id === sessionId ? { ...item, approvalMode: savedMode } : item,
              ),
            });
            const published = get().sessions.find((s) => s.id === sessionId);
            if (published) updatePendingDraftSession(published);
            if (previousMode !== savedMode) get().dismissConfirmGates?.(sessionId);
          },
        });

        if (isCurrent()) {
          if (saved) {
            setModeDirty(sessionId, false);
          } else {
            // 意图被撤销或失效，若当前仍应为 ask 则标记 dirty
            if (mode === 'ask') {
              setModeDirty(sessionId, true);
            }
          }
        }
        return saved;
      } catch (err) {
        console.error('[sessionStore] failed to save session approvalMode:', sessionId, mode, err);
        if (isCurrent()) {
          setModeDirty(sessionId, true);
        }
        return false;
      } finally {
        if (sessionTickets.get(sessionId) === myTicket) sessionTickets.delete(sessionId);
      }
    },
  };
}
