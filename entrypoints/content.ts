import {
  PAGE_ACTION_MESSAGE,
  PICK_ELEMENT_MESSAGE,
  PICK_ELEMENT_RESULT_MESSAGE,
  READ_PAGE_MESSAGE,
  SEARCH_ELEMENT_MESSAGE,
} from '@/lib/types';
import { isThinText, textWindow } from '@/lib/pageTextWindow';
import { isValidCssSelector, querySelectorAllDeep, querySelectorDeep } from '@/lib/deepQuery';
import {
  SEARCH_SKIP_SUBTREE_SELECTOR,
  a11yStates,
  a11yValue,
  clipMarked,
  collectInteractiveElements,
  effectiveRole,
  elementPreview,
  enumerateInteractiveElements,
  frameInfo,
  frameNote,
  isAnchorEl,
  isElementVisible,
  loadAccessibilityLibs,
  type EnumeratedElement,
} from '@/lib/interactiveElements';
import { isHidden, resetVisibilitySample } from '@/lib/pageVisibility';
import {
  collapseInline,
  inlineOf,
  renderRootBlocks,
  sliceWithoutSplit,
  truncateBlocks,
} from '@/lib/pageMarkdown';
import { selectContentRoots } from '@/lib/contentRoots';
import { preferHandwrittenExtraction } from '@/lib/extractionChoice';
import { BATCH_TEXT_ITEM_LIMIT, clampBatchLinks, selectBatchItems } from '@/lib/elementBatch';
import { editingHostOf, renderFieldText } from '@/lib/fieldText';
// type-only:编译期擦除(树节点形状与 sidepanel 侧同源)
import { parseLocator, resolveLocator, runPageAction } from '@/lib/pageActions';
import type { A11yNode } from '@/lib/a11yTree';
// type-only:编译期擦除,不引入运行时代码(载荷形状与 sidepanel 侧同源)

