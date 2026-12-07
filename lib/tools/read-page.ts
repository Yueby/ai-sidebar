import { Type } from '@earendil-works/pi-ai';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import { toolLabel } from '../toolLabels';
import { type ToolRisk } from '../types';
import {
  extractFromTab,
  extractTreeFromTab,
  renderPageContext,
  buildUnreadableTabError,
  type RefTab,
} from '../pageContext';
import { renderA11yTree } from '../a11yTree';
import { captureCrossOriginFramesAxTrees } from '../cdp';
import { renderCrossOriginFrameTrees } from '../cdpAxTree';
import { continuationHint, isThinText, thinResultNote } from '../pageTextWindow';

/** 首次抽取过薄(SPA 未渲染完)时的自动重试节奏:有界、总时长封顶,避免模型自己摸索“再等等再读” */
const THIN_RETRY_WAITS_MS = [1200, 2500];

/** 抽取是否过薄(单一来源:`lib/pageTextWindow` 的阈值与判定) */
export function isThinExtraction(text: string): boolean {
  return isThinText(text);
}

const READ_PAGE_PARAMS = Type.Object({
  tabId: Type.Number({ description: 'Id of the tab to read (referenced tabs are annotated with tabId in the <page-refs> block of user messages)' }),
  section: Type.Optional(
    Type.Union([Type.Literal('head'), Type.Literal('tail')], {
      description:
        "Which part of long pages to keep when truncating (default 'head'). Use 'tail' for chat/message pages — the latest messages live at the end.",
    }),
  ),
  waitStableMs: Type.Optional(
    Type.Number({
      description:
        'Wait up to this many milliseconds for the page content to stabilize before extracting (text length unchanged across samples). Use after actions that trigger streaming updates (e.g. submitting a chat message); cap ~15000.',
    }),
  ),
  waitText: Type.Optional(
    Type.String({
      description:
        'Wait (up to waitStableMs) until the extracted text CONTAINS this substring (case-insensitive) — e.g. wait for an AI reply to mention a keyword before reading. Requires waitStableMs > 0; returns as soon as it matches or the timeout expires.',
    }),
  ),
  mode: Type.Optional(
    Type.Union([Type.Literal('text'), Type.Literal('tree')], {
      description:
        "What to return: 'text' (default) is the page's readable text; 'tree' is an indented accessibility tree (role, accessible name, state, value, link target). Use 'tree' when you need page STRUCTURE or must locate something: navigation, forms, lists, tables, and the links/buttons with their names. Item grids, tile rows and store listings often lose the pairing of a name with its price in the text view but keep it in the tree. Nodes marked with [2]/[3] are the same role+name duplicates that click_element/fill_element address by ordinal.",
    }),
  ),
  root: Type.Optional(
    Type.String({
      description:
        "CSS selector limiting the extraction to a subtree (e.g. 'main' or '#cart'), in both text and tree modes. Use it when the page is too large, when the tree gets truncated, or when you already know which region matters. If the selector matches nothing the call fails with an explicit error instead of silently reading the whole page.",
    }),
  ),
  maxDepth: Type.Optional(
    Type.Number({ description: "Maximum tree depth to return (default 8)." }),
  ),
  maxLines: Type.Optional(
    Type.Number({ description: "Maximum tree lines to return (default 300)." }),
  ),
  includeCrossOriginFrames: Type.Optional(
    Type.Boolean({
      description:
        "Tree mode only (default false). Set true when you explicitly need cross-origin iframe content from the tab. This attaches the Chrome debugger briefly and displays Chrome's debugging banner.",
    }),
  ),
  offset: Type.Optional(
    Type.Number({
      description:
        'Character offset to read from (for long pages whose output was truncated). A truncated result tells you the exact offset to use next; pass it here to read forward without re-reading the beginning. When set, section is ignored.',
    }),
  ),
});

