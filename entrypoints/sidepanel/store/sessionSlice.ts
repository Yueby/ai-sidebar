import type { Session, SessionDraft } from '@/lib/types';
import { saveSession } from '@/lib/sessionStore';

/** 空草稿(每次新建对象,避免共享可变引用) */
const cloneEmptyDraft = (): SessionDraft => ({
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

/** 清空全部待落盘草稿(WebDAV 恢复前调用:防 400ms 窗口内的旧会话对象回滚已恢复数据) */
export function clearPendingDraftSaves(): void {
	pendingDraftSaves.clear();
	if (draftSaveTimer != null) {
		clearTimeout(draftSaveTimer);
		draftSaveTimer = null;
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
  };
}
