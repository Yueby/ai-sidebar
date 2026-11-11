import { Type } from '@earendil-works/pi-ai';
import type { AgentTool } from '@earendil-works/pi-agent-core';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import { toolLabel } from '../toolLabels';
import { type PickedElement, type ToolRisk } from '../types';
import { resolveElement, resolveElements, buildUnreadableTabError, type RefTab } from '../pageContext';
import { formatBatchOutput } from '../elementBatch';
import { fetchImageForModel, captureCropForModel } from '../imageFetch';

const LOCATOR_PARAMS = Type.Object({
  role: Type.String({
    description:
      'ARIA role of the element, exactly as listed by search_element (e.g. button, textbox, link) — the same role + name + ordinal the action tools address.',
  }),
  name: Type.String({
    description: 'Accessible name exactly as listed. Required together with role; use an empty string for unnamed elements.',
  }),
  ordinal: Type.Optional(
    Type.Number({
      description: 'Ordinal among elements sharing the same role and accessible name (the [2]/[3] markers), default 1.',
    }),
  ),
});

const READ_ELEMENT_PARAMS = Type.Object({
  tabId: Type.Number({ description: 'Id of the tab containing the element (referenced tabs are annotated with tabId in the <page-refs> block of user messages)' }),
  selector: Type.Optional(
    Type.String({
      description:
        'CSS selector locating the element to read. Open shadow roots are searched as well, so selectors matching shadow content work here even though document.querySelector would not find them. Pass either selector, or a locator (role + name).',
    }),
  ),
  locator: Type.Optional(LOCATOR_PARAMS),
  role: Type.Optional(
    Type.String({
      description:
        'ARIA role of the element, exactly as listed by search_element (e.g. button, textbox, link). Only action-addressable elements — the ones search_element lists — resolve by role + name; non-interactive nodes shown by read_page mode=tree (headings, paragraphs, regions) are not addressable this way, use their #id/selector or read_page text instead. Equivalent to passing locator.role; provide one or the other, not both.',
    }),
  ),
  name: Type.Optional(
    Type.String({
      description: 'Accessible name exactly as listed. Use an empty string for unnamed elements. Equivalent to passing locator.name.',
    }),
  ),
  ordinal: Type.Optional(
    Type.Number({
      description: 'Ordinal among elements sharing the same role and accessible name (the [2]/[3] markers), default 1. Equivalent to passing locator.ordinal.',
    }),
  ),
  mode: Type.Optional(
    Type.Union([Type.Literal('html'), Type.Literal('text')], {
      description:
        "What to return: 'html' (default) is the element's outerHTML; 'text' is its visible text rendered from the DOM — images become `![alt](src)`, links `[text](href)`, <br> becomes a newline — which is usually what you want when reading content. For editable fields (contenteditable) text mode returns the field's logical lines instead (one line per block, <br> a line break, image alt preserved): this is the same text fill_element verifies against, so extra blank lines are not introduced by block joining.",
    }),
  ),
  all: Type.Optional(
    Type.Boolean({
      description:
        'Read EVERY visible element matching the selector (requires selector, not a locator). Results are paginated with limit/itemOffset; hidden elements are skipped and image blocks are NOT attached in this mode.',
    }),
  ),
  limit: Type.Optional(
    Type.Number({ description: 'Batch mode (all:true): maximum items to return, 1-20 (default 5).' }),
  ),
  itemOffset: Type.Optional(
    Type.Number({
      description: 'Batch mode (all:true): 0-based index of the first item to return (use the nextOffset reported by the previous call to continue).',
    }),
  ),
});

/** read_element 的非目标参数(mode/all/limit/itemOffset),纯解析可单测 */
export interface ReadElementOptions {
  mode: 'html' | 'text';
  all: boolean;
  limit: number;
  itemOffset: number;
}

export type ReadElementOptionsResult =
  | { ok: true; options: ReadElementOptions }
  | { ok: false; message: string };

