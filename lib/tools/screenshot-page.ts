import { Type } from '@earendil-works/pi-ai';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { i18n } from '#i18n';
import type { ImageContent } from '@earendil-works/pi-ai';
import { toolLabel } from '../toolLabels';
import { type ToolRisk } from '../types';
import { getActiveTabMeta, getTabMeta, performPageAction, type RefTab } from '../pageContext';
import { capturePathFor, captureTabViaCdpForModel, captureVisibleForModel } from '../imageFetch';
import { requestGate, isGateApproved, gateExecutionSignal, gateDeniedResult } from '../gate';

const SCREENSHOT_PAGE_PARAMS = Type.Object({
  tabId: Type.Optional(
    Type.Number({
      description:
        'Id of the tab to capture; omit to use the currently focused tab. Only the ACTIVE tab of its window can be captured (a browser limitation) — background tabs are rejected.',
    }),
  ),
});

/**
 * screenshot_page 工具定义(confirm 型 + 会话级 grant):captureVisibleTab 截取
 * 目标 tab 所在窗口的可见区,以 ImageContent 附回(视觉反馈;仅 vision 模型注册,见 registry)。
 * 仅活动 tab 可截(浏览器限制,描述明示);grantScope = screenshot_page@tabId。
 */
export function createScreenshotPageToolDefinition(
  refTabs: RefTab[],
  sessionId?: string,
): AgentTool<typeof SCREENSHOT_PAGE_PARAMS> & { risk: ToolRisk } {
  const gateForRun = (req: Parameters<typeof requestGate>[0], signal?: AbortSignal) => requestGate(req, sessionId ?? '', signal);
  const refTabsById = new Map(refTabs.map((t) => [t.id, t]));
  return {
    name: 'screenshot_page',
    label: toolLabel('screenshot_page'),
    risk: 'confirm',
    description:
      'Capture the visible viewport of a browser tab and attach it as an image — use it for visual feedback: checking how a page looks, layouts and styles the user refers to, or verifying the visual result of a previous action. Background tabs are captured via CDP without stealing the user\'s focus; if the debugger is unavailable the extension falls back to activating the tab first. Captures the viewport only, not the full scrollable page. In request-confirmation mode, each call requires an approval card unless this chat has a temporary grant for the tool and tab. Full-access mode auto-approves this operation.',
    parameters: SCREENSHOT_PAGE_PARAMS,
    execute: async (toolCallId, args, signal) => {
      const rawTabId = args?.tabId;
      let tabId: number;
      if (rawTabId === undefined) {
        const active = await getActiveTabMeta();
        if (!active) {
          return {
            content: [
              {
                type: 'text',
                text: 'Could not determine the focused tab: the active tab is not a regular web page (http/https), or no window has an active page. Ask the user to open a web page, or pass an explicit tabId.',
              },
            ],
            details: null,
          };
        }
        tabId = active.id;
      } else if (typeof rawTabId === 'number' && Number.isFinite(rawTabId)) {
        tabId = rawTabId;
      } else {
        return {
          content: [
            {
              type: 'text',
              text: `Invalid tabId: ${JSON.stringify(rawTabId ?? null)}. Omit tabId to use the focused tab, or pass a numeric tab id.`,
            },
          ],
          details: null,
        };
      }

      // http(s) 守卫 + url 元信息(确认卡展示);与 read_page 同一守卫语义
      const meta = await getTabMeta(tabId);
      if (!meta) {
        return {
          content: [
            {
              type: 'text',
              text: `Tab #${tabId} cannot be captured: it may have been closed or is not a regular web page (http/https).`,
            },
          ],
          details: null,
        };
      }
      const refInfo = refTabsById.get(tabId);

      const approved = await gateForRun({
        kind: 'confirm',
        toolName: 'screenshot_page',
        label: toolLabel('screenshot_page'),
        summary: i18n.t('gateCard.screenshotPage.summary'),
        detail: `Capture the visible viewport of tab #${tabId} (${meta.url}) and attach it as an image.\nPage: ${refInfo?.title ?? meta.title}`,
        toolCallId,
        grantable: true,
        grantScope: `screenshot_page@${tabId}`,
      }, signal);
      if (!isGateApproved(approved)) {
        return gateDeniedResult(approved, { tabId });
      }

      signal = gateExecutionSignal(approved);
      // 批准后再截图。活动 tab 走扩展 API(captureVisibleTab,不经 debugger);后台 tab 优先 CDP 直接截
      // (不抢用户前台);**任一路径失败都换另一条**——限流(2 次/秒)、debugger 被占、后台非活动
      // 都能被另一条路接住,而不是把可恢复的失败直接丢给模型。
      const isActiveTab = (await getActiveTabMeta())?.id === tabId;
      if (signal?.aborted) return { content: [{ type: 'text', text: 'Screenshot cancelled: approval revoked or run stopped.' }], details: { cancelled: true } };
      const path = capturePathFor(isActiveTab, true);
      let result: Awaited<ReturnType<typeof captureVisibleForModel>>;
      let viaCdp = false;
      if (path === 'visible') {
        result = await captureVisibleForModel(tabId, signal);
      } else {
        result = await captureTabViaCdpForModel(tabId, signal);
        viaCdp = result.ok;
      }
      if (!result.ok && !signal?.aborted) {
        // 通用兑底:CDP(不抢前台);若仍未拿到且目标本就不是活动 tab,再试“激活后截可见区”
        const fallback = await captureTabViaCdpForModel(tabId, signal);
        if (fallback.ok) {
          result = fallback;
          viaCdp = true;
        } else if (!isActiveTab && !signal?.aborted) {
          await browser.tabs.update(tabId, { active: true }).catch(() => {});
          const activated = await captureVisibleForModel(tabId, signal);
          if (activated.ok) {
            result = activated;
            viaCdp = false;
          }
        }
      }
      if (!result.ok) {
        const text =
          result.reason === 'inactive'
            ? `Tab #${tabId} cannot be captured: only the ACTIVE tab of its window can be captured. Ask the user to bring that tab to the front, then retry.`
            : `Failed to capture tab #${tabId}: the browser refused the capture.${result.detail ? ` Browser said: ${result.detail}` : ''} If this is a permissions error, retrying after a short wait may also help (captures are rate-limited to 2 per second).`;
        return { content: [{ type: 'text', text }], details: { tabId } };
      }
      // 视口尺寸与 DPR:坐标点击要靠它把截图像素换算成点击坐标(DPR>1 时图比视口大)。
      // 取不到就省略这一行,不因附加信息失败而让截图本身失败。
      let viewportNote = '';
      try {
        const vp = await performPageAction(tabId, 'viewport');
        const width = vp?.ok === true ? vp.viewport?.width : undefined;
        const height = vp?.ok === true ? vp.viewport?.height : undefined;
        const dpr = vp?.ok === true ? vp.devicePixelRatio : undefined;
        if (typeof width === 'number' && typeof height === 'number' && typeof dpr === 'number') {
          viewportNote =
            dpr === 1
              ? ` Viewport: ${width}×${height} CSS px (device pixel ratio 1 — one image pixel is one click_element x/y unit).`
              : ` Viewport: ${width}×${height} CSS px (device pixel ratio ${dpr} — the image is about ${Math.round(
                  width * dpr,
                )}×${Math.round(height * dpr)}; divide image pixel coordinates by ${dpr} to get the x/y values click_element expects).`;
        }
      } catch {
        /* 视口查询失败:不报该行 */
      }
      const content: (ImageContent | { type: 'text'; text: string })[] = [
        {
          type: 'text',
          text: `Screenshot of tab #${tabId} (${meta.url}) — visible viewport only, not the full scrollable page.${viewportNote}${viaCdp ? ' Captured from the background via CDP (the tab was not brought to the front, so the user\'s view did not change).' : ''}`,
        },
        { type: 'image', data: result.image.data, mimeType: result.image.mimeType },
      ];
      return {
        content,
        details: { tabId, url: meta.url },
      };
    },
  };
}
