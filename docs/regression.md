# 手动回归清单(当前有效)

> 只列**现在还需要手动过一遍**的东西。历史批次(基础对话/工具面/设置抽屉/导出/模型分工/语言/思考档/引导弹窗/删除确认等)已随批回归完毕,记录见 `docs/decisions.md` 与 git 历史。
> 提示词可直接复制;每轮改动按"改到哪个域就过哪几组"的原则抽取,不必全跑。

## 0. 前置

```bash
# 静态测试台(动作/读页/长页)
npx http-server fixtures -p 8789      # → /page-read/、/long-page/
npx http-server fixtures/page-actions -p 8788
npx http-server fixtures/page-read -p 8790   # 跨源 iframe 子页(127.0.0.1)
pnpm dev                               # 自动拉起 Chrome 并加载扩展
```

- **改到 content script / 消息协议 / 权限** → 必须**完整重启 dev + 刷新页面**(sidepanel 热更新 ≠ content script 更新)。
- 需要 vision 模型的项(截图)先确认当前模型支持图像输入。

## A. 引用与页面上下文(本轮重点)

| # | 步骤 | 期望 |
|---|---|---|
| A1 | 停在网页 B → 新建对话 | 引用栏**自动**出现 B 的芯片(无需点击页面) |
| A2 | 正常网页之间切 tab(B→C→B) | 引用**逐个跟随**;切回 B 恢复 B 的引用集,不回退到别的页面 |
| A3 | 旧对话(引用 A)→ 新建对话 → 切回旧对话 | 新对话引用当前页;旧对话显示它自己的 A |
| A4 | 引用 A+B 的对话 → 切到新标签页(chrome://newtab) | 引用栏**空**(不留上一页芯片);该 tab 导航到真实网站后自动入住 |
| A5 | 删除最后一个引用芯片 → 发一条消息 → 切 tab | 本会话保持"已关闭引用"(发送不得把它复位);**新对话仍自动引用当前页** |
| A6 | 关闭引用的会话 → 切 tab / 反复切会话 | 该会话不被写回引用;其它会话不受影响 |
| A7 | 两个带不同引用的旧会话互切 → 再切 tab | 各自引用不串 |
| A8 | 点框选后**立刻**切到另一个会话 → 完成框选 | 元素与页面引用落回**发起框选的那个会话** |
| A9 | 某消息引用过的页面,该 tab 之后导航到别的网站 | 旧消息里的 chip 图标仍是**原站点**(不跟随导航变成新站点) |

对应提示词:

```
用 read_element 按 selector "#shadow-host p" 读那个 shadow 内的段落
```
```
(框选两个不同页面上的元素) 这两个元素有什么区别?
```
```
(旧对话引用 A 的情况下) 新建对话后直接问:总结一下当前页面
```

## B. 页面读取(v2)

| # | 步骤 | 期望 |
|---|---|---|
| B1 | `read_page mode=tree` 读 `/page-read/` | 名价成组(`img` → `link` 游戏名 → `text` 价格),`#id` 句柄出现;**无脚本源码泄漏** |
| B2 | 用 role+name / selector 两种方式读同一元素 | 都可读到;`#shadow-host p` 能穿透开放 shadow root |
| B3 | `search_element` | 行内带 `= 值` / `→ 链接` / `[checked]` / `[disabled]`;同源 iframe 可穿透,跨源 iframe 明确说明并建议 `open_page` |
| B4 | 长页续读(`/long-page/?delay=8000`) | 首读遇"太薄"会重试;`offset` 续读窗口正确、`tail` 从尾部取、回报真实起点与"前面被省略" |
| B5 | `read_page`(text)读 `/page-read/multi-main.html` | **列表 + 详情两个并列面板**的正文都在(`LIST-ITEM-ONE/TWO` 与 `DETAIL-BODY-ALPHA/BETA`);`display:none` 的隐藏面板文本 `HIDDEN-PANEL-SECRET` **不出现**;`offset` 续读同一语义(不再只读到列表) |
| B6 | `read_element` 分别用动作同形 `locator: {role,name}` 与顶层 `role`+`name` 读同一元素 | 两种写法都能读到;`selector` 与 locator 双给(或嵌套 locator 与顶层 role 双给)被**明确拒绝**,不再静默取其一 |
| B7 | `read_element` 照抄 read_page `mode=tree` 里的非交互节点(`heading`/`region`/`paragraph`)role+name | 预期**失败**并提示改用 `#id`/selector 或 read_page text —— 契约:role+name 只寻址 search_element 列出的交互元素 |
| B8 | `read_page`(text)带 `root` 读 `/page-read/semantic-roots.html`(如 `root: "#article-one"`) | 只返回该区域正文;`root` 未命中/非法 → 明确报错(`read_page_failed: No element matches root selector …`),**不**静默退回整页;tree 模式同义 |
| B9 | `read_page`(text)读 `/page-read/semantic-roots.html` | 手写路径保留 emoji(`![😀](…)`)、真实链接(`[子页](./child.html)`)、`<br/>` 换行;无 href 的伪 link 不被编造 URL;隐藏详情 `HIDDEN-DETAIL-SECRET` 不出现。**单 main 内选错推广已修**:语义(Readability)结果过薄且可见语义根手写正文明显更长时回退手写完整正文(仍不拼接隐藏 body);推广 `PROMO-ASIDE` 不应成为唯一内容 |
| B10 | `search_element` 读 `/page-read/semantic-roots.html` 的「显示原文」纯文字伪按钮 | 以 `clickable` 角色列出(`cursor:pointer` 的文字叶子),可用 `click_element` 点击;普通说明文字(非 pointer)不入列 |
| B11 | `read_element` 读 `/page-read/semantic-roots.html`:①`selector:"#article-one"` + `mode:"text"` ②`selector:".tweet-text"` + `mode:"text"` ③`selector:"a"` / `selector:"img"` + `mode:"text"` | ①返回可见文本(含 emoji/链接),不是 outerHTML;②P 根自身被渲染(不空文本);③A/IMG 根本身也渲染(`[子页](./child.html)` / `![😀](…)`);默认(无 mode)仍返回 outerHTML(旧行为不变) |
| B12 | `read_element` `selector:"article"` + `all:true`(`limit:2` 后再传 `itemOffset`) | 逐项边界(`--- [n] <article> ---`)、每项真实 links;`nextOffset` 明确给出下一页;隐藏项不出现;批量**不**附 base64 图片;`all:true` + `locator` 被明确拒绝 |
| B13 | `read_element mode:"text"` 读 `/page-read/semantic-roots.html` 的 `#inline-mixed`(DIV 直接嵌 img/a/br)与 `#hidden-root`(hidden) | DIV 内 emoji/链接/换行按相邻次序保留;隐藏根返回**空文本**(不泄漏 `HIDDEN-ROOT-SECRET`);同一节点先可见→设 hidden→再移除 hidden,三次读取分别为有/空/有(可见性缓存按采样重建) |
| B14 | `read_element selector:"article" + all:true` 在含超长 label/href 链接的页面上 | 最终返回串(正文+links+包装+提示)**≤ 14000 字符**;长 label/href 安全裁剪留痕;放不下的条目由 `nextOffset` 接管且提示不丢 |
| B15 | `search_element` 读含 链接/输入框/复选框/密码框/跨源 iframe 的页面 | 行内含 `→ 链接去向`、`= 当前值`、`[checked]`;密码框 `[type=password]` 且**不回传值**;跨源 iframe 说明出现(桥接层不丢 href/value/checked/hint/frames 字段) |

## C. 页面动作(测试台 `fixtures/page-actions`)

| # | 步骤 | 期望 |
|---|---|---|
| C1 | search → click 链完成登录页填字点按钮 | 全程零手写 JS;click 结果带 tab 变化报告,fill 结果带 `after: fill value check …`(match/mismatch/unverified) |
| C2 | 请求确认模式下，确认卡勾"本会话内允许"后重复同类动作 | 当前聊天同类工具/目标范围免重复确认；`execute_js` 在请求确认模式仍每次确认；完全访问模式自动批准全部 confirm |
| C3 | `close_page` | 卡面显示标题+URL;勾允许后关闭不再弹卡 |
| C4 | 隐藏/后台 tab 上滚动的动作 | 8s 看门狗超时按成功降级,绝不重发;CDP 滚轮兜底仅在 JS 链无位移时触发 |
| C5 | `fill_element` 往带 placeholder 的输入框(C2 username,placeholder="demo")填 `demo`,再改为删尾字符 | 每次回读值与本次要求填写的全文相同时为 **match**(包括仅改尾部);页面将值改成其它内容时为 **mismatch**;不可回读为 **unverified**。点击结果只陈述目标预览事实,不宣称页面未变 |
| C6 | `click_element` / `read_element` 给不存在的 ordinal(如只有 1 个却传 `ordinal: 2`) | 均返回 `ordinal_out_of_range` + 候选列表(不再报 `ambiguous_locator (1 matches)`,read_element 也不再混入 generic `Failed to read element`);同序号存在时仍正常动作/读取 |
| C7 | `scroll_page` 在长页/内嵌容器上滚动 | 反馈含**实际** before/after 位置与可滚边界(如 `position y 0 → 240 of 3200`);CDP 手势路径明确写“位置未观察”,不声称已移动 |
| C8 | 可见文本读取遇 CSS 隐藏祖先(祖先 `display:none`/`opacity:0`)或隐藏 shadow host | `read_element` text / `read_page root` / `read_element all` 均**不返回**隐藏正文;默认 HTML 读取保持旧语义(仍返回 outerHTML);shadow host 隐藏时 shadow 内内容同样不可见 |
| C9 | 长页用 `offset` 逐窗续读 | 窗口**连续无缝**(窗口间不丢字符),照提示续读可逐字拼回全文;首读展示的「内容过长已截断」标记**不计入**续读 offset |
| C10 | `read_page root` 后照提示续读 | 续读 JSON 调用**携带同一 `root`**(区域 offset 不被当成整页 offset);无 root 时不注入 |
| C11 | 同源 iframe 内 input/textarea 填充 | `search_element` 可见 → 批准后 `fill_element` 成功(不再报 `unsupported_element`);CDP 坐标按**顶层视口**计算(iframe 不在 (0,0) 也能点准) |
| C12 | 动作内部失败 / 坐标处无元素 | 返回 `action_failed` / `no_element_at_point`,不再被归因成 `not_found`;未知 reason 归为 `action_failed` |
| C13 | 跨 shadow 后代选择器(如 `#shadow-host p`) | 单读与 `read_element all:true` **一致**返回全部匹配(批量不再零项),去重、文档序、分页正确 |

## D. 存储 / 并发 / 压缩

| # | 步骤 | 期望 |
|---|---|---|
| D1 | 一次会话中连续多轮工具调用,同时另开会话发消息 | 两侧互不干扰;队列消息可见、出队顺序正确 |
| D2 | 长会话触发自动压缩(或 `/compact`) | 摘要卡在消息流内、压缩后上下文环回落、后续对话接得上 |
| D3 | 会话导出 Markdown | 思考/工具折叠、引用页聚合、无重复 |

## E. 同步(WebDAV)

配好 WebDAV 后:上传 → 另一环境下载 → 会话/设置/草稿齐;**冲突与坏 bundle** 走错误提示而非静默覆盖。

## F. 性能与观感

| # | 期望 |
|---|---|
| F1 | 流式输出:代码块**实时着色**(不是完成后变色),文字不卡顿(工具循环阶段 `[perf] 汇总 renders每秒` 应在个位数~几十) |
| F2 | 长会话滚到底部后上翻/回底:流式追加零跳动 |
| F3 | 确认卡/提问卡在 320-400px 窄栏下不被拉伸,长参数限高可滚 |

## G. 观察项(不阻塞)

- **P0 消息消失**:近几轮未复现。若再现,直接收集 `docs/status-and-open-issues.md` 里列出的那几行日志(插桩已在代码中),按行定位。
- 跨源 iframe 的 CDP 兜底、Defuddle 第二抽取器:见同文档"开放项"。

## H. 技能(Skills)

| # | 步骤 | 期望 |
|---|---|---|
| H1 | 新对话输入 `/skill:` | 菜单列出三个内置技能(含描述);选中后正文以「技能 X」徽章折叠在气泡里,可展开/复制 |
| H2 | 说「帮我写一个技能:把选中文字翻译成英文」 | 模型载入 `skill-creator` → 起草 SKILL.md → 走 `save_skill`(请求确认模式弹卡，且不记临时 grant；完全访问自动批准)→ 设置页技能列表出现它 |
| H3 | 设置页「技能」视图:停用某技能 / 对内置技能点编辑与删除 | **停用 = 完全关闭**:既不进模型目录,`/skill:name` 也不会执行它(卡片上有说明)。想表达“模型不自动调用、但允许手动唤起”是另一种状态「仅手动」,两者别混;内置技能可停用,但编辑/删除置灰 + tooltip 解释 |
| H4 | 「从 GitHub 安装」贴一个 raw SKILL.md 链接 | **先预览**(名称/描述/正文摘要/解析告警)再确认;私有/内网地址被拒;缺 description 的文件被拒并说明原因 |
| H5 | 会话里先 `/skill:x` 载入一个技能,再触发压缩(`/compact` 或等自动压缩) | **该技能正文不被摘要扫走**(仍能在上下文里生效) |


## I. 八项修复(E01–E08,只过这一批)

> 自动覆盖已随批落地(`tests/e01…`~`tests/e08…`、`tests/e03-e04-cdp-pairing.test.ts`);下表只列**Chrome 里才能确认**的部分。

| # | 步骤 | 期望 |
|---|---|---|
| I1 | 连续压缩两次(消息含同毫秒工具结果) | 保留区 A、B 都留下(不得塌成 A/A);第二次压缩后旧摘要不复活;导出/重载会话后消息一致 |
| I2 | 工具循环进行中再发一条消息(并再排一条) | 当前轮的工具**看不到**刚排队的引用页;第二个排队消息只在轮到它那轮才可读;取消后已撤下的消息不再出现 |
| I3 | 点击/填充正在进行时点停止 | 结果按 partial/unknown 如实返回,但按下/按键已被配对释放(页面无"按住"或残留修饰键);不重发动作 |
| I4 | 动作停在"等待 CDP 附加"阶段时取消 | `chrome://inspect` / 扩展调试目标最迟 60s 内释放,不永久 attached |
| I5 | 同源 iframe 内目标上方叠一个 `position:fixed` overlay 后 `click_element`/`fill_element` | **不再**把可信点击/焦点送到 overlay:遮挡判定为 true → 降级直接派发到目标;确认卡描述的目标与实际受害者一致 |
| I6 | 控制台造 30 层嵌套 `<div>`,末尾放 `<span>`;`read_element selector:"div div div div div div span"`(含 `all:true`) | 立即返回唯一匹配(不再 10s+ 卡顿);批量返回 1 项、不重复 |
| I7 | `read_element`(text)/`all:true`/`read_page root` 读含 `<pre>` 与表格的页面:`pre` 内有 `[hidden]` 与 `<nav>` 段,表格有 `[hidden]` 单元格 | 隐藏/结构噪音内容**不出现**,`pre` 原始缩进与换行保留;默认 HTML 读取仍原样返回(不裁剪) |
| I8 | 在 SPA 页(同 ID 整块重渲染)用 `read_page root + waitStableMs + waitText` | 同 ID 替换后读到**新**内容(waitText 命中新文本、offset 相对新内容);root 消失时明确返回 `disappeared from the page while sampling`,不返回旧文本、不回退整页 |

## J. 全局操作审批模式

| # | 步骤 | 期望 |
|---|---|---|
| J1 | 首次安装检查 Composer 模式；选择完全访问后取消确认 | 默认请求确认；取消不升档 |
| J2 | 确认完全访问，关闭重开侧边栏并切换两个聊天、新建聊天 | 所有聊天（含新建）保持完全访问；full 下 JS/保存技能也免审批，ask_user 仍需回答 |
| J3 | 完全访问切回请求确认，再执行此前获临时允许的操作 | 所有聊天立即重新要求审批 |
| J4 | 升档保存等待期间点击取消；保存失败后重试请求确认 | 可取消，迟到升档不生效；失败明确提示，重试实际写盘，不假报成功 |
| J5 | 请求确认卡未回答时切模式或停止，再尝试旧卡应答 | 旧卡无效；不会误答后来新卡、记录 grant 或首次派发旧操作；已派发部分保持必要释放且不重发 |
| J6 | 当前为请求确认时，恢复一份来自完全访问机器的备份；删除/恢复会话时存在等待落盘的写入 | 恢复后仍为请求确认（备份里的模式不生效）；已删会话不复活，旧写入不覆盖恢复结果 |

> J4、J5 的失败/延迟由 `session-approval-store-ui`、`session-approval` 自动故障注入覆盖；会话存储的删除/恢复竞态由 `session-store` 覆盖；真实 Chrome 交互及 WebDAV 仍需人工确认。
