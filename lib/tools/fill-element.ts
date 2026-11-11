import { Type } from '@earendil-works/pi-ai';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { i18n } from '#i18n';
import { toolLabel } from '../toolLabels';
import { type ToolRisk } from '../types';
import { performPageAction } from '../pageContext';
import { requestGate, isGateApproved, gateExecutionSignal, gateDeniedResult } from '../gate';
import {
  ACTION_CANCELLED_TEXT,
  ACTION_INTERRUPTED_TEXT,
  actionAddressing,
  formatActionTarget,
  parseActionTarget,
  renderActionFailure,
  renderActionSuccess,
  resolveActionTab,
} from './page-action-shared';

const LOCATOR_PARAMS = Type.Object({
  role: Type.String({
    description:
      'ARIA role of the element, exactly as listed by search_element (e.g. textbox, combobox, checkbox). Role `clickable` means an element with no ARIA role that responds to clicks; it is usually not a fill target, so prefer the role search_element shows.',
  }),
  name: Type.String({
    description:
      'Accessible name of the element exactly as listed by search_element; use an empty string for unnamed elements (an empty name matches the first nameless element of that role — pass ordinal when several share the role)',
  }),
  ordinal: Type.Optional(
    Type.Number({
      description: 'Ordinal among elements sharing the same role and accessible name (the [2]/[3] markers in search_element output); default 1',
    }),
  ),
});

const FILL_ELEMENT_PARAMS = Type.Object({
  locator: Type.Optional(LOCATOR_PARAMS),
  selector: Type.Optional(
    Type.String({
      description:
        'CSS selector of the element, for elements that have no ARIA role or accessible name (rare for fillable fields, but possible with custom inputs). Pierces open shadow roots. Mutually exclusive with locator.',
    }),
  ),
  value: Type.String({
    description:
      'Value to fill. Text fields and textareas: the text to enter (an empty string clears the field). Selects: the option value or its visible text. Checkboxes, radios and switches: "true" or "false".',
  }),
  submit: Type.Optional(
    Type.Union([Type.Literal('enter')], {
      description:
        "After filling a TEXT field, dispatch an Enter key press to submit (e.g. chat/message boxes). Ignored for selects and toggles. Synthetic (untrusted) key events work with most frameworks; if a site ignores them, fill without submit and click its send button instead.",
    }),
  ),
  tabId: Type.Optional(
    Type.Number({
      description: 'Id of the tab to act on; omit to use the currently focused tab',
    }),
  ),
});

/**
 * fill_element 工具定义(confirm 型 + 会话级 grant):按 ARIA locator 填充页面元素。
 * content 侧按元素分类执行:select(选项匹配)/ toggle(true/false)/ 文本类
 * (原生 prototype setter + input/change 事件,React/Vue 兼容;空串=清空)。
 * grantScope = fill_element@tabId(工具+tab 粒度)。
 */
export function createFillElementToolDefinition(sessionId?: string): AgentTool<typeof FILL_ELEMENT_PARAMS> & {
  risk: ToolRisk;
} {
  const gateForRun = (req: Parameters<typeof requestGate>[0], signal?: AbortSignal) =>
    requestGate(req, sessionId ?? '', signal);
  return {
    name: 'fill_element',
    label: toolLabel('fill_element'),
    risk: 'confirm',
    description:
      'Fill an interactive element on a web page, addressed either by its ARIA locator (role + accessible name + optional ordinal, exactly as listed by search_element) or by a CSS selector (for elements that have no role or accessible name). The element kind is detected automatically: text fields and textareas receive the text via native setter + input/change events (works with React and Vue), selects are matched by option value or visible text, checkboxes/radios/switches accept "true" or "false". An empty string clears a text field. The element is scrolled into view and flashed with an outline for feedback. Defaults to the currently focused tab; pass tabId to act on another tab. In request-confirmation mode, each call requires an approval card showing the target and value unless this chat has a temporary grant for the tool and tab. Full-access mode auto-approves this operation.',
    parameters: FILL_ELEMENT_PARAMS,
    execute: async (toolCallId, args, signal) => {
      const target = parseActionTarget(args);
      if (target.kind === 'error') {
        return { content: [{ type: 'text', text: target.message }], details: null };
      }
      const addressing = actionAddressing(target);
      const value = typeof args?.value === 'string' ? args.value : '';
      const tab = await resolveActionTab(args?.tabId);
      if ('errorText' in tab) {
        return { content: [{ type: 'text', text: tab.errorText }], details: null };
      }
      const { tabId } = tab;

      // 停止后不再解析/审批/派发(resolve 返回后再查一次,覆盖 resolve 等待期间 stop)
      if (signal?.aborted) return { content: [{ type: 'text', text: ACTION_CANCELLED_TEXT }], details: { cancelled: true, tabId } };

      const resolved = await performPageAction(tabId, 'resolve', addressing, signal);
      if (signal?.aborted) return { content: [{ type: 'text', text: ACTION_CANCELLED_TEXT }], details: { cancelled: true, tabId } };
      if (!resolved) {
        return {
          content: [
            {
              type: 'text',
              text: `Failed to reach tab #${tabId}: it may have been closed, may not be a regular web page (e.g. a browser settings page), or may still be loading. Adjust accordingly.`,
            },
          ],
          details: null,
        };
      }
      if (!resolved.ok) {
        return {
          content: [{ type: 'text', text: renderActionFailure(tabId, resolved, target) }],
          details: { tabId, target },
        };
      }

      const valuePreview = value.length > 200 ? `${value.slice(0, 200)}… (${value.length} chars)` : value;
      const approved = await gateForRun(
        {
          kind: 'confirm',
          toolName: 'fill_element',
          label: toolLabel('fill_element'),
          summary: i18n.t('gateCard.fillElement.summary'),
          detail: `Fill [${formatActionTarget(target)}] on tab #${tabId} (${resolved.url}) with:\n${JSON.stringify(valuePreview)}\nResolved: <${resolved.element?.tagName}> ${resolved.element?.preview}`,
          toolCallId,
          grantable: true,
          grantScope: `fill_element@${tabId}`,
        },
        signal,
      );
      if (!isGateApproved(approved)) {
        return gateDeniedResult(approved, { tabId, target });
      }
      signal = gateExecutionSignal(approved);
      // 批准后仍可能已被停止:首次副作用前最后一道闸(已派发的动作绝不重发)
      if (signal?.aborted) return { content: [{ type: 'text', text: ACTION_CANCELLED_TEXT }], details: { cancelled: true, tabId } };

      const submit = args?.submit === 'enter' ? 'enter' : undefined;
      const result = await performPageAction(tabId, 'fill', { ...addressing, value, submit }, signal);
      if (!result) {
        // null 可能来自停止(attach/补注入等待期间取消)——与“不可达”区分开,不谎报失败
        if (signal?.aborted) {
          return { content: [{ type: 'text', text: ACTION_INTERRUPTED_TEXT }], details: { cancelled: true, interrupted: true, tabId } };
        }
        return {
          content: [
            {
              type: 'text',
              text: `Failed to reach tab #${tabId}: it may have been closed or navigated away. Adjust accordingly.`,
            },
          ],
          details: null,
        };
      }
      if (!result.ok) {
        return {
          content: [{ type: 'text', text: renderActionFailure(tabId, result, target) }],
          details: { tabId, target },
        };
      }
      return {
        content: [{ type: 'text', text: renderActionSuccess('Filled', formatActionTarget(target), tabId, result) }],
        details: { tabId, target },
      };
    },
  };
}
