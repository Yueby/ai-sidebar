import { useEffect, useEffectEvent, useRef } from 'react';
import {
  SELECTION_ACTION_MESSAGE,
  SELECTION_ACTION_STORAGE_KEY,
  buildSelectionPrompt,
  sanitizeSelectionAction,
  type PendingSelectionAction,
} from '@/lib/selectionActions';

export function useSelectionAction(params: {
  enabled: boolean;
  aiLanguage?: string | null;
  onRunAction: (action: PendingSelectionAction, built: { prompt: string; autoSend: boolean }) => boolean | void;
}) {
  const handledIdsRef = useRef<Set<string>>(new Set());
  const bufferedRef = useRef(new Map<string, unknown>());
  const windowIdRef = useRef<Promise<number | undefined> | undefined>(undefined);
  const isEnabled = useEffectEvent(() => params.enabled);
  const runAction = useEffectEvent((action: PendingSelectionAction) => {
    return params.onRunAction(action, buildSelectionPrompt(action, navigator.language, params.aiLanguage));
  });

  useEffect(() => {
    const storage = browser.storage.session ?? browser.storage.local;
    let disposed = false;
    let loading = params.enabled;

    windowIdRef.current ??= Promise.resolve()
      .then(() => browser.windows?.getCurrent?.())
      .then((window) => window?.id)
      .catch(() => undefined);
    const windowId = windowIdRef.current;

    function handle(raw: unknown, currentWindowId: number | undefined) {
      const action = sanitizeSelectionAction(raw);
      if (!action || handledIdsRef.current.has(action.id)) return;
      if (action.windowId !== undefined && currentWindowId !== undefined && action.windowId !== currentWindowId) return;
      if (runAction(action) === false) {
        bufferedRef.current.set(action.id, raw);
        return;
      }
      handledIdsRef.current.add(action.id);
      void clearPending(raw).catch(console.error);
    }

    async function clearPending(expected: unknown) {
      if (disposed || !isEnabled()) return;
      const current = (await storage.get(SELECTION_ACTION_STORAGE_KEY))[SELECTION_ACTION_STORAGE_KEY];
      // Compare the stored value so an older delivery does not clear a newer pending action.
      if (!disposed && isEnabled() && JSON.stringify(current) === JSON.stringify(expected)) {
        await storage.remove(SELECTION_ACTION_STORAGE_KEY);
      }
    }

    function buffer(raw: unknown) {
      const action = sanitizeSelectionAction(raw);
      if (action) bufferedRef.current.set(action.id, raw);
    }

    async function drainBuffered() {
      const currentWindowId = await windowId;
      if (disposed || !isEnabled()) return;
      const pending = [...bufferedRef.current.values()];
      bufferedRef.current.clear();
      for (const raw of pending) handle(raw, currentWindowId);
    }

    async function loadPending() {
      try {
        if (disposed || !isEnabled()) return;
        const values = await storage.get(SELECTION_ACTION_STORAGE_KEY);
        if (!disposed && isEnabled()) buffer(values[SELECTION_ACTION_STORAGE_KEY]);
      } finally {
        loading = false;
        await drainBuffered();
      }
    }

    function onMessage(message: { type?: string; action?: unknown } | undefined) {
      if (message?.type !== SELECTION_ACTION_MESSAGE) return;
      buffer(message.action);
      if (!loading && isEnabled()) void drainBuffered().catch(console.error);
    }

    browser.runtime.onMessage.addListener(onMessage);
    if (params.enabled) void loadPending().catch(console.error);

    return () => {
      disposed = true;
      browser.runtime.onMessage.removeListener(onMessage);
    };
  }, [params.enabled]);
}
