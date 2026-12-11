# 决策日志(用户已拍板,勿推翻)

> 由 HANDOFF.md §3 拆分而来(2026-09-11);HANDOFF 为 opencode→pi 过渡期交接文档,已删除。
> **实施细节一律以代码为准**,这里只记「为什么这么定」。新增决策追加到末尾并编号。


1. **提供商不搞预设列表**(旧的 DeepSeek/OpenRouter 预设已废弃)。多提供商管理,每个提供商独立配置。
2. 每个提供商选择接口协议 `api` 三选一,UI 命名:**OpenAI 兼容 · Chat Completions / OpenAI 兼容 · Responses / Anthropic Messages**(`openai-completions` / `openai-responses` / `anthropic-messages`);**anthropic baseUrl 按裸域名约定**(SDK 路径自带 /v1),`normalizeBaseUrl` 剥用户多填的尾部 `/v1`。
3. 支持从端点**拉取模型列表**、**测试连接**(复用拉取)、**手动添加模型**;每个模型可配参数:上下文窗口 / 最大输出 / 工具调用 / 图像识别 / 推理。
4. 模型参数用 **models.dev 自动预填**(`api.json` 免费无鉴权),不覆盖用户手填值,查不到留空。
5. **AI 请求用 `@earendil-works/pi-ai` + pi-agent-core**,不手写 SSE(曾实现过 `lib/stream.ts`/`lib/ai.ts`,均已删除)。
6. **设置页 = 全高 Drawer(vaul)覆盖在常驻聊天上**(最初为整页视图切换,2026-09 改 Drawer):点 Header 齿轮滑出(93dvh,顶部露聊天 Header 条),返回箭头/Escape/下滑把手/点遮罩四路关闭;内部五视图:提供商/搜索/权限/备份/关于(Header 内 Segmented 切换,无 Tabs 组件);添加/编辑提供商 = **ProviderDialog 弹窗**(非整页 DetailView);拉取模型 = 弹窗内联勾选导入区(非独立 FetchModelsDialog)+ 独立「同步」按钮(models.dev 补全已有模型参数)。
7. **历史会话 = Header 内 DropdownMenu**(非 Dialog);页面上下文**默认开启**,引用 chip 在 Composer 上方管理;模型/思考等级切换在 Composer 内;Composer 工具栏 `[+ ▾]` = 框选元素/引用页面统一入口;tab chip 带元素 DropdownMenu。
8. **UI 禁用紫色/violet,一律 shadcn 默认中性样式**;严禁自定义组件/样式/变体(button.tsx 曾被加 xs/icon-xs,已重置;`components/ui/` 必须保持官方原样)。
9. **UI 设计变更先与用户确认设计再实现**(§5 保留早期设计稿仅作历史参考,实际实现以代码为准)。
10. **agent 编排用 pi-agent-core**(`Agent` + `streamSimple`),页面操作工具自研(AgentTool);三期规格 v2 = ARIA 定位与页面动作原语(见 §8.4),chrome.debugger 仅条件触发、不排期。
11. 聊天页功能基线(回归清单,不可丢):流式输出、停止按钮(取消保留已生成部分)、Enter 发送/Shift+Enter 换行/IME 组合词不误发、历史会话切换/删除/新建、消息复制、自动滚动(用户上翻不打断)、错误/取消的 UI 呈现、工具调用卡片、思考折叠区、token 脚注、会话草稿。
12. **引用架构定稿 = `<page-refs>` 块**:引用元数据发送时序列化进 user 消息 content,此后永不改变;无 refSnapshot 字段、无 convertToLlm、system prompt 不注入引用目录(只放协议常量规则);`ChatMessage` 回归纯 pi 联合,零自定义字段。
13. **会话草稿**:`Session.draft { input, refTabs, pickedElements }` 随会话持久化(IndexedDB 防抖落盘);当前页以「动态芯片」自动引用(随焦点更新、透明可移除——决策 26);空会话离开即回收;发送即清空草稿。
14. **工具安全边界 = tab 级白名单**(tabId ∈ 草稿引用 ∪ 历史 `<page-refs>` 块);selector 不设白名单(框选元素是提示,AI 可在引用页内自行探索);vision 门控:`model.input` 含 image 才产 ImageContent 块;工具中文文案单一来源 `TOOL_LABELS`(读取网页内容/读取页面元素)。
15. **工具命名规范 = `<动词>_<域词>`**:动词集 {read, search, fetch, click, fill, scroll, screenshot, execute, ask, open} × 域词集 {page, element, url, web, js, user, time},新工具只许集合内组合(`extract_page` 已改名 `read_page`;`TOOL_LABELS` 保留旧 key extract_page 兼容历史会话 ToolCallCard)。协议字符串已随名同步(`ai-sidebar/read-page` 等,常量单一来源 lib/types.ts,content.ts 只 import 纯常量)。
16. **模型可见文本一律英文**(Model-facing text):工具 description/参数 description、返回模板与截断标注、错误分支文本、非 vision 图片描述、system prompt 全文;UI 显示文案保持中文(TOOL_LABELS 中文值、ToolCallCard 等),以后收敛 i18n。
17. **工具门控契约 = `lib/gate.ts`**:`GateRequest`(confirm 弹卡 / ask 提问)+ `setGateHandler`(App 注册 UI 处理器;**未注册时门控请求快速 deny/cancelled,安全默认**)、`flushPendingGates`(停止/中止生成时冲销 pending)、`requestGate`(handler 抛异常按 deny);`createGatedTool(tool, summary, detail?, detailFromArgs?)` 为 confirm 路径包装,detail 支持按调用参数动态生成(`detailFromArgs(args): string`,空串回退静态 detail,execute_js 用它预览待执行代码),denied 返回英文 "User denied permission to run this tool."(正常 tool result,模型可继续);ask_user 走 ask 路径,挂起阻塞工具循环属预期(无超时)。
18. **execute_js = userScripts.execute 主路线 + scripting MAIN world 兜底**(`lib/pageScripting.ts`):Chrome 135+ 才有 `chrome.userScripts.execute`(manifest 已设 `minimum_chrome_version: "135"`);Chrome 138+ 需用户在扩展详情页开启 **Allow User Scripts**(未开时命名空间缺失或 getScripts() throw);userScripts 不可用时降级 `scripting.executeScript` MAIN world(func 包装 eval,严格 CSP 站点会失败),降级在返回文本里注明、全链失败返回可行动英文错误文本;结果 JSON.stringify 后截断 8000 字符;一切错误转英文文本不 throw。
19. **元素引用 = 单一表示 `<picked-element …/>` 块**(标记协议 [element:N]/[元素:N] 已废除):块在消息文本内**原位**承载引用,草稿/存储/LLM 三处同串零转换;块属性 = elementId(1 起单调递增,随草稿持久化)+ tabId/selector/tagName/label(内容预览截断 ~24 视觉单位,`lib/elementLabel.ts`);LLM 请求副本仅把 refs 块剥 elements 留 tabs(`agent.ts toLlmMessage`);兼容层已删——normalizePickedElements/旧双正则/旧草稿转换全移除,**旧格式元素丢弃、旧标记按裸文本显示**(dev 阶段未发布,数据可弃;发布前如需兼容再补)。
20. **websearch 十源 + fetch_url**:源集 = duckduckgo/searxng(免费)/brave/tavily/bocha/serper/exa/zhipu/metaso(API Key)/bing(无 Key HTML 抓取,稳定性不保证),设置页"搜索"页签配置,`search_web` 仅在源可用时注册(守卫单一来源 `isWebSearchConfigured`);统一结果形状 `{title,url,snippet}[]`,错误前缀 `search_failed:`/`not_configured:`;`fetch_url` = sidepanel 直连 GET + Readability 提取(与 content.ts 同库),**私有/内网地址拒绝且重定向复检**(防提示注入探测内网),2MB/12000 字上限,错误前缀 `fetch_failed:`/`http_error:`/`not_html:`/`too_large:`/`extract_failed:`。
21. **search_element 寻址 = 默认 focused tab,tabId 可选,不设 tab 白名单**(2026-09,三期步①):自动化任务可能不给引用,静默读的暴露面仅交互元素名(role+可访问名称+状态),可接受;read_page/read_element 的 tab 级白名单不变;发现层自此确立 focused tab 默认,步② click/fill 寻址延续此拍板。
22. **步②会话级 grant = 工具+tab 粒度,生命周期 = 侧边栏面板**(2026-09,三期步②):切对话/新建对话不清除,关面板即失效;确认卡文案「暂时允许对当前页执行…/关面板后恢复询问」+勾选后「允许并记住」;gate.ts 模块级 grantedScopes 短路(命中直接 approved 不弹卡,应答带 grant 记录);execute_js 永不可 grant。
23. **动作遮挡 = fallback 直接在元素上派发事件序列并注明**(2026-09,三期步②):scrollIntoView 居中重试仍被遮挡时不中断动作链,结果注记被何元素遮挡;untrusted 合成事件,chrome.debugger 特权层已启用(仅滚动兜底,见决策 28)。
24. **search_element query 支持单串或数组 OR**(2026-09):role/可访问名称大小写不敏感子串,任一命中即保留,过滤先于 80 条预算;截断注记引导用 query;定位/验证元素优先用 search_element 而非 execute_js(描述双向引导)。
25. **权限架构 = 全部随安装授予,无运行时授权流程**(2026-09,步③;曾实施 optional_host_permissions+request/remove 后回退——content_scripts 关联 origins 本就随安装授予,运行时授权只门槛截图且安装警告无差异):host **`<all_urls>`** 为 screenshot_page(captureVisibleTab)硬要求;设置「权限」页签 = 透明说明(网页访问/6 项安装权限用途 + userScripts 开关状态检测与直达详情页引导——Chrome 无 API 可代开)。
26. **引用组 = 随焦点切换的工作集**(2026-09,取代隐式注意力注入与累积式自动芯片;借鉴 Gemini 标签页组模型适配 agent):每个 tab 记住其所属引用组快照(refTabs+pickedElements,面板生命周期);焦点切换即恢复该 tab 所属组;**未分组页 = 隐式「当前页」芯片自动跟随焦点**(单例,切页即更新);用户手动添加引用才固定为一组(加/删引用即改当前组并同步组内成员);refs 块 focused 标记发送时刻活动 tab;总开关关闭冻结切换。
27. **agent 开启 tab 的运行时注册表**(2026-09,③⑤):open_page 开出的 tabId 注册进 agentOpenedTabs(面板生命周期,内存态);read_page/read_element/execute_js 的白名单 = 草稿引用 ∪ 历史 refs 块 ∪ 本注册表三源合并;tab 关闭残留条目无害(读 closed tab 走可行动错误文本)。
28. **统一删除确认 = AlertDialog**(2026-09):会话(header 下拉)与提供商(设置卡)删除一律弹 AlertDialog 二次确认(目标名 + 不可撤销警示 + destructive 按钮);引用芯片 X(低风险)与 close_page 工具(已是 gate 卡)不变。
29. **userScripts 强引导**(2026-09):面板启动 + focus/visibilitychange/1.5s 轮询检测 isUserScriptsAvailable(),未开启弹强引导 AlertDialog(Esc/遮罩拦截,主按钮直达详情页,开启后自动闭环);「暂时跳过」仅本次面板会话;execute_js 的 scripting 兜底保留(AI 能力不倒退);权限页签文案如实标注「面板启动时会引导开启;未开启时自动降级执行」。
30. **模型分工卡 + per-role 思考档**(2026-09):设置提供商视图顶部「模型分工」卡三行(对话/标题生成/快捷指令生成),每行 = 模型 Select + 思考 Select 并排;辅助模型 null = 跟随对话模型(resolveAuxModel,引用失效同样回退);titleThinking/quickPromptThinking 独立配置(旧共享 auxThinking 由 sanitize 迁移);对话模型思考框与输入框选择器同字段双向同步,选项按模型能力过滤;下拉按提供商 SelectGroup 分组。
31. **全局语言偏好**(2026-09):`Settings.language`(BCP-47,null = 自动→浏览器语言)注入 system prompt/标题/快捷指令生成三处;用户消息明确要求其它语言时以用户为准;12 语言白名单(lib/language.ts)。
32. **新会话快捷指令 = 辅助模型动态生成**(2026-09):空会话按聚焦页 title/url 生成 4 条(JSON 输出 + 形状校验),失败静默回退静态四条(lib/quickPrompts FALLBACK_PROMPTS);同 URL 内存缓存(空态期间),「换一批」绕过;聚焦 tab 导航/切换自动重生成;非 http(s) 页( chrome://、新标签页)整区块隐藏;无任何可用模型不生成。
33. **会话导出 = Markdown**(2026-09):历史行 hover 下载(lib/sessionExport);正文平铺,思考/工具调用收 <details> 折叠,引用页面聚合清单,picked-element 转可读行,工具结果截 1500 字,assistant 消息标注 provider/model;consumed 集合去重(结果不双渲染)。
34. **动作可靠性三件套**(2026-09,导出反馈驱动):①click_element 结果带 tab 变化报告(动作前后快照对比:新开 tab/焦点切换,附可读化路径);②open_page 同 URL 复用(hash 不敏感:激活现存 tab + 注册可读,确认卡标「复用」,不再开重复页);③隐藏 tab 的 rAF 完全暂停(不是节流)曾致 settle 永久挂死——content 侧 settle 尾帧与 visibilitychange 竞速短路 + sidepanel 8s 看门狗降级成功(动作已派发一次绝不重发;reject+URL 变化 = 导航守卫,不在新页面重跑动作)。
35. **CDP 特权层 = 滚动可信输入兜底**(2026-09,`lib/cdp.ts`):scroll_page 的 JS 链(主滚动/容器探测/合成 wheel)全部无位移时才 attach chrome.debugger,`Input.dispatchMouseEvent(mouseWheel)` 派发可信滚轮(同时驱动原生滚动与滚动劫持监听,Playwright 底层同机制);**白名单仅此一个 CDP 方法**;按需 attach + 60s 闲置自动 detach,不留常驻附加;attach 失败(浏览器内页/DevTools 占用)静默回退并注明;`debugger` 权限随安装授予,权限页签文案已注明。
36. **会话运行时直接采用 pi-agent-core 的 Agent**(2026-09,拍板;取代自研 SessionRuntime):调查确认 `@earendil-works/pi-agent-core` 的 `Agent` 本身就是会话运行时——`state{systemPrompt,model,thinkingLevel,tools,messages,isStreaming,streamingMessage,pendingToolCalls,errorMessage}` + `prompt()/continue()/steer()/followUp()/clearSteeringQueue()/clearFollowUpQueue()/hasQueuedMessages()/steeringMode/followUpMode/abort()/signal/waitForIdle()/subscribe()/reset()` + `convertToLlm`/`transformContext`/`sessionId`/`toolExecution` 选项。pi-coding-agent 的 AgentSession 只是在其上加持久化/扩展/压缩/重试。**迁移计划**(分步可提交):①`lib/agent.ts` 会话 Agent 工厂(✅ 已完成 2026-09 `db6db42`:`buildAgentInputs` + `ensureSessionAgent` 每会话一实例、复用轮刷新 streamFunction/tools/systemPrompt/model;`runAgentTurn` 对外签名不变、仍以调用方 history 覆盖 `state.messages`——行为等价于重建;`disposeSessionAgent` 接入会话删除)→ ②**Agent 自持转录**(✅ 已完成 2026-09 `98f685b`:`ensureSessionAgent` 存**原始转录** + `convertToLlm: toLlmMessage` 请求时展开;`RunAgentOptions.history` 可选(提供=覆盖:首次初始化/编辑重发截断/恢复导入;省略=用 Agent 自持),`hasSessionAgent()` 供调用方判定;压缩改 `transformContext` 裁剪(非破坏,不动转录)+ 压缩后 `disposeSessionAgent` 下次以最新 store 重建;finalize 直接落 `result.messages`;工具白名单 = Agent 转录 ∪ 当前草稿 refs ∪ openedTabs;恢复/导入 `disposeAllSessionAgents/disposeAllRuntimes`、空会话回收同步释放)→ ③队列改用 `agent.followUp/steer`(**✅ 已完成 2026-09**:入队即 `agent.followUp`(构造完整 user 消息含 refs 块)、store 仅存展示镜像(按对象身份在 message_end 移除)、空闲窗口 `continueAgentTurn` 消费、stop→`clearAllQueues`、followUpMode 显式 one-at-a-time;前置 2026-09:continue 泵 + newMessages 累加 `58558fb`、每轮工具重建 `prepareNextTurn` `5a106a4`、31 测试;核实限制:prepareNextTurn 在 followUp 注入**之前**调用(agent-loop.js:90 vs :112)→ queued 消息的 refs 白名单滞后一轮,tabs 由入队保留的草稿 refTabs 兜底、**elements 需入队时预聚合**;**剩余**:生产入队改 followUp、UI 只读镜像、逐条删除受控适配、stop→clearAllQueues、followUpMode 显式 one-at-a-time;pi 语义:steer = 当前 assistant turn 结束后注入、**不等于 abort**,停止按钮仍是显式 abort)→ ④**精简 `lib/sessionRuntime.ts`**(✅ 已完成 2026-09):实测**不能整体删除**——它是 React 的 UI 投影层(Agent 事件 → 可渲染快照,经 sink 同步 store.runs)+ 同步发送锁 + turn 所有权守卫;Agent 只提供事件流与 state(上游 TUI 直消费事件,无 React 快照层)。已删除的是**队列骨架死代码**(followUp/steer/shiftPending/pendingMessageCount/clearPending——队列归 Agent 原生持有)。**收益**:删掉流式循环/事件桥接/节流/in-flight/所有权守卫等自研代码,行为与 pi 一致。
37. **sidebar 不需要回溯/分支/fork;JSONL 保留线性 id/parentId**(2026-09,目标 mttk9xo5 论证;用户已拍板采纳):pi-coding-agent 的 `/tree`(树形回溯并分支)、`/fork`(从历史消息建新会话)、`/clone`(复制活动分支)面向**探索式编码工作流**;sidebar 是“随手问/页面辅助”场景——①「改了再问」高频需求已由**编辑重发**(截断该消息之后+重发,丢弃旧分支)覆盖;②「另起话题」由**新建会话**覆盖;③「保留两条分支做对比」无对应 sidebar 工作流;④ JSONL 会话记录仍保留 `id/parentId` **线性**结构——与 pi 格式一致、零交互成本、未来若要分支数据已就绪(编辑重发后 parentId 重连即可)。**边界**:不做分支/fork/clone 的 UI 与交互(目标 Out scope)。
38. **开发阶段零旧版兼容**(2026-09,用户拍板「所有东西不做任何旧版兼容,直接重构」;**该拍板推翻了目标 mttk9xo5 原成功标准中「旧 IndexedDB 数据自动迁移、零丢失、迁移前后逐一比对」一项**——迁移链不再存在,比对证据无从谈起,旧会话数据按用户决定直接丢弃):删除全部旧格式迁移链——`local:sessions` 旧 key 步骤、对象 store→v2 迁移、格式 flag、`migrateAllSessions`/`migrateSessionToJsonl`、sanitize 的旧扁平消息/refSnapshot/共享 auxThinking 分支。会话存储 = 全新 IndexedDB 库 `ai-sidebar-sessions` v1 单 store(JSONL 行);`sanitizeSessions` 只保留防御清洗(非法形状丢弃、pi 形状透传);WebDAV bundle 仍 `Session[]` 形状天然兼容。**代价如实**:旧会话数据不带过来(开发阶段可接受,回归用新数据)。
39. **压缩预算随窗口自适应**(2026-09,回归发现 8k 模型压缩永报 Nothing to compact):固定 keepRecentTokens=12000 在小窗口下切点永远落在首条(可压缩前缀恒空)。`runCompact` 改:保留预算 = min(12000, 窗口×15%) 下限 2000;摘要输入序列化截断至窗口 45%(头部截+显式标注);生成上限加窗口 35% 约束。pi 固定值假设大窗口,BYOK 小模型必须本地化(语义不变:历史太小不值得压缩仍报 Nothing to compact)。
40. **聊天视觉改版**(2026-09,用户验收驱动,全走官方语义):①AI 回复**去气泡平铺**(官方 `MessageContent`,主流 agent 形态;错误气泡 destructive 保留);②**头像行在内容上方**(垂直布局;官方 `self-end` 与 Nova `-translate-y-8` 是水平布局残留,消费处 className `self-start min-w-6` 经 tailwind-merge 去重覆盖);③用户气泡 `Bubble variant="secondary"`(亮浅灰/暗深灰;内嵌 chip 前景层级换算为 foreground 系);④**亮色 `--primary` 调柔** oklch 0.205→0.4(主题层,所有 default 按钮同步变中灰;暗色不动——官方 primary 翻转在亮色聊天面过硬);⑤**代码块换 shiki**(VS Code 引擎,github-light/github-dark 双主题 `--shiki-*` 变量跟随 `.dark`;`lib/shiki.ts` 模块级懒初始化 + 同步访问 + 就绪订阅重渲染,未就绪/未知语言降级纯文本;`--code-background` 补亮色浅灰值;产物 12.5MB 全懒加载 chunk 主包不变);⑥**composer 四层堆叠**(自上而下:推荐 chips 轻量文本 → 队列卡 → 引用栏 → 输入框;卡片族同构 `rounded-t-lg border-b-0 bg-muted/40`+官方 Badge 列表行,下层 `-mt-2` 压上层、z 0/10/20,输入框位置永不动;引用卡半透明叠压发黑 → `color-mix` 实色等效修)。设置页:新增**外观 tab**(`Settings.appearance` system/light/dark,theme.ts 双轨 + settingsSlice 全链路应用)、**删权限 tab**(视图文件删,lib/permissions.ts 留引导弹窗用)、**Toast z-60**(style.css 覆盖,浮于全高 Drawer)。队列卡折叠与引用栏同构(默认收起,grid-rows 动画,composer.expandQueue/collapseQueue 双语 key)。

41. **工具面可靠性批次**(2026-09,依据用户导出的真实对话记录逐条坐实):①**`activate_page`/`close_page` 从未接线**(`a8b2bda` 只加了文件与 pageContext 支持、提交里没有注册表;全历史 `git log -S` 零引用)→ agent 实际没有关/切标签页的能力,真机表现=自己开的重复页关不掉、只能请用户 Ctrl+W、后台标签永远截不到图;两者接入动作组,并新增 `tests/tool-registry.test.ts` 断言文档宣称的工具面全部在册(回退接线该测试会打印真实工具面并失败);②**`read_page` 过薄自动重试**(前端渲染页首次常只剩骨架:模型当时自己睡 8 秒再读)→ 工具层有界重试 1.2s/2.5s 并注明;`waitStableMs/waitText` 仍在,描述同步改写;③**长文可续读**(12000 字符截断此前是死路,真机=“公式处截断、附录没读到”)→ content 侧接受 `offset` 并回报 `totalLength`,截断时工具给出可直接照用的下一次调用;窗口算法与文案在 `lib/pageTextWindow.ts`(纯函数,单测);④**后台标签截图走 CDP**(`captureVisibleTab` 只能截活动标签,旧实现靠“静默激活”绕开=抢用户前台)→ 非活动标签改走 CDP `Page.captureScreenshot`(只读命令,不抢焦点),debugger 不可用时才降级激活;CDP 白名单收敛为单一导出常量 `CDP_ALLOWED_METHODS`;⑤**click 开出的新标签页登记为 agent-opened**(此前只有 `open_page` 登记 → 模型点搜索结果链接开出的页**自己既读不了也关不掉**)→ `describeTabChanges` 返回 `{note, openedTabIds}` 并顺带登记(close_page 仍需确认卡,安全边界不变);⑥`fetch_url` 描述明示“纯 GET:JS 渲染页基本取不到,请改走 open_page + read_page”。**注**:content.ts 协议新增 `offset` 字段,生效需完整重启 dev + 刷新页面。

42. **流式渲染性能**(2026-09,用户报「AI 回复时 UI 全卡、帧率下降,不回复时正常」):三个成本叠在热路径上——①`MessageItem` 内 `useSmoothText` 是 **rAF ~60fps** 逐字揭示循环 → 每帧用新文本重解析整棵 markdown;②`highlightToHtml` **零缓存** → 每个代码块每帧重新 shiki 分词(对块长度 O(n²));③`MessageItem` **未 memo** 而 store 流式期每 50ms flush 一次 → 列表每条消息全量重渲染(每条还急切跑 `messageText()`)。另有 `App` 的 `onEditResend` 是内联箭头函数 → 即便加 memo 也会被击穿。**修法**:`memo(MessageItem)`;App 用 latest-ref 包裹 edit-resend(身份永久稳定、无失效风险);shiki 结果 **300 条 FIFO 缓存** + `shikiStats` 计数;**逐字揭示期间不做高亮**(`MarkdownView highlight` 开关),回复定型时一次性着色——**取舍**:代码块在流式期间显示为纯文本,回复结束才上色(若用户更看重边说边着色,可改回只靠缓存兜)。**验证手段**:DEV 每 2s 打印 `[perf] 流式 2s 压力 {items, rendersIn2s, shikiCalls, shikiHits, shikiMs}`,预期 `rendersIn2s` 只随单个 live 项走、揭示期 `shikiCalls≈0`。

43. **官方 questionnaire 的 44px 触控尺寸撑爆 ask_user 卡**(2026-09,用户报「提问面板被拉长、控件都变高」):官方 `components/ui/questionnaire.tsx`(`f8067c7` 引入)在 Choice/Input/Actions/Skip/Submit **5 处写死 `min-h-11`**(移动端触控规范),部分配 `sm:min-h-0` 但 **Tailwind `sm`=640px、侧边栏仅 320-400px → 永不生效**;调用处传的 `h-6.5`(26px)在盒模型里**被 min-height 压过** → 控件全变 44px。另 `.cn-questionnaire-title` 在“标题无 description 兄弟节点”时注入 `mb-4`(本场景恒成立),叠加 item `gap-4` → 标题下 32px 空白。**修法**(只在使用处 `ApprovalSection.tsx`,官方组件零改动):`min-h-0` 恢复 26-30px、标题 `!mb-0` + `max-h-24 overflow-y-auto` 限高内滚、间距收 10px 与 confirm 卡一致;confirm 卡长摘要同样限高防拉伸。**教训**:`min-h-*`/`sm:` 这类组件内建约束在窄侧边栏里必须在使用处显式解除——`sm:` 前缀在此尺寸下等于“永不生效”。

44. **AI 可自由调用所有工具 = close_page 不按来源硬拒绝**(2026-09-11,用户拍板修正设计):
`close_page` 曾实现为“安全边界:仅关闭 agent 自己开的 tab,用户手动打开的标签页拒绝关闭”(源自 close-page 初版注释与决策 28 的“已是 gate 卡”),并在真机测试(H1)中表现为**直接拒绝**;用户明确:这不是他要的设计——**本意是 AI 可以自由调用所有工具**。
**改法**:移除按 tab 来源的前置拒绝(以及为此引入的 `agentCreatedTabs` 集合,撤销 `ecefdf8` 的该部分);护栏回到**确认卡本身**——模型可对任意标签页发起关闭请求,用户在卡上逐次审批,卡面展示标签页标题+URL(知情同意而非盲批);未批准一律不关(`close_page` 的“谎报成功”修复保留)。
**边界仍在**:①`close_page`/`click`/`fill` 等 confirm 型工具一律弹卡,不存在静默执行;②`read_page` 等读工具的**可读白名单**(决策 27)不变,未引用/未打开的页面仍不可读。

45. **i18n 收敛收口**(2026-09,发布前最后一项):原先仅剩的硬编码中文 UI 文案(19 文件)全部入 locale,新增 **91 键 × 2 语言**(zh 362 = en 362,零孤儿键、占位符全一致),命名空间:`exportFile`/`permissions`/`reasoning`/`pick`/`quickPrompts`/`errors`/`apiType`/`sessionTitle` + 扩展 `slash`。
**关键约束(改法由此决定)**:`lib/types.ts`、`lib/pageTextWindow.ts` **被 content script 引用,绝不能引 `#i18n`** → 思考档位文案保留兜底表 + 新增 sidepanel 侧解析器 `lib/reasoningLabels.ts`(范式同 `toolLabels.ts`,含未知档位原样返回);**消费处必须全量切换**(复审抓到设置页模型分工卡仍在直接读兜底表,已修)。
**有意保留**:DEV 诊断日志(`[perf]`/`[p0:run]`/`[flush]`)、`lib/language.ts` 的原生语言名、全部中文注释、全部模型可见英文文案。剩余中文**字面量 32 处**,逐类有据(兜底表 14 / DEV 日志 10 / 语言名 3 / 历史标题兼容 1 / 扫描器误报 4)。
**顺带修掉两个耦合 bug**:①首条消息判定用字面量比持久化标题 + 忽略历史默认标题(换语言后自动命名失效)→ 改为 i18n 来源 ∪ `'新会话'` 兼容集;②`createSession('新会话')` ×3 绕过 i18n 默认值 → 改 `createSession()`。
46. **开源许可 = MIT;扩展回退语言改 en**(2026-09,用户拍板):①补 `LICENSE`(MIT,© 2026 Yueby)+ `package.json` 的 `license` 字段——此前公开仓库无 LICENSE 文件,法律上默认保留所有权利,与「开源」表述冲突;②`wxt.config.ts` 的 `manifest.default_locale` 由 `zh_CN` 改为 **`en`**:它只决定**匹配不上浏览器语言时的回退**,中文用户仍由浏览器语言命中 `zh_CN`;国际商店场景下英文回退更合适。改动前已核对 en 与 zh_CN 键集完全一致(产物 `_locales/*/messages.json` 488=488),避免回退语言缺键。
47. **会话级 grant 覆盖全部页面动作工具;`execute_js` 明确排除**(2026-09,用户拍板):用户要求"这种工具都可以让用户选择记住允许,不必每次都点"。审计结果——`click_element`/`fill_element`/`screenshot_page` 早已按 `工具@tabId` 粒度可记住,`open_page` 为 `open_page@*`,**唯 `close_page` 漏了 `grantable`/`grantScope`**(已补,粒度取 `close_page@*`:按 tab 授权对"关页"无意义,同一 tab 很少关两次)。`execute_js` 走的是不支持 grant 的 `createGatedTool` 封装:**用户明确选择保持每次确认**(卡上预览待执行代码),不做会话级豁免。
**grant 生命周期不变**(决策 22):模块级 Set,存活于侧边栏 JS 上下文,面板关闭即整体失效。
48. **网页引用开关 = 会话级(草稿字段),不再全局**(2026-09,用户拍板):"总开关是关闭当前会话的,我开新会话为什么会有影响?我们做的所有引用操作都是会话级的"。原实现把 `includePageContext` 存在 Settings(`chrome.storage.local`,全局),而引用本身就是会话级的(引用组、框选元素都在 `SessionDraft`):在某个会话里删掉最后一个引用芯片即把**全局**开关置 false 落盘 → 新会话也不再自动引用当前页,且全应用没有任何 UI 能把它重新打开(单向陷阱)。
现改为 `SessionDraft.pageContextEnabled?: boolean`(缺省 = 开;仅显式 `false` 表示**本会话**已关闭):
  - 读取:App 引用栏门槛、`useChatTurn` 的引用组装、`usePageContextRefs` 的焦点跟随与初同步,一律按**活跃会话草稿**的标志判定;
  - 写入:删掉最后一个引用 → 关本会话;添加引用 / 框选元素 → 开本会话(与引用同一次 `patchActiveDraft`,原子,失败分支随之取消);
  - `Settings.includePageContext` 降级为新会话默认值,仍校正为 `true` 以清除旧版残留的 false;
  - 组记忆 effect 不再因开关而 `clear()`(那是给全局开关写的);组记忆是面板级的,按 tab 生命周期自维护(显式移除单个 tab、tab 关闭)。
49. **引用组记忆按会话分桶(决策 48 的必然延伸)**(2026-09,用户实测复现):引用组记忆原先是**面板级单 map**(仅按 tabId 索引),而引用是会话级的 —— 于是「某会话的引用集」会被记到「当前 tab」名下,新会话入住同一 tab 时把它当成自己的组恢复。实测表现(用户原话):"从引用 A 的旧会话点新建对话,新会话自动引用的仍是 A 而不是当前页 B;切到 C 会引用 C,切回 B 又变回 A;之后在 C 打开旧会话再新建对话,C 也变成 A 的引用"。
现改为 `Map<sessionId, Map<tabId, RefGroupSnapshot>>`:`groupsOf(sessionId)` 取桶,读取/写入/显式移除/tab 关闭清理全部落在**本会话**桶内。桶生命周期 = 面板存活期(被删会话留下的空桶随面板关闭消失)。
50. **初同步只服务"全新会话" + 焦点切换钉住会话**(2026-09,用户实测):
  - 初同步(把当前焦点页纳入引用)原先只判断"草稿为空",于是**有历史的旧对话**在草稿为空时被切到,
    也会被塞进"当前页"——用户看到的是"切到旧对话,它引用了新对话的 tab"。现增加 `current.messages.length > 0 → return`:
    自动入住只属于全新会话;旧对话保留自己的引用集(用户主动添加或切 tab 跟随仍照旧)。
  - `switchRefGroup` 原先在 **await 之后**才解析"当前会话",若期间发生会话切换,这次焦点切换会写进**另一个会话**的草稿。
    现于入口处记下 `sessionIdAtCall`,await 后校验 `current?.id === sessionIdAtCall` 才写入,否则作废(由新会话自己的路径接管)。
51. **网页引用决策下沉为纯函数 + 回归测试**(2026-09,code review):引用规则(组记忆分桶/焦点切换/初同步资格/草稿改写)原先全部长在 `usePageContextRefs` 的 effect/async 里,node 测不到,导致同类缺陷连续多轮靠真机实测收敛。现抽到 `lib/refGroups.ts`(零浏览器依赖、零 `#i18n`,仅类型导入),hook 只做编排;`tests/ref-groups.test.ts` 10 条覆盖上述规则与历史回归场景(含"同名 tab 在不同会话互不影响")。**验收方式**:把已修缺陷注入回去,对应测试必须失败(已实测)。
  同轮独立复核发现的 6 处缺陷亦已修:①发送后重建草稿丢掉会话开关(P1)②焦点监听器 add/remove 函数引用不一致导致订阅叠加、旧闭包绕过本会话关闭(P1)③组记忆归属 ref 未带会话(P1)④框选归属在 `startPickElement` 之后才捕获(P1)⑤多窗口焦点查询未钉世代(P1)⑥历史引用的图标会跟随同名 tab 的后续导航(P2)。
52. **技能功能 = Agent Skills 标准的子集,按"无文件系统"路径实现**(2026-09,用户拍板):
  - **依据**:agentskills.io 客户端集成指南明写"没有文件读取能力时,用**专用工具**或直接注入提示词",且"有专用激活工具的实现在提取 name/description 后**剥掉 frontmatter 只返回正文**"——侧边栏没有文件系统,走的正是这条路。
  - **渐进披露三层**:①catalog(name+description,常驻 system prompt)②正文(激活时)③资源(按需)。**我们只做前两层**(用户拍板:技能只支持正文,不带 scripts/references/assets——那些在浏览器里也无法执行)。
  - **存储**:`chrome.storage.local` 的 `skills` 键(与 Settings 分开:正文可能较大);字段 `{id,name,description,content,source,enabled,createdAt,disableModelInvocation?}`。内置三技能(memory/skill-creator/skill-installer)`source:'builtin'`,可禁用不可删。
  - **注入**:`buildSystemPrompt` 加 `<available_skills>` 层(仅 enabled 且非 disableModelInvocation);无技能时该层整体省略,零 token 成本。
  - **激活**:专用工具 `read_skill({name})`(safe),返回 `<skill_content name="…">正文</skill_content>`;同会话已加载过则告知而非重复注入。工具命名扩容:域词 +`skill`,动词 +`save`(`save_skill` 供创作/安装,confirm 门控且**永不进 grant**)。
  - **压缩豁免**(标准专门点名,我们有压缩所以必须做):含 `<skill_content` 的消息**不得被摘要扫走**,由压缩切点逻辑保证。
  - **安全**:技能 = 纯指令,不引入可执行脚本;技能要求模型用动作工具时**照走既有确认卡/grant**(技能不能提权);`allowed-tools` 实验字段暂不映射为权限。
  - **与「规则」的分工**:规则(四期步①)= 常驻注入;技能 = catalog + 按需加载,两者都进 `buildSystemPrompt`。


53. **技能功能的两轮复核结论(策略性取舍)**(2026-09,code review):复核(自查 4 条 + 独立 12 条)共 16 条已全修;其中三条是**策略**而非缺陷,记此备查:
  - **命名双策略**:用户手写/编辑严格校验(必须合规);**外部导入宽松**(按标准规范化:小写、非字母数字转 `-`、去首尾与连续连字符、截 64),并在结果里说明被规范化的原名 —— 否则真实世界的技能文件(如 `PDF_Processing`)会「预览通过、安装被拒」,自相矛盾。
  - **`read_skill` 去重按内容指纹**(长度 + 头尾片段),不是布尔:技能在会话中途被编辑后旧指令已过时,必须重新注入当前版本;转录被替换/截断时用 `clearLoadedSkills(sessionId)` 整体清空。
  - **`listSkills()` 读永不写盘**:内置技能合并只在内存生效(每次读重新合并),由下一次变更统一落盘 —— 读路径写盘会绕过写队列,实测能把并发保存的两条技能一起抹掉。
  另记一条**已接受的固有竞态**:两个浏览器窗口各自持有模块级写队列而互不知情,`chrome.storage` 又无 CAS,故跨窗口并发编辑仍是「后写者胜」;已在 `listSkills()` 注释写明,不做跨上下文锁。

54. **操作审批模式随聊天会话持久化**(用户确认):`Session.approvalMode` 为 `ask`/`full`，缺省及非法值按 `ask`；新会话请求确认。同一会话重开、备份导入和 WebDAV 恢复均保留合法模式。Composer 使用官方菜单与升档确认框，说明放 tooltip，完全访问状态持续可见。
  - `ask` 沿用工具审批；`execute_js`、`save_skill` 每次确认且不产生临时 grant。`full` 自动批准全部 confirm，包含这两个工具；`ask_user` 仍等待用户回答。浏览器权限、目标范围、参数校验和停止信号不受豁免。
  - 临时 grant 按聊天会话隔离，关闭面板失效；模式本身持久化。模式切换清该会话 grant 并撤销旧 confirm 请求与执行票据，不影响其它会话或 ask 提问。每张审批卡以唯一 requestId 应答，迟到响应无效。
  - 升档保存成功后才发布；降档立即生效，保存失败保持运行态 ask 并允许重试。普通保存只采用已生效模式。会话普通保存、模式写入、删除与恢复共用写入 FIFO；模式提交后的同步发布在同一槽内完成，删除/恢复等待已派发 I/O 后落盘，避免旧写入覆盖新状态。
  - 已派发操作不能撤回；尚在解析、输入锁、attach 或补注入等待中的旧审批操作通过撤销信号失效。必要的输入释放与部分派发不重发语义保持。
  - **撤销 ≠ 拒绝**(review 修复):模式切换撤销的待决卡片以 `revoked` 应答,工具经 `gateDeniedResult` 回报“审批因模式切换取消,用户并未拒绝,必要时重新调用”,不再读作“User denied”。动作发出后被中止统一回报 `action_interrupted`(可能已生效,先重读页面再决定,不得盲目重发)。
  - `setGateHandler` 换 handler 只拒绝待决卡片,不作废任何会话已批准的执行票据;票据只随该会话的模式切换/删除/恢复/停止失效。
  - 队列取消:已被 agent loop drain、尚未进入转录的排队消息记入 `drainedFollowUps`,逐条取消时视为已消费,避免重排队列导致重复发送。
  - 待定(产品决策):备份导入/WebDAV 恢复来的会话是否把 `full` 降为 `ask`。当前按上条“保留合法模式”,未改。
55. **操作审批模式改为全局设置,删除每会话机制**(v0.3.1 引入、v0.3.3 补漏、清理于 2026-12):`Settings.approvalMode`(ask/full)落盘 `chrome.storage.local`,对所有聊天(含新建)生效,决策 54 的"随会话持久化"作废。
  - 写入走 `settingsSlice.setApprovalMode`:单调票据 + 代际守卫 + 串行写队列;降档 ask 立即生效并撤销全部 confirm 卡与在途票据,升档 full 落盘成功后才发布,写盘失败标 dirty 供重试。
  - `setSettings`(storage watch 回显)在审批写入在途时保留 store 里的模式,防止被排队中的旧 full 覆盖(v0.3.3)。
  - 备份/WebDAV 恢复**不恢复**备份里的 `approvalMode`,保留当前值——完全访问必须经 UI 升档确认才生效(回答了决策 54 末尾"恢复是否降级 full"的待定项)。
  - 已删除:`Session.approvalMode`、`sessionSlice.setSessionApprovalMode` 与 dirty/票据状态、`sessionStore.writeSessionApprovalMode`/`setSessionModeProvider`、JSONL `session_info.approvalMode` 读写及对应 ~1000 行测试;会话存储自身的删除/恢复竞态改由 `session-store` 测试覆盖。老记录里残留字段读取时忽略。

56. **记忆改用专用存储与工具**：`local:memories` 最多 50 条，每条最多 300 字符。`save_memory` 添加或删除记忆，免审批卡。系统提示词每轮注入最新记忆，整个区块限 1500 字符，超额按整条舍弃旧记忆，空列表省略区块。内置 `memory` 技能改用专用工具，取代 `memory-notes` 技能流程。WebDAV 备份可携带记忆，恢复缺少该字段的旧备份时保留本地记忆。