/** 非目标参数解析:非法形状/越界/无 all 却给 limit 都明确拒绝 */
export function parseReadElementOptions(args: unknown): ReadElementOptionsResult {
  const raw = (args ?? {}) as Record<string, unknown>;
  const modeRaw = raw.mode;
  if (modeRaw !== undefined && modeRaw !== 'html' && modeRaw !== 'text') {
    return { ok: false, message: `Invalid mode ${JSON.stringify(modeRaw)}: expected "html" or "text".` };
  }
  if (raw.all !== undefined && typeof raw.all !== 'boolean') {
    return { ok: false, message: 'Invalid all: expected a boolean.' };
  }
  const limitRaw = raw.limit;
  if (
    limitRaw !== undefined &&
    (typeof limitRaw !== 'number' || !Number.isSafeInteger(limitRaw) || limitRaw < 1 || limitRaw > 20)
  ) {
    return { ok: false, message: 'Invalid limit: expected an integer between 1 and 20.' };
  }
  const offsetRaw = raw.itemOffset;
  if (
    offsetRaw !== undefined &&
    (typeof offsetRaw !== 'number' || !Number.isSafeInteger(offsetRaw) || offsetRaw < 0)
  ) {
    return { ok: false, message: 'Invalid itemOffset: expected a non-negative integer.' };
  }
  if (raw.all !== true && (limitRaw !== undefined || offsetRaw !== undefined)) {
    return {
      ok: false,
      message: 'limit/itemOffset only apply to batch mode (all:true); set all:true with a selector, or remove them.',
    };
  }
  return {
    ok: true,
    options: {
      mode: modeRaw === 'text' ? 'text' : 'html',
      all: raw.all === true,
      limit: typeof limitRaw === 'number' ? limitRaw : 5,
      itemOffset: typeof offsetRaw === 'number' ? offsetRaw : 0,
    },
  };
}

/** read_element 的目标(纯解析,可单测):selector 或动作同形 locator,两者互斥 */
export type ReadElementTarget =
  | { kind: 'selector'; selector: string }
  | { kind: 'locator'; role: string; name: string; ordinal?: number }
  | { kind: 'error'; message: string };

/**
 * 目标解析(纯函数):
 * ① selector 与 locator(嵌套 locator 对象 **或** 顶层 role/name)互斥,双给明确拒绝;
 * ② 嵌套 locator 对象与顶层 role/name 是同一个东西的两种写法,同时给也拒绝;
 * ③ 顶层 role/name 保留旧版兼容(name 缺省视为无名元素)。
 */
export function parseReadElementTarget(args: unknown): ReadElementTarget {
  const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
  if (args !== undefined && !isRecord(args)) {
    return { kind: 'error', message: 'Invalid arguments: expected an object containing tabId and one target.' };
  }
  const raw = (args ?? {}) as {
    selector?: unknown;
    locator?: unknown;
    role?: unknown;
    name?: unknown;
    ordinal?: unknown;
  };
  // 模型常把没用到的可选字段填成 ""/null 占位:占位值视为“未给”,不触发互斥拒绝。
  const blank = (value: unknown): boolean =>
    value === undefined || value === null || (typeof value === 'string' && value.trim() === '');
  const hasLocatorObject = !blank(raw.locator);
  const hasTopLevel = !blank(raw.role) || !blank(raw.name) || (raw.ordinal !== undefined && raw.ordinal !== null);
  // 空 selector 仅在没有别的目标可用时才算“给了 selector”(单给空串仍报 Invalid selector)
  const hasSelector =
    raw.selector !== undefined && raw.selector !== null &&
    (!blank(raw.selector) || (!hasLocatorObject && !hasTopLevel));

  if (hasLocatorObject && hasTopLevel) {
    return {
      kind: 'error',
      message:
        'Provide the locator either as a locator object ({ role, name, ordinal }) or as top-level role/name, not both.',
    };
  }
  if (hasSelector && (hasLocatorObject || hasTopLevel)) {
    return {
      kind: 'error',
      message: 'Provide exactly one target: a selector (CSS) or a locator (role + name), not both.',
    };
  }
  if (!hasSelector && !hasLocatorObject && !hasTopLevel) {
    return {
      kind: 'error',
      message: 'Provide a target: a non-empty CSS selector, or role + name (optionally as a locator object).',
    };
  }
  if (hasSelector) {
    const selector = typeof raw.selector === 'string' ? raw.selector.trim() : '';
    if (!selector) {
      return { kind: 'error', message: 'Invalid selector: a non-empty CSS selector string is required.' };
    }
    return { kind: 'selector', selector };
  }
  if (hasLocatorObject && !isRecord(raw.locator)) {
    return { kind: 'error', message: 'Invalid locator: expected an object with role, name and optional ordinal.' };
  }
  const src = (hasLocatorObject
    ? raw.locator
    : { role: raw.role, name: raw.name ?? undefined, ordinal: raw.ordinal ?? undefined }) as Record<string, unknown>;
  const role = typeof src.role === 'string' ? src.role.trim() : '';
  if (!role) {
    return {
      kind: 'error',
      message: 'Invalid locator: role must be a non-empty string (exactly as listed by search_element).',
    };
  }
  if (src.name !== undefined && typeof src.name !== 'string') {
    return { kind: 'error', message: 'Invalid locator: name must be a string (use "" for an unnamed element).' };
  }
  const ordinal = src.ordinal;
  if (ordinal !== undefined && (typeof ordinal !== 'number' || !Number.isSafeInteger(ordinal) || ordinal < 1)) {
    return { kind: 'error', message: 'Invalid locator.ordinal: expected a positive integer, e.g. 2 for the [2] element.' };
  }
  return {
    kind: 'locator',
    role,
    name: typeof src.name === 'string' ? src.name : '',
    ordinal: ordinal as number | undefined,
  };
}

