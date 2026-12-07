import {
  SELECTION_ACTION_MESSAGE,
  SELECTION_TOOLBAR_STORAGE_KEY,
  shouldShowSelectionToolbar,
  type SelectionActionKind,
} from '@/lib/selectionActions';

const HOST_ATTRIBUTE = 'data-ai-sidebar-selection-host';
const TOOLBAR_LABELS: Record<SelectionActionKind, { en: string; zh: string }> = {
  explain: { en: 'Explain', zh: '解释' },
  translate: { en: 'Translate', zh: '翻译' },
  summarize: { en: 'Summarize', zh: '总结' },
  ask: { en: 'Ask', zh: '提问' },
};

const SVG_NS = 'http://www.w3.org/2000/svg';

const ACTION_ICONS: Record<SelectionActionKind, readonly string[]> = {
  // Lightbulb (explain)
  explain: [
    'M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5',
    'M9 18h6',
    'M10 22h4',
  ],
  // Languages (translate)
  translate: [
    'm5 8 6 6',
    'm4 14 6-6 2-3',
    'M2 5h12',
    'M7 2h1',
    'm22 22-5-10-5 10',
    'M14 18h6',
  ],
  // Text lines (summarize)
  summarize: [
    'M4 6h16',
    'M4 12h12',
    'M4 18h8',
  ],
  // Message circle (ask)
  ask: [
    'M7.9 20A9 9 0 1 0 4 16.1L2 22Z',
  ],
};

function createActionIcon(kind: SelectionActionKind): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('width', '13');
  svg.setAttribute('height', '13');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '1.9');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('icon');
  for (const d of ACTION_ICONS[kind]) {
    const path = document.createElementNS(SVG_NS, 'path');
    path.setAttribute('d', d);
    svg.append(path);
  }
  return svg;
}

const TOOLBAR_STYLES = `
  :host {
    all: initial !important;
    position: fixed !important;
    z-index: 2147483647 !important;
    left: var(--ai-sidebar-selection-x, 0px) !important;
    top: var(--ai-sidebar-selection-y, 0px) !important;
    display: block !important;
    pointer-events: auto !important;
  }
  @keyframes ai-sidebar-pop {
    from {
      opacity: 0;
      transform: translateY(3px) scale(0.96);
    }
    to {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
  }
  @keyframes ai-sidebar-pop-below {
    from {
      opacity: 0;
      transform: translateY(-3px) scale(0.96);
    }
    to {
      opacity: 1;
      transform: translateY(0) scale(1);
    }
  }
  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    width: max-content;
    max-width: calc(100vw - 12px);
    box-sizing: border-box;
    gap: 2px;
    padding: 3px;
    border: 1px solid rgba(24, 24, 27, 0.12);
    border-radius: 10px;
    background: rgba(255, 255, 255, 0.96);
    -webkit-backdrop-filter: blur(12px) saturate(140%);
    backdrop-filter: blur(12px) saturate(140%);
    color: #18181b;
    box-shadow:
      0 1px 2px rgba(0, 0, 0, 0.06),
      0 8px 24px -4px rgba(0, 0, 0, 0.14),
      0 0 0 0.5px rgba(0, 0, 0, 0.04);
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "PingFang SC", "Microsoft YaHei", sans-serif;
    font-size: 12px;
    font-weight: 500;
    line-height: 1;
    letter-spacing: -0.01em;
    -webkit-font-smoothing: antialiased;
    user-select: none;
    transform-origin: center bottom;
    animation: ai-sidebar-pop 120ms cubic-bezier(0.2, 0.8, 0.2, 1) both;
  }
  .toolbar[data-placement="below"] {
    transform-origin: center top;
    animation-name: ai-sidebar-pop-below;
  }
  .divider {
    width: 1px;
    height: 14px;
    margin: 0 2px;
    background: rgba(24, 24, 27, 0.12);
    flex-shrink: 0;
  }
  button {
    appearance: none;
    display: inline-flex;
    align-items: center;
    gap: 5px;
    height: 28px;
    border: 0;
    border-radius: 7px;
    padding: 0 9px;
    background: transparent;
    color: inherit;
    cursor: pointer;
    font: inherit;
    white-space: nowrap;
    transition: background-color 110ms ease, color 110ms ease, transform 90ms ease;
  }
  .icon {
    flex-shrink: 0;
    color: #52525b;
    transition: color 110ms ease;
  }
  button:hover,
  button:focus-visible {
    background: #f4f4f5;
    color: #09090b;
  }
  button:hover .icon,
  button:focus-visible .icon {
    color: #18181b;
  }
  button:active {
    background: #e4e4e7;
    transform: scale(0.97);
  }
  button:focus-visible {
    outline: 2px solid #71717a;
    outline-offset: -1px;
  }
  @media (prefers-color-scheme: dark) {
    .toolbar {
      border-color: rgba(250, 250, 250, 0.14);
      background: rgba(24, 24, 27, 0.94);
      color: #f4f4f5;
      box-shadow:
        0 2px 6px rgba(0, 0, 0, 0.35),
        0 12px 28px -4px rgba(0, 0, 0, 0.52),
        inset 0 0.5px 0 rgba(255, 255, 255, 0.08);
    }
    .divider {
      background: rgba(250, 250, 250, 0.12);
    }
    .icon {
      color: #a1a1aa;
    }
    button:hover,
    button:focus-visible {
      background: rgba(255, 255, 255, 0.1);
      color: #fafafa;
    }
    button:hover .icon,
    button:focus-visible .icon {
      color: #fafafa;
    }
    button:active {
      background: rgba(255, 255, 255, 0.16);
    }
    button:focus-visible {
      outline-color: #a1a1aa;
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .toolbar {
      animation: none;
    }
    button,
    .icon {
      transition: none;
    }
    button:active {
      transform: none;
    }
  }
`;