export default defineContentScript({
  matches: ['http://*/*', 'https://*/*'],
  main() {
    /** 正文长度上限(块边界截断,而非硬切) */
    const TEXT_LIMIT = 12000;
    /** read_element 返回的 outerHTML 字符上限(超出截断并标记) */
    const ELEMENT_HTML_LIMIT = 12000;
    /** read_element mode='text' 单项可见文本上限(与 html 同量级) */
    const ELEMENT_TEXT_LIMIT = 12000;
    /** 首提结果低于该长度视为 SPA 未渲染完,等待后重试一次 */
    const SHORT_THRESHOLD = 200;
    /** document.readyState === 'complete' 的最长等待 */
    const READY_TIMEOUT = 2000;
    /** 过短重试前的等待 */
    const RETRY_DELAY = 500;

    /** 真正的语义内容根(article/main/[role=main],最外层可见;可能为空,不含 body 回退) */
    function contentRoots(): Element[] {
      const candidates = Array.from(document.querySelectorAll('article, main, [role="main"]')).map(
        (el) => ({ el, hidden: isHidden(el) }),
      );
      return selectContentRoots(candidates, (a, b) => a.contains(b));
    }

    /** 内容根(可读性优先):全部最外层可见语义根;候选为空时回退 body */
    function selectRoots(): Element[] {
      const roots = contentRoots();
      if (roots.length === 0) return document.body ? [document.body] : [];
      return roots;
    }

    /** 提取流水线:选根 → 块级遍历 → 轻量 Markdown → 块边界截断 */
    function extractMarkdown(section: 'head' | 'tail', full = false, rootsOverride?: Element[]): {
      text: string;
      truncated: boolean;
      /** 全文长度(截断前) */
      totalLength: number;
      /** 展示文本对应的源字符长度(不含截断标记);续读 offset 必须用它 */
      sourceLength: number;
    } {
      // 显式 root 传入 rootsOverride(隐藏 root 由调用方传空数组);否则多根语义提取
      const roots = rootsOverride ?? selectRoots();
      if (roots.length === 0) return { text: '', truncated: false, totalLength: 0, sourceLength: 0 };
      const blocks = roots.flatMap((root) => renderRootBlocks(root));
      const joined = blocks.join('\n\n');
      // full=true 供续读窗口:返回全文,由调用方按 offset 取窗口后再截断
      if (full) return { text: joined, truncated: false, totalLength: joined.length, sourceLength: joined.length };
      return { ...truncateBlocks(blocks, TEXT_LIMIT, section), totalLength: joined.length };
    }

    /** 页面状态指纹(步④):URL+标题+正文规模+正交采样的 FNV-1a;模型跨两次读取比对即可判断页面是否/如何变化 */
    function pageFingerprint(): string {
      const text = document.body?.innerText ?? '';
      const material = `${location.href}|${document.title}|${text.length}|${text.slice(0, 400)}`;
      let hash = 0x811c9dc5;
      for (let i = 0; i < material.length; i++) {
        hash ^= material.charCodeAt(i);
        hash = Math.imul(hash, 0x01000193);
      }
      return (hash >>> 0).toString(36);
    }

    /** 等 document.readyState === 'complete'(上限 READY_TIMEOUT) */
    function waitForComplete(timeoutMs: number): Promise<void> {
      if (document.readyState === 'complete') return Promise.resolve();
      return new Promise((resolve) => {
        const cleanup = () => {
          clearTimeout(timer);
          document.removeEventListener('readystatechange', check);
        };
        const check = () => {
          if (document.readyState === 'complete') {
            cleanup();
            resolve();
          }
        };
        const timer = setTimeout(() => {
          cleanup();
          resolve();
        }, timeoutMs);
        document.addEventListener('readystatechange', check);
      });
    }

    /** 语义提取依赖缓存:任一库加载失败则缓存降级(之后一直走手写兜底) */
    let semanticLibsPromise: Promise<{
      isProbablyReaderable: (doc: Document) => boolean;
      parseReadable: (doc: Document) => { content: string } | null;
      convertElementToMarkdown: (el: Element) => string;
    } | null> | null = null;

    /** 动态加载语义提取库(仅首次调用加载,冷启动零成本) */
    function loadSemanticLibs(): Promise<{
      isProbablyReaderable: (doc: Document) => boolean;
      parseReadable: (doc: Document) => { content: string } | null;
      convertElementToMarkdown: (el: Element) => string;
    } | null> {
      if (!semanticLibsPromise) {
        semanticLibsPromise = (async () => {
          const [{ Readability, isProbablyReaderable }, { convertElementToMarkdown }] =
            await Promise.all([import('@mozilla/readability'), import('dom-to-semantic-markdown')]);
          return {
            isProbablyReaderable,
            parseReadable: (doc: Document) => {
              const parsed = new Readability(doc).parse();
              return parsed?.content ? { content: parsed.content } : null;
            },
            convertElementToMarkdown,
          };
        })();
        semanticLibsPromise = semanticLibsPromise.catch(() => null);
      }
      return semanticLibsPromise;
    }

    /**
     * 语义提取路径:Readability 正文抽取 + dom-to-semantic-markdown 转 Markdown。
     * 门控不过/库加载失败/解析失败返回 null,由调用方走手写兜底,提取永不挂掉。
     */
    async function extractSemanticMarkdown(full = false): Promise<{
      text: string;
      truncated: boolean;
      /** 全文长度(截断前);续读提示需要它判断“还有没有后半段” */
      totalLength: number;
      /** 展示文本对应的源字符长度(不含截断标记) */
      sourceLength: number;
    } | null> {
      try {
        const libs = await loadSemanticLibs();
        if (!libs) return null;
        if (!libs.isProbablyReaderable(document)) return null;
        // 多面板页:Readability 只抽单篇,会丢掉其余面板 → 交回多根手写提取
        if (selectRoots().length > 1) return null;
        // Readability 会改写传入的 DOM,必须传克隆
        const parsed = libs.parseReadable(document.cloneNode(true) as Document);
        if (!parsed?.content) return null;
        const doc = new DOMParser().parseFromString(parsed.content, 'text/html');
        const root = doc.body.firstElementChild ?? doc.body;
        if (!root) return null;
        const markdown = libs.convertElementToMarkdown(root).trim();
        if (!markdown) return null;
        // full=true 供续读窗口:返回全文,由调用方按 offset 取窗口后再截断
        if (full) return { text: markdown, truncated: false, totalLength: markdown.length, sourceLength: markdown.length };
        return { ...truncateMarkdownText(markdown, TEXT_LIMIT), totalLength: markdown.length };
      } catch {
        return null;
      }
    }

    /** Markdown 文本的行级截断:块=段落/标题/围栏行,不切行中段。`sourceLength` 不含截断标记 */
    function truncateMarkdownText(
      text: string,
      limit: number,
    ): { text: string; truncated: boolean; sourceLength: number } {
      if (text.length <= limit) return { text, truncated: false, sourceLength: text.length };
      const lines = text.split('\n');
      let size = 0;
      const kept: string[] = [];
      for (const line of lines) {
        const separator = kept.length > 0 ? 1 : 0;
        const budget = limit - size - separator;
        if (budget <= 0) break;
        if (line.length > budget) {
          // 放不下整行:返回该行的前缀(单行巨大时硬切),让首读用满预算
          const head = `${kept.join('\n')}${separator ? '\n' : ''}${sliceWithoutSplit(line, budget)}`;
          return { text: `${head}\n\n…(内容过长已截断)`, truncated: true, sourceLength: head.length };
        }
        kept.push(line);
        size += separator + line.length;
      }
      const head = kept.join('\n');
      return { text: `${head}\n\n…(内容过长已截断)`, truncated: true, sourceLength: head.length };
    }

    /** SPA 稳定化:等加载完成;首提过短则等待后重试一次 */
    async function extractStable(
      section: 'head' | 'tail',
      waitStableMs = 0,
      waitText?: string,
      offset = 0,
      root?: string,
    ): Promise<{
      title: string;
      url: string;
      text: string;
      truncated: boolean;
      fingerprint?: string;
      /** 全文长度(仅续读窗口请求时回报) */
      totalLength?: number;
      /** 窗口在全文中的真实起点(尾窗不为 0):供上层如实告知“展示的是哪一段” */
      windowStart?: number;
      /** 窗口在全文中的真实结束位置(不含展示用截断标记):续读 offset 必须用它,不能拿 text.length */
      windowEnd?: number;
      /** 显式 root 未命中/非法:如实报错,绝不静默退回整页 */
      error?: string;
    }> {
      await waitForComplete(READY_TIMEOUT);
      // 显式 root 在 text/tree 两种模式同义:命中则只在它内部抽取(含开放 shadow root)
      const rootSelector = typeof root === 'string' ? root.trim() : '';
      if (rootSelector) {
        // 非法 selector 与“未命中”必须分开报:querySelectorDeep 内部 catch 会把非法当作 null
        if (!isValidCssSelector(rootSelector)) {
          return {
            title: document.title,
            url: location.href,
            text: '',
            truncated: false,
            error: `Invalid root selector ${JSON.stringify(rootSelector)}: it is not a valid CSS selector. Pass a valid CSS selector, or omit root to read the whole page.`,
          };
        }
        if (!querySelectorDeep(rootSelector)) {
          return {
            title: document.title,
            url: location.href,
            text: '',
            truncated: false,
            error: `No element matches root selector ${JSON.stringify(rootSelector)} in this tab. Pass a valid CSS selector, or omit root to read the whole page.`,
          };
        }
      }
      // root 在等待采样中被移除/替换:如实报错,绝不回退整页,也绝不继续读已游离的旧节点
      const rootGoneResult = (): {
        title: string;
        url: string;
        text: string;
        truncated: boolean;
        error: string;
      } => ({
        title: document.title,
        url: location.href,
        text: '',
        truncated: false,
        error: `Root element ${JSON.stringify(rootSelector)} disappeared from the page while sampling (the page re-rendered or removed it). Re-run read_page to read the current page.`,
      });
      // tail 与 offset 都必须在**未截断全文**上取窗口:先截断再取窗口会让 tail 拿到中段、
      // 让 offset 取不到 12000 之后的内容,且 truncated 会被误报为 false
      // (静默丢末尾、不给续读提示)。
      const wantFull = offset > 0 || section === 'tail';
      // 显式 root 走手写单根(Readability 面向整篇文档,不能限定区域);否则语义路径优先,
      // 但语义过薄而可见语义根手写正文明显更长时(单 main 内选错推广)回退完整可见正文
      const extractOnce = async (): Promise<{ text: string; truncated: boolean; totalLength: number; sourceLength: number } | null> => {
        // 每轮(首提/过薄重试/稳定等待采样)重新建立可见性缓存
        resetVisibilitySample();
        if (rootSelector) {
          // 稳定等待的每轮都按 selector 重解析:SPA 常用同 ID 新节点替换 root,
          // 把首次命中的节点当快照会一直读游离旧节点(等不到新内容/误判稳定)。
          const rootEl = querySelectorDeep(rootSelector);
          if (!rootEl) return null;
          return extractMarkdown(section, wantFull, isHidden(rootEl) ? [] : [rootEl]);
        }
        const semantic = await extractSemanticMarkdown(wantFull);
        if (!semantic) return extractMarkdown(section, wantFull);
        const roots = contentRoots();
        if (roots.length === 0) return semantic; // 无可见语义根:保留 Readability 降噪
        const hand = extractMarkdown(section, wantFull, roots);
        return preferHandwrittenExtraction(semantic, hand) ? hand : semantic;
      };
      // 语义路径优先;门控不过/库不可用则手写兜底(含 isHidden 可见性过滤)
      let result = await extractOnce();
      if (!result) return rootGoneResult();
      if (result.text.length < SHORT_THRESHOLD) {
        await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY));
        // 必须同样传 wantFull:否则过薄重试会把全文覆盖成截断版
        result = await extractOnce();
        if (!result) return rootGoneResult();
      }
      // 有界稳定等待:文本长度连续两次采样一致才算稳定(流式输出/迟到的渲染);后台 tab 节流由 deadline 兜底
      if (waitStableMs > 0) {
        const deadline = Date.now() + waitStableMs;
        let lastLen = result.text.length;
        const needle = waitText?.trim().toLowerCase();
        while (Date.now() < deadline) {
          await new Promise((resolve) => setTimeout(resolve, 500));
          const sample = await extractOnce();
          if (!sample) return rootGoneResult();
          result = sample;
          const found = needle ? result.text.toLowerCase().includes(needle) : false;
          // 过薄(空壳/骨架)不算“稳定”:否则 length 相同会立刻跳出,waitStableMs 对前端渲染页形同虚设
          const settled = result.text.length === lastLen && !isThinText(result.text);
          if (found || settled) break;
          lastLen = result.text.length;
        }
      }
      // 窗口化统一走 textWindow(尾窗 = 从 max(0,total-limit) 起取),并回报**真实窗口起点**:
      // 上层要据此告诉模型“展示的是全文哪一段、还有多少没给”。
      const total = result.totalLength;
      if (offset > 0) {
        const w = textWindow(result.text, offset, TEXT_LIMIT);
        return {
          title: document.title,
          url: location.href,
          fingerprint: pageFingerprint(),
          text: w.text,
          truncated: w.truncated,
          totalLength: w.totalLength,
          windowStart: w.start,
          windowEnd: w.start + w.text.length,
        };
      }
      if (section === 'tail') {
        const w = textWindow(result.text, Math.max(0, total - TEXT_LIMIT), TEXT_LIMIT);
        return {
          title: document.title,
          url: location.href,
          fingerprint: pageFingerprint(),
          text: w.text,
          truncated: w.truncated,
          totalLength: w.totalLength,
          windowStart: w.start,
          windowEnd: w.start + w.text.length,
        };
      }
      // totalLength 恒回报(截断前真实长度):否则工具侧算不出“还有没有后半段”,续读提示不会出现
      return {
        title: document.title,
        url: location.href,
        fingerprint: pageFingerprint(),
        text: result.text,
        truncated: result.truncated,
        totalLength: result.totalLength,
        windowStart: 0,
        // 源结束位置取 marker-free 的 sourceLength:展示标记不得被算进续读 offset
        windowEnd: result.sourceLength,
      };
    }

    // ===== 页面元素选择模式 =====

    let pickActive = false;

    /** 元素图片信息(供 read_element 交给 vision 模型):src 用实际渲染源,currentSrc||src;rect 为视口 CSS 像素(×DPR 前) */
    function elementImagePayload(img: HTMLImageElement): {
      src: string;
      alt: string;
      naturalWidth: number;
      naturalHeight: number;
      rect: { x: number; y: number; w: number; h: number };
    } {
      const r = img.getBoundingClientRect();
      return {
        src: img.currentSrc || img.src || '',
        alt: img.alt || '',
        naturalWidth: img.naturalWidth,
        naturalHeight: img.naturalHeight,
        rect: { x: r.left, y: r.top, w: r.width, h: r.height },
      };
    }

    /** 项内真实链接(只收真实 href;无 href 的伪 link 不编造 URL;隐藏链接排除) */
    function collectLinks(root: Element): { text: string; href: string }[] {
      const out: { text: string; href: string }[] = [];
      const push = (a: Element): void => {
        const href = (a.getAttribute('href') ?? '').trim();
        if (!href || /^javascript:/i.test(href)) return;
        out.push({ text: collapseInline(inlineOf(a)) || href, href });
      };
      if (root.tagName === 'A') push(root);
      for (const a of Array.from(root.querySelectorAll('a[href]'))) {
        if (isHidden(a)) continue;
        push(a);
        if (out.length >= 20) break;
      }
      return out;
    }

    /**
     * 定位元素并返回 outerHTML(原始 HTML,字符上限 12000);不存在返回 null。
     * 双轨寻址:locator(role+name+ordinal,与动作侧同一套解析与序号口径)优先;
     * 否则 CSS selector(**穿开放 shadow root**)。
     */
    async function resolveElementPayload(target: {
      selector?: string;
      role?: string;
      name?: string;
      ordinal?: number;
    }): Promise<
      | {
          found: boolean;
          tagName: string;
          html: string;
          truncated: boolean;
          /** 可见内容渲染(复用 inline/block 助手:保留 emoji alt/链接/换行,不用 innerText) */
          text: string;
          textTruncated: boolean;
          preview: string;
          /** 元素为 IMG 或包含 IMG(取前 3 张)时的图片列表;html 之外并列返回 */
          images: ReturnType<typeof elementImagePayload>[];
          /** 页面 devicePixelRatio(截图裁剪用) */
          dpr: number;
          /** 页面状态指纹(步④) */
          fingerprint?: string;
        }
      | { error: string }
      | null
    > {
      // 单次读取采样:可见性结论只在本轮内复用,跨请求必须重判(visible→hidden→visible)
      resetVisibilitySample();
      let el: Element | null = null;
      if (typeof target.role === 'string' && target.role.trim()) {
        const libs = await loadAccessibilityLibs();
        if (!libs) return null;
        const locator = parseLocator({
          role: target.role,
          name: typeof target.name === 'string' ? target.name : '',
          ordinal: target.ordinal,
        });
        if (!locator) return null;
        const resolved = resolveLocator(enumerateInteractiveElements(libs), locator);
        // 序号越界:如实给出候选,不混入 generic "Failed to read element"
        if (resolved.status === 'out_of_range') {
          const candidates = resolved.matches
            .map((m) => `[${m.ordinal}] <${m.tagName}> ${m.preview}`)
            .join('; ');
          return {
            error: `ordinal_out_of_range: only ${resolved.matches.length} element(s) share this role and name, so the requested ordinal does not exist. Existing candidates: ${candidates}. Pass an ordinal in range, or omit ordinal for the first one.`,
          };
        }
        if (resolved.status !== 'ok') return null;
        el = resolved.hit.el;
      } else if (typeof target.selector === 'string' && target.selector.trim()) {
        el = querySelectorDeep(target.selector);
      }
      if (!el) return null;
      const rawHtml = el.outerHTML;
      const truncated = rawHtml.length > ELEMENT_HTML_LIMIT;
      // 可编辑字段:按逻辑字段文本返回(与 fill 回读同一契约),避免 text Markdown 用
      // 双换行 join 块导致空行数被放大;非编辑元素仍走 Markdown 块渲染。
      const fieldText = editingHostOf(el) ? renderFieldText(el) : null;
      const textPayload =
        fieldText === null
          ? truncateBlocks(renderRootBlocks(el), ELEMENT_TEXT_LIMIT, 'head')
          : { text: fieldText.slice(0, ELEMENT_TEXT_LIMIT), truncated: fieldText.length > ELEMENT_TEXT_LIMIT };
      const imgEls: HTMLImageElement[] =
        el.tagName === 'IMG'
          ? [el as HTMLImageElement]
          : Array.from(el.querySelectorAll('img')).slice(0, 3);
      const images = imgEls.map(elementImagePayload).filter((i) => i.src.length > 0);
      return {
        found: true,
        tagName: el.tagName.toLowerCase(),
        html: truncated ? rawHtml.slice(0, ELEMENT_HTML_LIMIT) : rawHtml,
        truncated,
        text: textPayload.text,
        textTruncated: textPayload.truncated,
        preview: elementPreview(el),
        images,
        dpr: window.devicePixelRatio || 1,
        fingerprint: pageFingerprint(),
      };
    }

    /**
     * 多元素读取(read_element all:true):selector 在**当前文档**匹配 + 既有 shadow 遍历,
     * 顺序确定(光 DOM 文档序在前,shadow 内部按遍历序),隐藏项过滤,按 itemOffset/limit 分页。
     */
    async function resolveElementListPayload(target: {
      selector: string;
      mode: 'html' | 'text';
      limit: number;
      itemOffset: number;
    }): Promise<
      | {
          found: true;
          mode: 'html' | 'text';
          items: { index: number; tagName: string; text: string; truncated: boolean; links: { text: string; href: string }[]; omittedLinks?: number }[];
          total: number;
          itemOffset: number;
          nextOffset: number | null;
          budgetTruncated: boolean;
        }
      | { error: string }
      | null
    > {
      // 单次读取采样(同单元素路径):批量枚举的可见性结论不得跨请求缓存
      resetVisibilitySample();
      if (!isValidCssSelector(target.selector)) {
        return { error: `Invalid selector ${JSON.stringify(target.selector)}: it is not a valid CSS selector.` };
      }
      const matched = querySelectorAllDeep(target.selector).filter((el) => !isHidden(el));
      const total = matched.length;
      const start = Math.min(Math.max(0, target.itemOffset), total);
      const slice = matched.slice(start, start + target.limit);
      const items = slice.map((el, i) => {
        const raw =
          target.mode === 'html'
            ? el.outerHTML
            : editingHostOf(el)
              ? renderFieldText(el)
              : renderRootBlocks(el).join('\n\n');
        const truncated = raw.length > BATCH_TEXT_ITEM_LIMIT;
        const clamped = clampBatchLinks(collectLinks(el));
        return {
          index: start + i,
          tagName: el.tagName.toLowerCase(),
          text: truncated ? raw.slice(0, BATCH_TEXT_ITEM_LIMIT) : raw,
          truncated,
          links: clamped.links,
          omittedLinks: clamped.omitted,
        };
      });
      // 预算覆盖最终序列化正文 + links + 包装/提示(与工具同一 formatter);放不下的条目由 nextOffset 接管
      const selected = selectBatchItems(items, total, start);
      return {
        found: true,
        mode: target.mode,
        items: selected.items,
        total,
        itemOffset: start,
        nextOffset: selected.nextOffset,
        budgetTruncated: selected.budgetTruncated,
      };
    }

    /** 框选结果回传给 sidepanel(无接收方时静默失败,不影响页面) */
    async function reportPick(el: Element, finder: (input: Element) => string): Promise<void> {
      try {
        await browser.runtime.sendMessage({
          type: PICK_ELEMENT_RESULT_MESSAGE,
          selector: finder(el),
          tagName: el.tagName.toLowerCase(),
          snippet: el.outerHTML.slice(0, 500),
          preview: elementPreview(el),
        });
      } catch {
        // sidepanel 未开启等:忽略
      }
    }

    /** 进入选择模式:overlay 高亮 + window capture 拦截;点击回传结果,ESC 退出 */
    async function enterPickMode(): Promise<void> {
      if (pickActive) return;
      let finder: (input: Element) => string;
      try {
        ({ finder } = await import('@medv/finder'));
      } catch {
        return; // selector 生成库加载失败:不进入选择模式
      }
      if (pickActive) return;
      pickActive = true;

      // overlay 容器与高亮框:pointer-events:none 保证不挡页面交互(elementFromPoint 也会跳过)
      const container = document.createElement('div');
      container.style.cssText =
        'position:fixed;inset:0;z-index:2147483647;pointer-events:none;';
      const box = document.createElement('div');
      box.style.cssText =
        'position:fixed;display:none;outline:2px solid #2563eb;outline-offset:0;'
        + 'border-radius:6px;background:rgba(37,99,235,0.12);pointer-events:none;';
      container.appendChild(box);
      document.documentElement.appendChild(container);

      let currentTarget: Element | null = null;

      const updateBox = () => {
        if (!currentTarget) {
          box.style.display = 'none';
          return;
        }
        const rect = currentTarget.getBoundingClientRect();
        box.style.display = 'block';
        box.style.left = `${rect.left}px`;
        box.style.top = `${rect.top}px`;
        box.style.width = `${Math.max(rect.width, 0)}px`;
        box.style.height = `${Math.max(rect.height, 0)}px`;
      };

      const cleanup = () => {
        if (!pickActive) return;
        pickActive = false;
        currentTarget = null;
        window.removeEventListener('mousemove', onMove, true);
        window.removeEventListener('mousedown', onSwallow, true);
        window.removeEventListener('mouseup', onSwallow, true);
        window.removeEventListener('click', onClick, true);
        window.removeEventListener('keydown', onKey, true);
        window.removeEventListener('scroll', updateBox, true);
        window.removeEventListener('resize', updateBox);
        container.remove();
      };

      const onMove = (e: MouseEvent) => {
        const el = document.elementFromPoint(e.clientX, e.clientY);
        currentTarget = el instanceof Element ? el : null;
        updateBox();
      };
      // 点击盲区:吞掉按下/抬起,避免页面聚焦/选区变化(click 单独处理)
      const onSwallow = (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
      };
      const onClick = (e: MouseEvent) => {
        e.preventDefault();
        e.stopPropagation();
        const el = document.elementFromPoint(e.clientX, e.clientY);
        cleanup();
        if (el instanceof Element) void reportPick(el, finder);
      };
      const onKey = (e: KeyboardEvent) => {
        if (e.key !== 'Escape') return;
        e.preventDefault();
        e.stopPropagation();
        cleanup();
      };

      // 全部挂 window capture:先于页面自身监听执行,滚动/resize 被动刷新高亮位置
      window.addEventListener('mousemove', onMove, true);
      window.addEventListener('mousedown', onSwallow, true);
      window.addEventListener('mouseup', onSwallow, true);
      window.addEventListener('click', onClick, true);
      window.addEventListener('keydown', onKey, true);
      window.addEventListener('scroll', updateBox, { capture: true, passive: true });
      window.addEventListener('resize', updateBox, { passive: true });
    }

    // ===== 可访问性树(read_page mode='tree' 的内容侧采集)=====

    /** 承载语义的叶子角色:这些角色的短文本对"读懂页面"有直接价值(价格/说明等) */
    /** 不可作为结构文本输出的标签:script/style 源码既非页面内容又会误导模型 */
    const TREE_SKIP_TEXT_TAGS = new Set([
      'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'META', 'LINK', 'TITLE', 'BASE',
    ]);

    const TREE_TEXT_ROLES = new Set([
      'paragraph', 'text', 'statictext', 'listitem', 'cell', 'heading', 'term', 'definition', 'blockquote', 'caption',
    ]);

    interface CollectedTree {
      url: string;
      title: string;
      nodes: A11yNode[];
      total: number;
      truncated: boolean;
    }

    /**
     * 采集可访问性树(扁平前序,带 depth)。
     * 穿透:开放 shadow root + **同源 iframe**;跨源 iframe 至少产出说明节点并给出 src,
     * 让模型知道"内容在那边的 frame 里",而不是静默读空。
     */
    async function collectA11yTree(rawRoot: unknown, maxNodes = 2000): Promise<CollectedTree | { error: string }> {
      const libs = await loadAccessibilityLibs();
      if (!libs) return { error: 'Failed to load the accessibility analysis library.' };
      const selector = typeof rawRoot === 'string' && rawRoot.trim() ? rawRoot.trim() : '';
      // 与 read_element 同一寻址能力:直接 document.querySelector 穿不过开放 shadow root,
      // 而树本身是穿透采集的 —— root 若只认光 DOM,等于"能读到影子里的内容却指定不了它"
      const rootEl = selector ? querySelectorDeep(selector) : document.body;
      if (!rootEl) return { error: `No element matches root selector ${JSON.stringify(selector)}.` };

      const nodes: A11yNode[] = [];
      let total = 0;
      let truncated = false;
      const STATUS_LIMIT = 32;
      // 交互节点的**名字与序号必须与动作工具完全同口径**:模型会把树里的名字/[n] 直接抄进
      // click_element/fill_element。故不按本棵树重编号(root 裁剪、预算截断、帧穿透都会改变计数),
      // 而是取动作侧同一份枚举的真实值 —— 抄下来即可命中。
      const actionByEl = new Map<Element, EnumeratedElement>();
      // 用**内部形状**的枚举器(带元素引用):collectInteractiveElements 的返回会剥掉 el(传输形状),
      // 无法据此给树节点回填真实序号
      for (const entry of enumerateInteractiveElements(libs)) actionByEl.set(entry.el, entry);

      const push = (node: A11yNode): void => {
        total += 1;
        if (nodes.length >= maxNodes) {
          truncated = true;
          return;
        }
        nodes.push(node);
      };

      const visitIframe = (el: Element, depth: number): void => {
        // 三态判定与说明文案与 search_element 共用同一份(frameInfo/frameNote)
        const info = frameInfo(el);
        const label = info.label || info.src || undefined;
        if (info.doc?.body) {
          push({ depth, role: 'iframe', name: label, note: 'same-origin frame', interactive: false });
          for (const child of Array.from(info.doc.body.children)) visit(child, depth + 1);
          return;
        }
        push({ depth, role: 'iframe', name: label, note: frameNote(info), interactive: false });
      };

      const visit = (el: Element, depth: number): void => {
        // iframe 分派在入口:原先只在遍历孩子时特判,body 直属 iframe(常见写法)会当成普通元素走过,
        // 内容既不展开也不出说明 —— 树少一整块,而动作枚举却进入帧,序号从此错位
        if (el.tagName === 'IFRAME') {
          visitIframe(el, depth);
          return;
        }
        if (total > maxNodes + STATUS_LIMIT) {
          truncated = true;
          return;
        }
        const computedRole = (effectiveRole(el, libs.getRole) || 'generic').toLowerCase();
        let name = '';
        try {
          name = libs.computeAccessibleName(el) ?? '';
        } catch {
          name = '';
        }
        name = name.replace(/\s+/g, ' ').trim();
        if (!name && (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) && el.placeholder) {
          name = el.placeholder.replace(/\s+/g, ' ').trim();
        }
        const disabled = libs.isDisabled(el);
        // 「可被动作工具寻址」= 动作枚举里有它(含 clickable 卡片)。不在此处重算候选:
        // 树与动作侧必须给出同一个名字/序号,否则模型照抄会点错元素(子集重编号的旧事故)。
        const actionHit = actionByEl.get(el);
        const interactive = Boolean(actionHit);
        const role = actionHit?.role ?? computedRole;
        const leafText = (el.textContent ?? '').replace(/\s+/g, ' ').trim();
        // 无角色的**叶子**必须保留文本:价格、标签这类内容常写在 <span class=price> 里,
        // 它们没有 role/name,若只按 TREE_TEXT_ROLES 输出,"名称与价格相邻"这条信息会整段消失。
        const isWrapperRole = role === 'generic' || role === 'none' || role === 'presentation';
        const isContentless = TREE_SKIP_TEXT_TAGS.has(el.tagName) || !isElementVisible(el);
        if (
          isWrapperRole &&
          !name &&
          !el.shadowRoot &&
          el.children.length === 0 &&
          leafText &&
          !isContentless
        ) {
          push({ depth, role: 'text', text: clipMarked(leafText, 160) });
          return;
        }
        // 语义叶子同样要过可见性/非内容标签:否则 `<p hidden>…` 会把隐藏文本当正常段落输出
        const text =
          TREE_TEXT_ROLES.has(role) && !name && leafText && !isContentless
            ? clipMarked(leafText, 160)
            : undefined;
        const href = isAnchorEl(el) ? el.getAttribute('href') ?? undefined : undefined;
        const states = a11yStates(el, disabled);
        // 隐藏的交互节点仍列出(模型需要知道页面上有它),但必须标明:照抄点它会 not_found,
        // 需先让它可见。可见性检查只对交互节点做(checkVisibility + getBoundingClientRect 不便宜)
        if (interactive && !isElementVisible(el)) states.push('hidden');
        push({
          depth,
          role,
          name: (actionHit?.name || name) || undefined,
          text,
          // id 是无名元素唯一的稳定 CSS 句柄(read_element 可照抄),过长则省略
          id: el.id && el.id.length <= 48 ? el.id : undefined,
          value: a11yValue(el),
          states,
          href,
          hint: actionHit?.hint,
          interactive,
          ordinal: actionHit?.ordinal,
        });

        if (el.shadowRoot) {
          for (const child of Array.from(el.shadowRoot.children)) visit(child, depth + 1);
        }
        for (const child of Array.from(el.children)) {
          if (child.closest(SEARCH_SKIP_SUBTREE_SELECTOR)) continue;
          visit(child, depth + 1); // iframe 由 visit 入口统一分派
        }
      };

      // body 本身是无形载体:直接从其子节点起算 depth 0,避免整棵树多一层缩进
      const startChildren = rootEl === document.body ? Array.from(rootEl.children) : [rootEl];
      for (const child of startChildren) {
        if (child.closest(SEARCH_SKIP_SUBTREE_SELECTOR)) continue;
        visit(child, 0);
      }

      return { url: location.href, title: document.title, nodes, total, truncated };
    }

    browser.runtime.onMessage.addListener((message, _sender, sendResponse) => {
      if (message?.type === PICK_ELEMENT_MESSAGE) {
        if (message.action === 'start') {
          void enterPickMode();
        } else if (
          message.action === 'resolve' &&
          (typeof message.selector === 'string' ||
            (message.locator && typeof message.locator === 'object'))
        ) {
          // 异步:locator 路径要动态导入可访问性库
          resolveElementPayload({
            selector: typeof message.selector === 'string' ? message.selector : undefined,
            role: message.locator?.role,
            name: message.locator?.name,
            ordinal: message.locator?.ordinal,
          })
            .then(sendResponse)
            .catch(() => sendResponse(null));
          return true;
        } else if (message.action === 'resolveAll' && typeof message.selector === 'string') {
          // 多元素读取(read_element all:true):selector 在当前文档 + shadow 内匹配,分页返回
          resolveElementListPayload({
            selector: message.selector,
            mode: message.mode === 'text' ? 'text' : 'html',
            limit: typeof message.limit === 'number' && message.limit > 0 ? Math.floor(message.limit) : 1,
            itemOffset: typeof message.itemOffset === 'number' && message.itemOffset > 0 ? Math.floor(message.itemOffset) : 0,
          })
            .then(sendResponse)
            .catch(() => sendResponse(null));
          return true;
        }
        return;
      }
      if (message?.type === SEARCH_ELEMENT_MESSAGE) {
        // 每次请求一个可见性采样:跨请求不得复用旧结论
        resetVisibilitySample();
        // 异步计算(动态导入 dom-accessibility-api):返回 true 保持消息通道开放
        collectInteractiveElements(message.query, message.includeHidden === true)
          .then(sendResponse)
          .catch(() => sendResponse({ error: 'Unexpected failure while collecting interactive elements.' }));
        return true;
      }
      if (message?.type === PAGE_ACTION_MESSAGE) {
        resetVisibilitySample();
        runPageAction(message)
          .then(sendResponse)
          .catch((err) => {
            // 不再把异常伪报成 not_found(那会让模型/用户按"元素不存在"去修,而实际是别的问题)
            if (import.meta.env?.DEV) console.warn('[ai-sidebar] page action failed:', err);
            sendResponse({ ok: false, url: location.href, reason: 'action_failed' });
          });
        return true;
      }
      if (message?.type !== READ_PAGE_MESSAGE) {
        // dev 可观测性:未知协议消息告警,便于排查协议漂移(生产零开销)
        if (import.meta.env?.DEV) {
          const type: unknown = message?.type;
          if (typeof type === 'string' && type.startsWith('ai-sidebar/')) {
            console.warn(`[ai-sidebar] content script 收到未知消息类型: ${type}`);
          }
        }
        return;
      }
      // 异步提取:返回 true 保持消息通道开放,完成后 sendResponse
      // 树模式:结构读取(与文本模式共用同一条 read-page 消息)
      if (message.mode === 'tree') {
        resetVisibilitySample();
        collectA11yTree(message.root).then(sendResponse);
        return true;
      }
      extractStable(
        message.section === 'tail' ? 'tail' : 'head',
        typeof message.waitStableMs === 'number' ? message.waitStableMs : 0,
        typeof message.waitText === 'string' ? message.waitText : undefined,
        typeof message.offset === 'number' && message.offset > 0 ? Math.round(message.offset) : 0,
        typeof message.root === 'string' ? message.root : undefined,
      ).then(sendResponse);
      return true;
    });
  },
});