/**
 * read_element 工具定义(safe):AI 按需读取用户引用的某个标签页内任意元素的当前内容。
 * 安全边界是 tab 级白名单(tabId ∈ 引用标签页 ∪ 框选元素所在页)。
 * 双轨寻址:CSS selector(穿开放 shadow root)或 role+name+ordinal(与动作侧同一套解析)。
 * vision 门控:仅当 `canUseImage`(当前模型 input 含 image)时,元素内的图片
 * 才会被取回并以 ImageContent 块并列返回;非 vision 模型只返回图片的文字描述。
 */
export function createReadElementToolDefinition(
  refTabs: RefTab[],
  pickedElements: PickedElement[],
  canUseImage: boolean,
  dynamicTabs?: ReadonlySet<number>,
): AgentTool<typeof READ_ELEMENT_PARAMS> & { risk: ToolRisk } {
  // tab 级白名单 = 引用标签页 ∪ 框选元素所在标签页(历史上引用过元素的 tab 必可读)
  const validTabIds = new Set<number>([
    ...refTabs.map((t) => t.id),
    ...pickedElements.map((p) => p.tabId),
  ]);
  return {
    name: 'read_element',
    label: toolLabel('read_element'),
    risk: 'safe',
    description:
      "Re-read the fresh content of a picked element. Its preview is embedded in <picked-element> blocks at the point of reference in the user message; use the block's tabId and selector here when the current content is needed (the page may have changed). Any CSS selector on a referenced tab may be explored. Address the element either by CSS selector, or by an ARIA locator (role + accessible name + optional ordinal) given as top-level fields or as a `locator` object — the same shape click_element and fill_element take. By default it returns the element's outerHTML (mode:'html'); pass mode:'text' to get its visible text rendered from the DOM (images become ![alt](src), links [text](href), <br> a newline) instead of raw markup — text mode returns text only and does NOT fetch or attach image blocks. Pass all:true with a selector to read every matching visible element as a paginated batch (limit up to 20, itemOffset to continue); image blocks are not attached in batch mode. Image blocks are attached only in the default html mode, for a single element that contains images, when the model supports image input. For full-page content use read_page. An unreadable result usually means the tab was closed or navigated — do not retry the same arguments.",
    parameters: READ_ELEMENT_PARAMS,
    execute: async (_toolCallId, args) => {
      const tabId = args?.tabId;
      if (
        typeof tabId !== 'number' ||
        (!validTabIds.has(tabId) && !(dynamicTabs?.has(tabId) ?? false))
      ) {
        return {
          content: [
            {
              type: 'text',
              text: await buildUnreadableTabError(tabId, [...validTabIds], dynamicTabs),
            },
          ],
          details: null,
        };
      }
      const optionsResult = parseReadElementOptions(args);
      if (!optionsResult.ok) {
        return { content: [{ type: 'text', text: optionsResult.message }], details: null };
      }
      const options = optionsResult.options;
      const target = parseReadElementTarget(args);
      if (target.kind === 'error') {
        return { content: [{ type: 'text', text: target.message }], details: null };
      }
      if (options.all && target.kind !== 'selector') {
        return {
          content: [
            {
              type: 'text',
              text: 'Invalid arguments: all:true reads every element matching a CSS selector, so it requires selector and cannot be combined with a locator (role + name).',
            },
          ],
          details: null,
        };
      }
      if (options.all && target.kind === 'selector') {
        const list = await resolveElements(tabId, {
          selector: target.selector,
          mode: options.mode,
          limit: options.limit,
          itemOffset: options.itemOffset,
        });
        if (!list) {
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
        if ('error' in list) {
          return { content: [{ type: 'text', text: list.error }], details: null };
        }
        if (list.items.length === 0) {
          return {
            content: [
              {
                type: 'text',
                text: `No visible elements match ${JSON.stringify(target.selector)} in tab #${tabId} (total ${list.total}).`,
              },
            ],
            details: { tabId, selector: target.selector, total: list.total, nextOffset: null },
          };
        }
        const text = formatBatchOutput({
          tabId,
          selector: target.selector,
          mode: list.mode,
          items: list.items,
          total: list.total,
          itemOffset: list.itemOffset,
          nextOffset: list.nextOffset,
          budgetTruncated: list.budgetTruncated,
        });
        return {
          content: [{ type: 'text', text }],
          details: { tabId, selector: target.selector, total: list.total, nextOffset: list.nextOffset },
        };
      }
      const targetLabel =
        target.kind === 'locator'
          ? `${target.role} ${JSON.stringify(target.name)}${target.ordinal && target.ordinal > 1 ? ` [${target.ordinal}]` : ''}`
          : `selector: ${target.selector}`;
      const element = await resolveElement(
        tabId,
        target.kind === 'locator'
          ? { locator: { role: target.role, name: target.name, ordinal: target.ordinal } }
          : { selector: target.selector },
      );
      if (!element) {
        return {
          content: [
            {
              type: 'text',
              text: `Failed to read element (${targetLabel}) in tab #${tabId}: the page may have navigated, the element may no longer exist after a refresh, the role+name may not match anymore (call search_element to refresh), or the tab may have been closed. Role + name resolves only interactive elements listed by search_element; for headings, regions or paragraphs use a CSS selector or read_page text.`,
            },
          ],
          details: null,
        };
      }
      if ('error' in element) {
        return { content: [{ type: 'text', text: element.error }], details: null };
      }
      const body = options.mode === 'text' ? element.text : element.html;
      const bodyTruncated = options.mode === 'text' ? element.textTruncated : element.truncated;
      const wrapper = options.mode === 'text' ? 'text' : 'element';
      const content: (TextContent | ImageContent)[] = [
        {
          type: 'text',
          text: [
            `Element <${element.tagName}> in tab #${tabId} (${targetLabel}), current ${options.mode === 'text' ? 'visible text' : 'content'}:`,
            '',
            `<${wrapper}>`,
            body,
            `</${wrapper}>`,
            ...(bodyTruncated ? ['', '(Element content truncated due to length)'] : []),
            ...(element.fingerprint
              ? ['', `Page fingerprint: ${element.fingerprint} (compare across two reads to tell whether/how the page changed).`]
              : []),
          ].join('\n'),
        },
      ];

      if (options.mode === 'html' && element.images.length > 0) {
        if (!canUseImage) {
          // 非 vision 模型:只给文字说明(src/alt/尺寸),不产图
          const lines = element.images.map(
            (im) =>
              `- Image (${im.naturalWidth}×${im.naturalHeight}${im.alt ? `, alt: ${im.alt}` : ''}): ${im.src}`,
          );
          content.push({
            type: 'text',
            text: `The element contains images, but the current model does not support image input. Image info only:\n${lines.join('\n')}`,
          });
        } else {
          // 取图兜底链:fetch(不受页面 CORS 限制)→ 截图裁剪(仅活动 tab)→ 文字说明
          const failed: string[] = [];
          for (const im of element.images) {
            const encoded =
              (await fetchImageForModel(im.src)) ??
              (await captureCropForModel(tabId, im.rect, element.dpr));
            if (encoded) {
              content.push({ type: 'image', data: encoded.data, mimeType: encoded.mimeType });
            } else {
              failed.push(im.src);
            }
          }
          if (failed.length > 0) {
            content.push({
              type: 'text',
              text: failed.map((s) => `[Image unavailable: ${s}]`).join('\n'),
            });
          }
        }
      }

      return {
        content,
        details: {
          tabId,
          selector: target.kind === 'selector' ? target.selector : undefined,
        },
      };
    },
  };
}