function isExcludedTarget(target: EventTarget | null): boolean {
  const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  return !!element && (
    (element instanceof HTMLElement && element.isContentEditable) ||
    !!element.closest(`input, textarea, [${HOST_ATTRIBUTE}]`)
  );
}

export function installSelectionOverlay(options: { isPickerActive: () => boolean }): () => void {
  const local = browser.storage?.local;
  let enabled = !local;
  let changed = false;
  let disposed = false;
  let host: HTMLDivElement | undefined;
  let toolbarEl: HTMLDivElement | undefined;
  let timer: number | undefined;
  let selectedText = '';

  function hide() {
    window.clearTimeout(timer);
    timer = undefined;
    selectedText = '';
    host?.remove();
  }

  function createHost() {
    const container = document.createElement('div');
    container.setAttribute(HOST_ATTRIBUTE, '');
    const root = container.attachShadow({ mode: 'closed' });
    const styles = new CSSStyleSheet();
    styles.replaceSync(TOOLBAR_STYLES);
    root.adoptedStyleSheets = [styles];
    const toolbar = document.createElement('div');
    toolbar.className = 'toolbar';
    toolbar.setAttribute('role', 'group');
    const language = navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
    toolbar.setAttribute('aria-label', language === 'zh' ? 'AI 划词操作' : 'AI selection actions');
    for (const kind of Object.keys(TOOLBAR_LABELS) as SelectionActionKind[]) {
      if (kind === 'ask') {
        const divider = document.createElement('span');
        divider.className = 'divider';
        divider.setAttribute('aria-hidden', 'true');
        toolbar.append(divider);
      }
      const button = document.createElement('button');
      button.type = 'button';
      button.append(createActionIcon(kind));
      const label = document.createElement('span');
      label.textContent = TOOLBAR_LABELS[kind][language];
      button.append(label);
      button.addEventListener('mousedown', (event) => event.preventDefault());
      button.addEventListener('click', () => {
        if (selectedText && !options.isPickerActive()) {
          void browser.runtime.sendMessage({
            type: SELECTION_ACTION_MESSAGE,
            fromContent: true,
            kind,
            text: selectedText,
          }).catch(() => {});
        }
        hide();
      });
      toolbar.append(button);
    }
    toolbarEl = toolbar;
    root.append(toolbar);
    return container;
  }

  function show() {
    timer = undefined;
    const selection = window.getSelection?.();
    if (!enabled || !selection || selection.isCollapsed || !selection.rangeCount) return hide();

    const text = selection.toString().trim();
    const excluded = isExcludedTarget(selection.anchorNode) || isExcludedTarget(selection.focusNode);
    if (!shouldShowSelectionToolbar(text, excluded, options.isPickerActive())) return hide();

    const rect = selection.getRangeAt(0).getBoundingClientRect();
    if (rect.bottom <= 0 || rect.top >= window.innerHeight || rect.right <= 0 || rect.left >= window.innerWidth) return hide();

    selectedText = text;
    host ??= createHost();
    if (!host.isConnected) document.documentElement.append(host);

    const gap = 8;
    const { width, height } = host.getBoundingClientRect();
    const x = (rect.left + rect.right - width) / 2;
    const above = rect.top - height - gap;
    const isAbove = above >= gap;
    const y = isAbove ? above : rect.bottom + gap;
    if (toolbarEl) {
      toolbarEl.dataset.placement = isAbove ? 'above' : 'below';
    }
    host.style.setProperty('--ai-sidebar-selection-x', `${Math.max(gap, Math.min(x, window.innerWidth - width - gap))}px`);
    host.style.setProperty('--ai-sidebar-selection-y', `${Math.max(gap, Math.min(y, window.innerHeight - height - gap))}px`);
  }

  function queueShow(event: MouseEvent | KeyboardEvent) {
    if (!enabled || (host && event.composedPath().includes(host))) return;
    // Capture the path during dispatch, when shadow DOM targets are available.
    if (event.composedPath().some(isExcludedTarget) || options.isPickerActive()) return hide();
    window.clearTimeout(timer);
    timer = window.setTimeout(show, 120);
  }

  function onMouseUp(event: MouseEvent) {
    if (event.button === 0) queueShow(event);
  }

  function onKeyUp(event: KeyboardEvent) {
    if (event.key === 'Escape') hide();
    if (event.shiftKey && event.key.startsWith('Arrow')) queueShow(event);
  }

  function onMouseDown(event: MouseEvent) {
    if (!host || !event.composedPath().includes(host)) hide();
  }

  function onSelectionChange() {
    if (window.getSelection?.()?.isCollapsed || options.isPickerActive()) hide();
  }

  function onStorageChange(changes: Record<string, { newValue?: unknown }>, area: string) {
    const change = changes[SELECTION_TOOLBAR_STORAGE_KEY];
    if (area !== 'local' || !change) return;
    changed = true;
    enabled = change.newValue !== false;
    if (!enabled) hide();
  }

  browser.storage?.onChanged?.addListener(onStorageChange);
  if (local) {
    void local.get(SELECTION_TOOLBAR_STORAGE_KEY).then((values) => {
      if (!disposed && !changed) enabled = values[SELECTION_TOOLBAR_STORAGE_KEY] !== false;
    }).catch(() => {
      if (!disposed && !changed) enabled = true;
    });
  }
  window.addEventListener('mouseup', onMouseUp, true);
  window.addEventListener('keyup', onKeyUp, true);
  window.addEventListener('mousedown', onMouseDown, true);
  window.addEventListener('scroll', hide, true);
  document.addEventListener('selectionchange', onSelectionChange);

  return () => {
    disposed = true;
    hide();
    browser.storage?.onChanged?.removeListener(onStorageChange);
    window.removeEventListener('mouseup', onMouseUp, true);
    window.removeEventListener('keyup', onKeyUp, true);
    window.removeEventListener('mousedown', onMouseDown, true);
    window.removeEventListener('scroll', hide, true);
    document.removeEventListener('selectionchange', onSelectionChange);
  };
}
