import { Type } from '@earendil-works/pi-ai';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { i18n } from '#i18n';
import { toolLabel } from '../toolLabels';
import { type ToolRisk } from '../types';
import { buildUnreadableTabError, type RefTab } from '../pageContext';
import { executePageScript, isUserScriptsAvailable, type PageScriptWorld } from '../pageScripting';
import { createGatedTool } from '../gate';

const EXECUTE_JS_PARAMS = Type.Object({
  tabId: Type.Number({ description: 'Id of the tab to run the script in (referenced tabs are annotated with tabId in the <page-refs> block of user messages)' }),
  code: Type.String({ description: "JavaScript source code to execute in the page. The script's completion value — the value of its last evaluated expression — is returned as JSON; undefined is returned as the string \"undefined\", and results longer than 8000 characters are truncated." }),
  world: Type.Optional(
    Type.Union([Type.Literal('user_script'), Type.Literal('main')], {
      description: "Execution world. 'user_script' (default) runs in an isolated user-script world with full DOM access but without JavaScript globals defined by the page; 'main' runs in the page's main world and can access page-defined JS state, which is more privileged — use it only when the page's own state is needed.",
    }),
  ),
});

/**
 * execute_js 工具定义(confirm 型):在用户引用的标签页执行任意 JS,经 createGatedTool
 * 包装(确认卡动态预览待执行代码)。安全边界 = tab 级白名单(与 read_page 一致)。
 * 底层经 lib/pageScripting.ts:主路线 chrome.userScripts.execute,不可用时降级
 * scripting.executeScript MAIN world。
 */
export function createExecuteJsToolDefinition(
  refTabs: RefTab[],
  dynamicTabs?: ReadonlySet<number>,
  sessionId?: string,
): AgentTool<typeof EXECUTE_JS_PARAMS> & { risk: ToolRisk } {
  const validTabIds = new Set<number>(refTabs.map((t) => t.id));
  const base: AgentTool<typeof EXECUTE_JS_PARAMS> & { risk: ToolRisk } = {
    name: 'execute_js',
    label: toolLabel('execute_js'),
    risk: 'confirm',
    description:
      'Execute JavaScript in a user-referenced tab and return the result — use it to read or compute page data that read_page / read_element cannot provide (e.g. state defined by the page itself, computed values), or to manipulate page state when the user asks for it. Do not use it to locate page elements or to perform clicks/typing — use search_element to find elements and click_element / fill_element to act on them. This tool runs arbitrary code in the page and can be destructive: request-confirmation mode requires an approval card showing your code on every run; full-access mode auto-approves execution, so explain your intent before calling. Prefer read_page / read_element for plain content extraction; use this tool only when they are insufficient.',
    parameters: EXECUTE_JS_PARAMS,
    execute: async (_toolCallId, args, signal) => {
      const tabId = args?.tabId;
      if (
        typeof tabId !== 'number' ||
        (!validTabIds.has(tabId) && !(dynamicTabs?.has(tabId) ?? false))
      ) {
        return {
          content: [
            {
              type: 'text',
              text: await buildUnreadableTabError(tabId, [...validTabIds], dynamicTabs, 'executable'),
            },
          ],
          details: null,
        };
      }
      const code = typeof args?.code === 'string' ? args.code : '';
      if (!code.trim()) {
        return {
          content: [
            { type: 'text', text: 'Invalid code: a non-empty JavaScript source string is required.' },
          ],
          details: null,
        };
      }
      const world: PageScriptWorld = args?.world === 'main' ? 'main' : 'user_script';
      const res = await executePageScript(tabId, code, world, signal);
      return {
        content: [{ type: 'text', text: res.ok ? res.result : res.error }],
        details: { tabId, world },
      };
    },
  };
  return createGatedTool(base, i18n.t('gateCard.executeJs.summary'), undefined, (params) => {
    const p = (params ?? {}) as { code?: unknown; tabId?: unknown };
    const code = typeof p.code === 'string' ? p.code : '';
    const tabId = typeof p.tabId === 'number' ? p.tabId : (p.tabId ?? 'unknown');
    const ref = refTabs.find((t) => t.id === p.tabId);
    const target = ref
      ? `Target tab: #${tabId} "${ref.title}" (${ref.url})`
      : `Target tab: #${tabId}`;
    return [
      // 未开 Allow User Scripts 时降级 MAIN world(权限更强),确认卡上提前告知
      ...(isUserScriptsAvailable()
        ? []
        : ["Note: the userScripts API is unavailable — the code will run in the page's MAIN world as a fallback."]),
      code,
      target,
    ].join('\n');
    },
    sessionId,
  );
}