/** read_page 工具定义(safe):AI 按需读取某个被引用标签页的当前正文(执行体消费 pageContext 的 extractFromTab) */
export function createReadPageToolDefinition(
  refTabs: RefTab[],
  dynamicTabs?: ReadonlySet<number>,
): AgentTool<typeof READ_PAGE_PARAMS> & { risk: ToolRisk } {
  const validIds = refTabs.map((t) => t.id);
  return {
    name: 'read_page',
    label: toolLabel('read_page'),
    risk: 'safe',
    description:
      "Read the title, URL and main text content of a user-referenced browser tab. Call this with the corresponding tabId when the user's question may relate to a referenced page or needs its content. Pass mode: 'tree' for structure (navigation, forms, lists, tables, named links/buttons with their ordinal) and the default mode: 'text' for prose. Long pages are truncated from the head by default — pass section: 'tail' to keep the END of the content (e.g. the latest messages in a chat), or use the offset reported in a truncated result to read further. If the content comes back nearly empty the tool retries briefly by itself (client-rendered pages); if it stays empty, the page may still be loading or not extractable — say so rather than retrying the same tabId repeatedly. On tile grids (store fronts, listings, galleries) text extraction can separate prices or labels from the item names they belong to; in that case use search_element to list the links/buttons with their accessible names, or read a specific item page, instead of guessing which name belongs to which price. If the user's message contains a picked element and the question points at it, prefer read_element.",
    parameters: READ_PAGE_PARAMS,
    execute: async (_toolCallId, args, signal) => {
      const tabId = args?.tabId;
      if (
        typeof tabId !== 'number' ||
        (!validIds.includes(tabId) && !(dynamicTabs?.has(tabId) ?? false))
      ) {
        return {
          content: [{ type: 'text', text: await buildUnreadableTabError(tabId, validIds, dynamicTabs) }],
          details: null,
        };
      }
      // 树视图:结构读取(分工:文本读正文,树读结构与可交互项)
      if (args?.mode === 'tree') {
        const tree = await extractTreeFromTab(
          tabId,
          typeof args?.root === 'string' && args.root.trim() ? args.root.trim() : undefined,
        );
        if (!tree) {
          return {
            content: [
              {
                type: 'text',
                text: `Failed to read tab #${tabId}: it may have been closed, may not be a regular web page, may still be loading, or its content may not be extractable.`,
              },
            ],
            details: null,
          };
        }
        if ('error' in tree) {
          return { content: [{ type: 'text', text: tree.error }], details: null };
        }
        // 序号与名字由 content 侧取自动作工具的同一枚举(见 collectA11yTree):此处不得重编号
        const nodes = tree.nodes;
        const maxLines =
          typeof args?.maxLines === 'number' && args.maxLines > 0 ? Math.min(Math.round(args.maxLines), 2000) : 300;
        const maxDepth =
          typeof args?.maxDepth === 'number' && args.maxDepth > 0 ? Math.min(Math.round(args.maxDepth), 32) : 8;
        const treeText = renderA11yTree(nodes, { maxLines, maxDepth });
        const truncatedNote = tree.truncated
          ? `\n\n(Note: only the first ${nodes.length} of ${tree.total} nodes were collected — pass root to scope a subtree.)`
          : '';
        let frameSection = '';
        if (args.includeCrossOriginFrames === true) {
          const frames = await captureCrossOriginFramesAxTrees(tabId, signal);
          if (frames?.length) {
            const frameText = renderCrossOriginFrameTrees(frames, { maxLinesPerFrame: maxLines, maxDepth });
            frameSection = '\n\n<cross-origin-frames>\n' + frameText + '\n</cross-origin-frames>' +
              '\n\n(Note: cross-origin frame trees are for reading. Use open_page to work with a frame in its own tab.)';
          } else {
            frameSection = frames
              ? '\n\n(Note: Chrome reported no cross-origin frames through this debugger session. Use open_page with the frame URL if available.)'
              : '\n\n(Note: cross-origin frame trees could not be read through the Chrome debugger. Use open_page with the frame URL if available.)';
          }
        } else if (nodes.some((node) => node.role === 'iframe' && node.note?.startsWith('cross-origin iframe'))) {
          frameSection = '\n\n(Note: pass includeCrossOriginFrames: true to inspect cross-origin iframes, or use open_page with a frame URL.)';
        }
        return {
          content: [
            {
              type: 'text',
              text:
                'Below is the accessibility tree of a web page the user is browsing, for reference:\n\n' +
                `<title>${tree.title}\n` +
                `<url>${tree.url}\n` +
                '<tree>\n' +
                treeText +
                '\n</tree>' +
                '\n\n(Use click_element / fill_element with the same role, accessible name and [n] ordinal to act on the INTERACTIVE nodes listed here (buttons, links, text fields and similar) — those names and ordinals come from the same enumeration the action tools use, so they can be copied as-is. Non-interactive nodes (headings, paragraphs, regions, plain text) are structure only: they cannot be addressed by role + name — read them from this tree, or re-read them with read_element via their #id / CSS selector. Nodes marked [hidden] are present but not visible, and cannot be acted on until they are revealed. Nodes with the role clickable have no ARIA role but respond to clicks — address them the same way, by role clickable plus the name and ordinal shown here.)' +
                truncatedNote + frameSection,
            },
          ],
          details: { title: tree.title, url: tree.url, mode: 'tree', nodes: nodes.length, total: tree.total },
        };
      }
      const section = args?.section === 'tail' ? 'tail' : 'head';
      const waitStableMs =
        typeof args?.waitStableMs === 'number' && args.waitStableMs > 0
          ? Math.min(Math.round(args.waitStableMs), 15000) // 与参数描述/thinResultNote 的"up to 15000"同源
          : 0;
      const waitText = typeof args?.waitText === 'string' && args.waitText.trim() ? args.waitText.trim() : undefined;
      const requestedOffset =
        typeof args?.offset === 'number' && args.offset > 0 ? Math.round(args.offset) : 0;
      const requestedRoot = typeof args?.root === 'string' && args.root.trim() ? args.root.trim() : undefined;
      let page = await extractFromTab(tabId, section, waitStableMs, waitText, requestedOffset, requestedRoot);
      let autoRetried = false;
      // 首次读到空白/骨架且调用方没要求等待:自动有界重试(前端渲染页的常见情形)。
      // 不回退到空结果:那会让模型自己猜要不要再等一次,白烧一轮。
      // 显式 root 未命中时不重试(错误已定,重试无意义)。
      if (page && !page.error && waitStableMs === 0 && isThinExtraction(page.text)) {
        for (const waitMs of THIN_RETRY_WAITS_MS) {
          const retry = await extractFromTab(tabId, section, waitMs, waitText, requestedOffset, requestedRoot);
          if (!retry) break;
          if (retry.error) break;
          if (retry.text.trim().length > page.text.trim().length) {
            page = retry;
            autoRetried = true;
          }
          if (!isThinExtraction(page.text)) break;
        }
      }
      if (!page) {
        return {
          content: [
            {
              type: 'text',
              text: `Failed to read tab #${tabId}: it may have been closed, may not be a regular web page (e.g. a browser settings page), may still be loading, or its content may not be extractable. Adjust your answer accordingly.`,
            },
          ],
          details: null,
        };
      }
      if (page.error) {
        return {
          content: [{ type: 'text', text: `read_page_failed: ${page.error}` }],
          details: { title: page.title, url: page.url },
        };
      }
      const waitNote =
        waitText && !page.text.toLowerCase().includes(waitText.toLowerCase())
          ? `Note: waitText "${waitText}" was not found within the wait window — the page may not have reached the expected state.`
          : '';
      // 登录/注册页启发式:URL 特征提示(让模型直接告知用户需要登录,而不是白跑)
      const authNote = /(log[-_]?in|sign[-_]?in|sign[-_]?up|register|authenticate)/i.test(page.url)
        ? 'Note: this page appears to be a login/signup flow — the site may require authentication before it can be used.'
        : '';
      // 续读指引:截断时给出下一次调用所需的 offset(不再让模型自己摸索后半段怎么取)
      // 起点取 content 侧回报的**真实窗口起点**(尾窗不为 0);结束位置优先取 marker-free 的
      // windowEnd(展示层“内容过长已截断”标记不得被算进源 offset);root 限定时一并携带
      const shownFrom = page.windowStart ?? requestedOffset;
      const shownEnd =
        typeof page.windowEnd === 'number' ? page.windowEnd : shownFrom + page.text.length;
      const truncationNote = page.truncated
        ? continuationHint(
            tabId,
            {
              start: shownFrom,
              end: shownEnd,
              totalLength: page.totalLength ?? shownEnd,
              omittedBefore: shownFrom > 0,
            },
            requestedRoot,
          )
        : '';
      const retryNote = autoRetried
        ? 'Note: the first extraction came back nearly empty, so the page was read again after a short wait (it appears to be client-rendered).'
        : '';
      // 自动重试是**有界**的(约 3.7s):若仍然过薄,必须明确告知“这不是正文,可以继续等”,
      // 否则模型会把“加载中…”当内容,或自己猜要不要再读一次。
      const stillThinNote = isThinExtraction(page.text) ? thinResultNote(page.text.trim().length) : '';
      return {
        content: [
          {
            type: 'text',
            text:
              renderPageContext(page, { truncationNote: !truncationNote }) +
              (stillThinNote ? `\n\n${stillThinNote}` : '') +
              (retryNote ? `\n\n${retryNote}` : '') +
              (waitNote ? `\n\n${waitNote}` : '') +
              (authNote ? `\n\n${authNote}` : '') +
              (truncationNote ? `\n\n${truncationNote}` : ''),
          },
        ],
        details: { title: page.title, url: page.url },
      };
    },
  };
}
