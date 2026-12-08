import type { AgentTool, AgentToolUpdateCallback } from '@earendil-works/pi-agent-core';
import { toolLabel } from './toolLabels';
import { type ToolRisk, type SessionApprovalMode } from './types';

/** UI request identity is assigned by the gate, never by tool arguments. */
export type GateRequest = (
  | {
      kind: 'confirm';
      toolName: string;
      label: string;
      summary: string;
      detail?: string;
      toolCallId?: string;
      grantable?: boolean;
      grantScope?: string;
    }
  | { kind: 'ask'; question: string; options?: string[]; toolCallId?: string }
) & { requestId?: string };

export interface GateApprovalTicket {
  readonly signal: AbortSignal;
  /** Re-read policy as well as the runtime revision at the actual execution boundary. */
  isValid(): boolean;
}

export type GateResponse =
  | { kind: 'confirm'; approved: boolean; grant?: boolean; ticket?: GateApprovalTicket; revoked?: boolean }
  | { kind: 'ask'; answer: string; cancelled?: boolean };

const DENIED_TEXT = 'User denied permission to run this tool.';
const REVOKED_TEXT =
  "The approval request was cancelled because this chat's approval mode changed; the user did NOT refuse. " +
  'Call the tool again if the action is still needed.';

/** Tool result for a non-approved confirm gate. A mode-change revocation must not read as a user refusal. */
export function gateDeniedResult<D extends Record<string, unknown> = Record<never, never>>(
  res: GateResponse, details?: D,
): { content: { type: 'text'; text: string }[]; details: { denied: true; revoked?: true } & D } {
  const revoked = res.kind === 'confirm' && res.revoked === true;
  return {
    content: [{ type: 'text', text: revoked ? REVOKED_TEXT : DENIED_TEXT }],
    details: { denied: true, ...(revoked ? { revoked: true as const } : {}), ...details } as { denied: true; revoked?: true } & D,
  };
}

export type GateHandler = (req: GateRequest & { requestId: string }, sessionId: string) => Promise<GateResponse>;
export type GatePolicyReader = (sessionId: string) => { mode: SessionApprovalMode; revision?: number } | undefined;
let activeHandler: GateHandler | null = null;
let policyReader: GatePolicyReader | null = null;
let nextRequestId = 0;
const grantedScopes = new Map<string, Set<string>>();
const revisions = new Map<string, AbortController>();

interface PendingGate {
  req: GateRequest & { requestId: string };
  sessionId: string;
  settle(res: GateResponse): boolean;
}
const pending = new Map<string, PendingGate>();

function denyResponse(req: GateRequest): GateResponse {
  return req.kind === 'confirm' ? { kind: 'confirm', approved: false } : { kind: 'ask', answer: '', cancelled: true };
}

function readPolicy(sessionId: string): ReturnType<GatePolicyReader> {
  if (!policyReader) return { mode: 'ask' }; // standalone tests / before production wiring
  try {
    const policy = policyReader(sessionId);
    return policy ? { ...policy, mode: policy.mode === 'full' ? 'full' : 'ask' } : undefined;
  } catch {
    return undefined;
  }
}

function revisionFor(sessionId: string): AbortController {
  let revision = revisions.get(sessionId);
  if (!revision) { revision = new AbortController(); revisions.set(sessionId, revision); }
  return revision;
}

function invalidate(sessionId: string): void {
  revisions.get(sessionId)?.abort();
  revisions.delete(sessionId);
}

/** Inject a live store reader; an unknown session after registration is always denied. */
export function setGatePolicyReader(reader: GatePolicyReader | null): void {
  clearSessionGateState();
  policyReader = reader;
}

/**
 * Replace/unregister UI handler. Old cards are denied before the replacement can answer, but already-approved
 * execution tickets (any session) stay valid: re-registering a handler says nothing about running actions.
 */
export function setGateHandler(handler: GateHandler | null): void {
  if (activeHandler !== handler) settlePendingGates();
  activeHandler = handler;
}

function settlePendingGates(sessionId?: string): void {
  for (const entry of pending.values()) {
    if (sessionId === undefined || entry.sessionId === sessionId) entry.settle(denyResponse(entry.req));
  }
}

/** Call synchronously on either mode change. Undefined sessionId applies globally; ask_user requests are untouched. */
export function notifySessionApprovalModeChanged(sessionId?: string): void {
  // Settle cards first (flagged as revoked): invalidate() aborts the signal, whose listener would settle them as plain denials.
  for (const entry of pending.values()) {
    if ((sessionId === undefined || entry.sessionId === sessionId) && entry.req.kind === 'confirm') {
      entry.settle({ kind: 'confirm', approved: false, revoked: true });
    }
  }
  if (sessionId === undefined) {
    for (const id of [...revisions.keys()]) invalidate(id);
    grantedScopes.clear();
  } else {
    invalidate(sessionId);
    grantedScopes.delete(sessionId);
  }
}

