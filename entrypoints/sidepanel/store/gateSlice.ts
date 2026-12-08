import {
  flushPendingGates,
  clearSessionGateState,
  notifySessionApprovalModeChanged,
  respondToGate,
  type GateRequest,
  type GateResponse,
} from '../gateAdapter';

/** 挂起中的门控请求(按会话隔离:并发 run 各自持有自己的门控) */
export interface ActiveGate {
  request: GateRequest & { requestId: string };
  resolve: (res: GateResponse) => void;
  /** 归属会话(工具层透传,run 上下文内产生) */
  sessionId: string;
}

export interface GateSlice {
  /** 挂起门控按会话(gates[sessionId];多会话并发时各自独立,互不覆盖) */
  gates: Record<string, ActiveGate>;
  /** 每会话已应答门控数(分页 1/N 用;冲销路径不计数) */
  resolvedGateCounts: Record<string, number>;
  /** lib/gate handler 入口(模块级注册一次) */
  pushGate: (
    request: GateRequest & { requestId: string },
    resolve: (res: GateResponse) => void,
    sessionId: string,
  ) => void;
  /** 四类应答:计数 +1、resolve、收卡;confirm 可携带会话级 grant;精确核验 requestId */
  approveGate: (sessionId: string, requestId: string, grant?: boolean) => void;
  denyGate: (sessionId: string, requestId: string) => void;
  answerGate: (sessionId: string, requestId: string, answer?: string) => void;
  cancelGate: (sessionId: string, requestId: string) => void;
  /** 模式变更冲销:无参 = 全局撤销所有会话 confirm 门控;传会话 = 仅该会话;ask_user 提问均保留 */
  dismissConfirmGates: (sessionId?: string) => void;
  /** 冲销挂起门控(安全拒绝):无参 = 全部;传会话 = 仅该会话 */
  dismissPendingGates: (sessionId?: string) => void;
  /** 冲销 + 重置计数:无参 = 全部;传会话 = 仅该会话(会话切换/删除用) */
  resetGates: (sessionId?: string) => void;
  resetResolvedGateCount: (sessionId: string) => void;
}

type SliceSet = (
  partial: Partial<GateSlice> | ((state: GateSlice) => Partial<GateSlice>),
) => void;
type SliceGet = () => GateSlice;

/** 应答公共体:无挂起门控则忽略;requestId 必须为非空 string 且严格匹配，缺/空/错直接 no-op;否则计数 +1、精确响应、收卡 */
function respond(
  get: SliceGet,
  set: SliceSet,
  sessionId: string,
  requestId: string,
  resp: GateResponse,
): void {
  if (typeof requestId !== 'string' || !requestId.trim()) return;
  const gate = get().gates[sessionId];
  if (!gate) return;
  if (!gate.request.requestId || gate.request.requestId !== requestId) {
    return;
  }
  set((s) => {
    const gates = { ...s.gates };
    delete gates[sessionId];
    return {
      gates,
      resolvedGateCounts: {
        ...s.resolvedGateCounts,
        [sessionId]: (s.resolvedGateCounts[sessionId] ?? 0) + 1,
      },
    };
  });
  respondToGate(gate.request.requestId, resp);
  gate.resolve(resp);
}

export function createGateSlice(set: SliceSet, get: SliceGet): GateSlice {
  return {
    gates: {},
    resolvedGateCounts: {},

    pushGate: (request, resolve, sessionId) => {
      // 同会话重复门控(异常:旧 run 未收尾):先安全拒绝旧请求,绝不覆盖悬挂 Promise
      const existing = get().gates[sessionId];
      if (existing) {
        existing.resolve(
          existing.request.kind === 'confirm'
            ? { kind: 'confirm', approved: false }
            : { kind: 'ask', answer: '', cancelled: true },
        );
      }
      set((s) => ({ gates: { ...s.gates, [sessionId]: { request, resolve, sessionId } } }));
    },

    approveGate: (sessionId, requestId, grant?: boolean) =>
      respond(
        get,
        set,
        sessionId,
        requestId,
        grant ? { kind: 'confirm', approved: true, grant } : { kind: 'confirm', approved: true },
      ),
    denyGate: (sessionId, requestId) => respond(get, set, sessionId, requestId, { kind: 'confirm', approved: false }),
    answerGate: (sessionId, requestId, answer = '') =>
      respond(get, set, sessionId, requestId, { kind: 'ask', answer }),
    cancelGate: (sessionId, requestId) =>
      respond(get, set, sessionId, requestId, { kind: 'ask', answer: '', cancelled: true }),

    dismissConfirmGates: (sessionId) => {
      notifySessionApprovalModeChanged(sessionId);
      if (sessionId === undefined) {
        const allGates = get().gates;
        const removed: ActiveGate[] = [];
        const remaining: Record<string, ActiveGate> = {};
        for (const [sid, gate] of Object.entries(allGates)) {
          if (gate.request.kind === 'confirm') removed.push(gate);
          else remaining[sid] = gate;
        }
        if (removed.length > 0) {
          set({ gates: remaining });
          for (const gate of removed) gate.resolve({ kind: 'confirm', approved: false });
        }
        return;
      }
      const gate = get().gates[sessionId];
      if (gate && gate.request.kind === 'confirm') {
        set((s) => {
          const gates = { ...s.gates };
          delete gates[sessionId];
          return { gates };
        });
        gate.resolve({ kind: 'confirm', approved: false });
      }
    },

    dismissPendingGates: (sessionId) => {
      flushPendingGates(sessionId);
      if (sessionId === undefined) {
        const allGates = get().gates;
        set({ gates: {} });
        for (const g of Object.values(allGates)) {
          g.resolve(
            g.request.kind === 'confirm'
              ? { kind: 'confirm', approved: false }
              : { kind: 'ask', answer: '', cancelled: true },
          );
        }
        return;
      }
      const gate = get().gates[sessionId];
      if (!gate) return;
      set((s) => {
        const gates = { ...s.gates };
        delete gates[sessionId];
        return { gates };
      });
      gate.resolve(
        gate.request.kind === 'confirm'
          ? { kind: 'confirm', approved: false }
          : { kind: 'ask', answer: '', cancelled: true },
      );
    },

    resetGates: (sessionId) => {
      clearSessionGateState(sessionId);
      if (sessionId === undefined) {
        const allGates = get().gates;
        set({ gates: {}, resolvedGateCounts: {} });
        for (const g of Object.values(allGates)) {
          g.resolve(
            g.request.kind === 'confirm'
              ? { kind: 'confirm', approved: false }
              : { kind: 'ask', answer: '', cancelled: true },
          );
        }
        return;
      }
      const gate = get().gates[sessionId];
      if (gate) {
        gate.resolve(
          gate.request.kind === 'confirm'
            ? { kind: 'confirm', approved: false }
            : { kind: 'ask', answer: '', cancelled: true },
        );
      }
      set((s) => {
        const gates = { ...s.gates };
        delete gates[sessionId];
        const counts = { ...s.resolvedGateCounts };
        delete counts[sessionId];
        return { gates, resolvedGateCounts: counts };
      });
    },

    resetResolvedGateCount: (sessionId) =>
      set((s) => {
        if (!(sessionId in s.resolvedGateCounts)) return s;
        const counts = { ...s.resolvedGateCounts };
        delete counts[sessionId];
        return { resolvedGateCounts: counts };
      }),
  };
}