/** Delete/restore/unmount: runtime grants and tickets are never persisted or inherited by a restored ID. */
export function clearSessionGateState(sessionId?: string): void {
  flushPendingGates(sessionId);
  if (sessionId === undefined) grantedScopes.clear();
  else grantedScopes.delete(sessionId);
}

/** Cancel pending gates and approved execution tickets; retain temporary grants unless explicitly cleared. */
export function flushPendingGates(sessionId?: string): void {
  if (sessionId === undefined) for (const id of revisions.keys()) invalidate(id);
  else invalidate(sessionId);
  settlePendingGates(sessionId);
}

/** Identity-aware UI settlement: an old card cannot answer its successor. */
export function respondToGate(requestId: string, response: GateResponse): boolean {
  return pending.get(requestId)?.settle(response) ?? false;
}

export function isGateApproved(response: GateResponse): boolean {
  return response.kind === 'confirm' && response.approved && response.ticket?.isValid() === true;
}

/** Propagate this signal through all asynchronous preparation to the last side-effect boundary. */
export function gateExecutionSignal(response: GateResponse): AbortSignal | undefined {
  return response.kind === 'confirm' ? response.ticket?.signal : undefined;
}

export function requestGate(req: GateRequest, sessionId: string, signal?: AbortSignal): Promise<GateResponse> {
  const policy = readPolicy(sessionId);
  if (!sessionId || !policy || signal?.aborted) return Promise.resolve(denyResponse(req));
  const request = { ...req, requestId: `gate-${++nextRequestId}` };
  // Ask-user must survive mode changes; only confirm tickets depend on a policy revision.
  const revision = req.kind === 'confirm' ? revisionFor(sessionId) : undefined;
  const executionSignal = revision
    ? (signal ? AbortSignal.any([signal, revision.signal]) : revision.signal)
    : signal;
  const ticket: GateApprovalTicket = {
    signal: executionSignal ?? new AbortController().signal,
    isValid: () => {
      const current = readPolicy(sessionId);
      return !executionSignal?.aborted && revisions.get(sessionId) === revision &&
        !!current && current.mode === policy.mode && current.revision === policy.revision;
    },
  };
  const approved = (): GateResponse => ({ kind: 'confirm', approved: true, ticket });
  if (req.kind === 'confirm' && (policy.mode === 'full' ||
    (req.grantable && req.grantScope && grantedScopes.get(sessionId)?.has(req.grantScope)))) {
    return Promise.resolve(approved());
  }
  const handler = activeHandler;
  if (!handler) return Promise.resolve(denyResponse(req));
  return new Promise<GateResponse>((resolve) => {
    const onAbort = () => entry.settle(denyResponse(req));
    const entry: PendingGate = {
      req: request, sessionId,
      settle(res) {
        if (pending.get(request.requestId) !== entry) return false;
        pending.delete(request.requestId);
        executionSignal?.removeEventListener('abort', onAbort);
        if (res.kind !== req.kind || executionSignal?.aborted ||
          (req.kind === 'confirm' && !ticket.isValid())) {
          resolve(res.kind === 'confirm' && !res.approved && res.revoked ? { kind: 'confirm', approved: false, revoked: true } : denyResponse(req));
          return true;
        }
        if (req.kind === 'confirm' && res.kind === 'confirm') {
          if (res.approved && res.grant && req.grantable && req.grantScope) {
            let scopes = grantedScopes.get(sessionId);
            if (!scopes) { scopes = new Set(); grantedScopes.set(sessionId, scopes); }
            scopes.add(req.grantScope);
          }
          resolve(res.approved ? { ...res, ticket } : { kind: 'confirm', approved: false, ...(res.revoked ? { revoked: true } : {}) });
        } else resolve(res);
        return true;
      },
    };
    pending.set(request.requestId, entry);
    executionSignal?.addEventListener('abort', onAbort, { once: true });
    // Handle synchronous handler throws too; late promises can never settle another request.
    Promise.resolve().then(() => pending.has(request.requestId) ? handler(request, sessionId) : denyResponse(req))
      .then((res) => entry.settle(res), () => entry.settle(denyResponse(req)));
  });
}

/** Confirm wrapper. Inner tools must carry the ticket signal through their own async preparation. */
export function createGatedTool<T extends { name: string }>(
  tool: T, summary: string, detail?: string, detailFromArgs?: (args: unknown) => string, sessionId?: string,
): T & { risk: ToolRisk } {
  const base = tool as unknown as AgentTool;
  return {
    ...tool,
    risk: 'confirm',
    execute: async (toolCallId: string, params: unknown, signal?: AbortSignal, onUpdate?: AgentToolUpdateCallback) => {
      const res = await requestGate({
        kind: 'confirm', toolName: base.name, label: toolLabel(base.name), summary,
        detail: (detailFromArgs?.(params) ?? detail) || undefined, toolCallId,
      }, sessionId ?? '', signal);
      if (!isGateApproved(res)) return gateDeniedResult(res);
      return base.execute(toolCallId, params, gateExecutionSignal(res), onUpdate);
    },
  } as T & { risk: ToolRisk };
}
