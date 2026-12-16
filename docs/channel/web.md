# Web Channel

Me 在 `/gate` 与 Aide 对话，可以点名领域 Chief，也可以等待 Router 选择承接方。[Chief 的交办与回复](../personal/chief.md#单聊中的交办与回复)

Web 是 Aide 的浏览器 Channel，提供会话导航、聊天、工作列表与用户交互。与 Lark 的共同边界见 [Channel](README.md)。

## 进程边界

Web 进程独占 HTTP 监听端口和浏览器连接。Host 负责资源迁移、Gate 初始化、Agent 执行、外部通信和所有业务写入。两者共享本机 SQLite 中已提交的事实。即使 Host 暂时无法响应 IPC，Web 仍能返回首屏、对话历史和已有记录。实时状态可能滞后，依赖执行现场的操作仍需等待 Host。

| 请求 | 执行位置 | 一致性边界 |
| --- | --- | --- |
| 页面、目录、消息正文、评论、FS 查询、Usage 统计 | Web 本地 | 使用[只读连接](../plugin/resource.md#web-只读连接)，沿用 Personal 的身份、归属与展示规则 |
| 执行状态、待审批列表、默认地址、健康状态 | Web 内存 | Host 在启动时提供快照，后续同步变化。仅包含展示所需的执行身份和状态 |
| 消息、评论、审批、配置变更、对象修改 | Host | 在 Host 校验目标 UID、版本、权限或幂等键，并按对应业务契约返回回执 |
| 执行过程、原生 Session、Job 证据、Channel 配置 | Host 按需查询 | 依据持久引用和执行范围读取。凭证、会话路径和完整执行历史不进入启动快照 |

`src/api/server.ts` 处理 HTTP 来源、请求大小和本机 Bearer 校验。`src/protocol/web.ts` 列出允许转交 Host 的操作，`src/host/web/operations.ts` 解析业务参数并调用原有业务服务。请求按语义分派，例如 `POST /fs/query` 在 Web 本地查询，`GET /topics/process` 需要 Host 的执行现场。

请求 ID 仅关联当前子进程的请求和响应。Host 已接收请求后，连接中断或等待超时都可能发生在提交之后。Web 对超时返回 504，提示核对结果，不自动重放。用户重试消息、评论时沿用原有业务去重身份。Web 重启后丢弃旧连接的迟到响应，重新装载当前快照。[进程启停与健康检查](../deployment.md#web-与-runner-的可用性)

## 前后端分工

`src/web/` 按页面组织：`topics/`、`persons/` 与 `inputs/` 各自放置 HTML、TypeScript 入口和样式；`shared/` 提供共用的 DOM、HTTP、剪贴板、Markdown 与基础样式。`src/api/` 提供 HTTP 路由、输入校验、响应与 SSE，页面查询由 `src/api/queries.ts` 装配，Work 生命周期规则由 WorkService 负责。共享的消息和执行展示投影仍在 `src/channel/`，供 Web 与 Lark 使用。

Topics 的 `main.ts` 组合导航、会话 tab、时间线、输入框、工作列表与原生审批模块，并管理轮询和 SSE 生命周期。导航持有自动跟随或手动分页意图及菜单状态；tab 持有选中项和各面板的阅读位置；输入框持有发送状态和重试消息 ID；时间线持有展开选择与渲染缓存。模块通过显式回调请求刷新，不相互读取可变状态。离开页面关闭流和轮询；从浏览器往返缓存恢复时保留交互状态，并重新启动连接。

Persons 的状态留在自己的页面入口，人物选择、资料草稿与认识编辑不依赖 Topic。页面使用 `src/api/types.ts` 中的展示契约和现有领域类型，跨服务边界的引用均为 type-only import，宿主实现不进入浏览器 bundle。

`src/api/assets.ts` 独立管理固定静态资源路由：`/`、`/people`、`/addresses`、`/inputs` 与 `/outputs` 提供页面，分别使用 `/app`、`/persons`、`/addresses`、`/inputs` 与 `/outputs` 前缀的 JavaScript / CSS 资产。每页入口首次请求时由 Bun 打包并缓存；HTML、CSS 和依赖随页面归属组织，不另设浏览器 SDK 汇总入口。资源构建失败进入 HTTP 日志，后续请求可以重新构建。

## 会话导航

浏览器 Tab 标题固定为 `Aide`，会话名称只显示在页面内。

root 会话条目以孩子图标加数字（如 `👶 3`）显示直属子主题数量（含 0），悬停提示“直属子主题”，只统计存活的直接子主题，不含孙级；计数按当前页及定位条目的 parent 索引批量聚合，与列表搜索条件独立。每个条目同时以 `📝 数量` 显示直接挂载的事项 Note 总数（含 0），不含 summary、已删除 Note 或子主题的 Note；按当前页、置顶和祖先路径的 Topic UID 批量统计，不受 recent 上下文窗口限制。

Topic 列表由 Personal 在 SQLite 中先筛选、按最近活动排序，再使用 LIMIT / OFFSET 分页；浏览器每页请求 10 条。`GET /topics` 接收 `page`、`pageSize`、`q`、`parentId` 和 `selectedId`，返回 `{ items, pinned, total, page, pageSize, pages, path }`。接口默认每页 20 条，上限 100；`total` 只统计普通条目，Default 放在 `pinned`，不占普通页名额。计数与页面读取处于同一数据库事务，不更新容量访问时间。分页候选只读取身份、筛选字段与最近活跃时间；Input / Output 通过有序索引定位最新记录，不遍历每个候选的完整历史。确定当前页后，才查询名称、回顾状态、回复预览和关联计数。

过滤区域位于列表与详情上方。`q` 按名称或 Topic ID 做字面子串搜索；`parentId` 留空时只查询 root，填写父主题 ID 后只查询其直接子主题，不递归展开。过滤发生在分页前，Default 也必须匹配当前条件才置顶。筛选、页码和选中项保存在 URL，筛选变化回到第一页，重置恢复 root 列表。不存在的父主题返回空列表。

未指定页码时，`selectedId` 将选中主题定位到当前 parent 范围内的所在页；root 列表中的深层链接定位到其 root。`path` 只读取选中主题的祖先链，供标题和定位使用，不枚举整棵树。新聊天尚未持久化时可进入详情，不因浏览列表创建资源。显式翻页保持页码，删除导致页数减少时回到有效的最后一页。

列表从资源的轻量字段、Input 绑定索引及 Output 索引读取活动时间和最近回复预览，不调用装配完整输入、输出历史的 Topic 详情投影。静默 Source 输入更新活动时间但不覆盖回复预览；Topic UID 和目标创建时间继续隔离旧实例的消息。Task / Routine 数量只按返回条目批量聚合，包含已完成但尚未删除的工作。列表不返回观察正文或 Harness 执行细节。

列表轮询间隔为 5 秒，只在页面可见时运行；同一列表请求不重叠，查询变化取消旧请求并拒绝迟到响应。当前 Topic 的消息与执行仍由 SSE 更新。列表查询记录 query、耗时、页码、总数、返回条数和响应字节数；查询达到 500 毫秒时记录 warning，不记录搜索正文。

列表每项保留复制 ID 图标，其余操作收在三点菜单中；点击展开，点击外部或按 Escape 关闭，也可使用方向键选择。主动回顾显示“开启回顾／取消回顾”，普通主题还提供“删除主题”。Default Topic 由系统维护，不提供设置或切换入口。复制和三点按钮位于条目内部右上角；条目底部以小房子表示系统兜底主题、小闹钟表示主动回顾已开启，悬停显示说明。默认主题的业务语义见 [Personal](../personal/topic.md#默认主题)。打开首页时进入已存在的 Default Topic；URL 明确指定的会话优先。系统尚未创建 Default 时展示会话选择与列表顶部的“新聊天”条目，不注入固定的 `me` 会话。新对话在首次发送消息时才持久化。

点击会话导航到 `/?topic=...`，消息 SSE 与事项查询使用同一个 topicId。发送消息读取列表中的 sessionId；尚未创建的会话使用 topicId 作为新 sessionId。页面导航重新建立该会话的展示快照，刷新和前进后退保留 URL 选择；后台执行不受影响。列表更新失败保留已显示条目并独立提示，不覆盖发送状态。业务问题作为 Output 显示在会话中，回复形成新 Input。原生工具权限与 Hook 信任在独立 Approval 区域处理。

普通会话三点菜单提供“删除主题”；系统 Default 不提供删除入口。确认后删除该 Topic 的聊天记录与定时回顾；删除当前会话后切换到剩余会话，优先进入剩余默认会话，没有其它会话时回到会话选择页。待处理输入、执行或问题尚未结束，或仍有关联事项、安排时，需先处理这些内容。空的占位会话不显示删除入口。

`POST /topics/delete` 接收 `{ topicId, uid, revision }`。Personal 校验资源身份、版本与关联状态后，经 ResourceClient 删除会话；会话不存在返回 404，状态变化或仍有待处理内容返回 409。共享 Input 与独立 Output 按各自生命周期保留；同一入口再次创建会话时使用新的上下文，旧聊天与执行过程不会重新出现在新会话中。

## 消息与 Markdown

用户消息、Aide 正式回复，以及执行过程中的思考与文字输出使用同一 Markdown 渲染器，支持标题、列表、引用、代码块、表格和链接。流式内容按当前完整文本重新解析，历史记录和重连快照使用相同规则。表格与代码块可横向滚动。

浏览器 bundle 内置 markdown-it，关闭原始 HTML 并保留 URL 校验；链接在新页打开，禁用图片语法以避免展示内容主动加载外部资源。工具原始参数与结果保持纯文本。渲染只改变展示，业务消息保存原文，执行内容由实时投影展示。

## 实时进展与历史

输入框开头键入 `@` 可查看根和直属领域的角色，近期邀请排在前面。方向键浏览，Enter 选定，Esc 关闭。候选、邀请回执和发言都显示对应角色的头像。

Gate 的「对话」「Note」「Work」「评论」分别用于沟通、浏览认识、查看各 Topic 的工作和跟进[节点评论](#节点评论)。三个列表默认每页 20 条，刷新保留当前页，末页清空时回到最后一个有效页。

Note 按最近更新时间倒序展示当前笔记，可按 semantic、procedural 或未分类筛选。摘要和普通笔记同列，摘要标题旁的图标表示摘要所属对象，悬停或聚焦可读其含义。标题打开展示正文的页面，所属对象链接可返回对应人物、地址或 Topic。

Work 合并展示 Task、Routine 和 Ongoing，默认查看进行中的工作，可按类型和状态筛选。综合列表按创建时间倒序；查看进行中的 Ongoing 时按下次核实时间升序，无时间的排在最后。Work 卡片提供评论入口，收尾后仍可追加意见。Chief 关闭后，可在已结束的 Work 中查看结论。Gate 名下的 Routine 提供「调整」入口，把修改要求和所选 Routine ID 作为一条 Input 发给 Gate。

Gate 与 Topic 使用相同的对话组件。在 Topic 页发送后留在当前会话，Input 直接归到所选 Topic。主对话直接显示 Input 和正式 Output 正文；消息 ID、来源证据与诊断链接收在“消息详情”。问题、执行失败和投递异常保持可见，原生权限 Approval 仍在独立区域处理。执行完成与送达是独立状态。

“查看过程”打开页面共用的右侧面板，默认关闭。桌面正文与过程分别滚动；窄屏过程占满视口，可关闭或按 Escape 返回。面板按 invocation 展示执行状态、耗时、思考摘要、执行说明和工具步骤，工具参数与结果按需展开，单步文本最多 16000 字符。切换另一条回复才切换过程；新消息、流式更新和执行结束不会抢走当前选择或重置展开状态。

`src/channel/view.ts` 通过 Topic UID 与持久 execution / invocation 引用生成 `biz=aide.topic` 的 AgentUE UIModel。`group_id` 绑定执行和正式回复，不按相邻消息猜测。Gate 代收的领域答复依据 Output 的 executionId 关联实际 Chief / Task，不误用 Gate 的执行；同一 execution 的多个 invocation 分别展示。内部系统提示词不作为过程条目展示。

对话首次只加载最近 10 条 Input / Output。服务端先按 Topic UID 范围和 `(created, key)` 分页，列表与 SSE 返回轻量身份；当前执行的正文通过 SSE 更新。浏览器自动读取已加载页的正文，最多 3 个请求并发，相同资源版本复用节点和正文。`GET /topics/message?topicId=...&topicUid=...&id=...&uid=...` 只读取选中消息，校验 Topic incarnation、消息 UID 与范围，已回收或已移出返回 404；不会读取 Harness 执行详情。失败保留消息行并提供重试，切换 Topic 取消请求，迟到响应不能覆盖替换后的消息。

`GET /topics/process?topicId=...&topicUid=...&executionId=...` 只在过程面板打开时请求，校验该执行与当前对话的持久关联或当前 Topic 范围。面板运行中每 1.5 秒刷新，关闭、切换 tab、页面后台或离开时停止；切换选择取消旧请求。URL 的 `process` 与 `processTopicUid` 支持打开指定执行且不串到重建后的同名 Topic。重启或记录超出保留范围后，明确提示详情未保留，正文继续展示。

`GET /topics/history?topicId=...&before=...` 向上加载更早的 10 条，游标绑定 Topic UID 与时间边界。补入历史保持可见消息及偏移；已加载记录与滚动 SSE 快照按块 ID 去重。只有读者原本在底部时才跟随新内容，短首屏可通过向上滚轮加载。每次只请求一页，失败保留游标并提供重试；重连缺口用同样的有界分页补齐。来源 observation、摘要、近期 Note 和执行详情不进入正文 SSE。

“查看过程”以执行为单位加载详情，同时显示读者点击的消息上下文。切换同一执行内的另一条消息会更新上下文并保留步骤展开状态；切换执行会取消旧请求、清空旧过程，迟到响应不能覆盖新选择。轮询不改变读者选中的消息。

`src/api/stream.ts` 使用 SDK 的 PatchEmitter / encodeSse，首次和重连发送 start，内容更新用 set / append；顺序变化发送新快照。浏览器通过 applyPatch 更新模型，保持正文与独立过程面板的阅读状态。

同一 Topic 的连接共享一次对话投影计算，各自保留 PatchEmitter、序号和背压状态。Host 合并事务提交后的变化提示。Input 按新旧 Topic 和 Gate 归属通知，Stream 按正在展示的流 UID 通知。Topic 移动和 Output 跨会话引用可能影响多个对话，当前统一刷新活跃视图。Web 合并短时通知，从同一读事务重建受影响的投影，每 10 秒比对相关资源集合修订以校准遗漏。集合修订稳定、实时状态无变化时，无需重建对话。最后一个订阅者离开时释放该 Topic 的投影和定时器。

空闲连接发送 ping，连接定期 end 后由 EventSource 重连；投影错误以 error / end 收口，首次失败返回 HTTP 500。背压时等待 drain，再根据最新模型生成 patch。断开清理订阅与定时器，不取消服务端执行；seq 属于当前连接，不通过 Last-Event-ID 回放历史补丁。

没有活跃执行但 Topic 保存失败原因时，活动区显示“处理已中断”、具体原因及待处理数量，停止运行指示动画；不把排队数量当作 Agent 仍在执行的证据。

Web 快照覆盖排队中、运行中、结果待确认的执行，以及 Host [近期保留范围](../../src/host/harness/activity.ts)内的终态。消息正文按需加载时，Web 用执行 ID 关联本地快照，显示消息的执行状态。查看过程时再向 Host 请求工具调用和执行细节。Web 重启后从 Host 恢复快照。Host 重启或近期记录被回收后，历史消息仍可读，执行状态可能未知。原生历史由 Harness 管理。

`tests/web-process.test.ts` 覆盖 Host 持有写事务并停止处理 IPC 时的页面读取、健康状态变化、Web 重启与评论去重。`tests/web-progress.test.ts` 用真实 Host / Runner / Web、浏览器 reducer 和模拟 Harness 验证 SSE、隔离、重连、结束、会话上下文与重启边界；tests/pi-agent.test.ts 另用真实 Pi SDK 和模拟模型验证增量事件。这些测试不代表真实模型或平台验收。

## 主题组织

详情页的“组织”tab 展示当前 Topic 的直属子主题。没有子主题时，可点击父主题名称进入父主题详情。顶层 Topic 显示空态。使用独立接口 `GET /topics/{topicId}/children?page=1&pageSize=20`，返回 `items: [{ id, uid, name, hasChildren }]` 与 `total/page/pageSize/pages`。没有子主题且有可导航的父主题时附带 `parent: { id, name }`。无名称时用 Topic ID 展示，当前主题不存在或正在删除时返回 404。按名称、ID、UID 稳定排序，默认每页 20 条、最多 100 条。查询使用当前父 Topic 的 UID 过滤直属孩子，先分页，再通过索引判断本页孩子是否可展开，不计算活动排序、对话预览、Note/Work 数量或祖先路径。

点击名称进入对应主题详情，保留原生链接的新标签页打开与返回能力；展开箭头独立控制折叠，首次展开才请求该孩子的 children。同级数量较多时提供分页，手动刷新重新读取；切换主题后取消旧请求。树视图不混入 Input、Note 或 Work。

## 节点评论

Gate 的「评论」页签按最近发言时间倒序列出有评论的节点，支持按节点类型筛选。`GET /gate/comments` 按节点分页，使用当前节点名，每行展示保留条数和最新评论预览。Topic 摘要上方也展示最新评论，和摘要正文分开。点「查看评论」可以阅读完整讨论或追加意见。历史长评可以展开全文。弹窗独立于后台刷新的列表，始终绑定打开时的节点 UID。

Topic、Note、Person、Address、Input、Output 和 Work 共用[节点评论](../personal/comment.md)。`GET /comments` 按 kind、id 和 uid 查询，`POST /comments` 接收 target、text、可选 purpose 及 `Idempotency-Key` 请求头，保存后返回 commentId。同键同内容重试返回原标识，同键不同内容返回 409，目标失效返回 404。评论仅供节点参与者参考。交办和 Routine 调整继续使用独立入口。

## 工作管理

选中会话后，中间区域提供“对话、摘要、组织、近期记录、事项、安排、跟进”标签页，默认显示对话，不再使用右侧栏。输入框仅在对话中展示；原生权限 Approval 和更新失败提示位于 tab 内容之外，在任何 tab 都可处理。事项与安排 tab 展示总数，需要用户回答或核对结果时显示提示圆点；卡片保留具体状态。

同一会话切换 tab 保留输入草稿、展开选择与各面板滚动位置，不停止后台执行。只有可见的对话 tab 连接 SSE，切走或页面隐藏时关闭，回来后重新读取当前快照。tab 支持左右方向键与 Home / End 切换，窄屏可横向滚动。切换到另一个会话时回到对话 tab，并清空旧会话内容。

对话区保留最小可用高度。横屏手机或矮窗口放不下审批与输入框时，会话详情允许整体滚动，审批区保留自身滚动；手动放大输入框后，对话区也允许滚动到发送按钮，避免裁切操作入口。

对话、摘要、近期记录各自请求各自的数据。摘要通过 `GET /topics/summary?topicId=...`，近期记录通过 `GET /topics/notes?topicId=...&page=1&pageSize=5`，只在打开对应 tab 时请求，并在该 tab 可见时每 5 秒刷新。它们不读取对话历史、Output Stream 或执行投影。首次请求完成前显示“加载中”，失败独立提示并重试，只有成功的空结果才显示暂无内容；切换 Topic 取消旧请求。

近期记录每页显示 5 条，提供总数、页码、上一页与下一页。服务端按当前 Topic UID 的 Note 时间索引查询，按更新时间和资源名倒序稳定排列，先分页再读取本页完整正文，不受 Agent 的近期数量与字符预算限制；摘要 Note、正在删除的 Note 和子主题的 Note 不进入列表。接口返回 `{ items, total, page, pageSize, pages }`，默认每页 5 条，上限 100 条；计数与本页读取处于同一事务，不刷新 Note 的容量访问时间。切换 tab 和轮询保留当前页；翻页失败保留已显示内容并重试目标页，删除导致页数减少时回到有效的最后一页。`GET /topics/recent` 保留原有上下文窗口投影，Agent 的上下文预算不变。

跟进标签页展示当前 Topic 直属的 Ongoing，包含进行中与已收尾事项。卡片显示已有进展、待答问题、下次核实时间或收尾结论与时间。左侧主题列表和标签页使用相同的跟进数量。

事项、安排和跟进卡片均提供“复制 ID”按钮，复制完整工作 ID 后短暂显示“已复制”；复制失败时展示可手动复制的 ID。

`GET /work?topicId=...` 按当前 Topic UID 的索引查询直属 Task、Routine 和 Ongoing，跳过正在删除的工作，不展开子主题，也不读取 Output 历史或 Stream。不存在的 Topic 返回空列表，不创建资源。工作轮询与对话历史查询独立；删除前检查和 Routine 事件匹配按直属委托工作查询。查询日志包含 Topic ID、耗时与返回条数，达到 500 毫秒时记录 warning。

事项和安排卡片都可手动删除，确认后通过会话范围内的 WorkService 执行。删除保留已有消息，并停止后续跟进；已发起的外部操作可能仍会完成。失败时展示原因，工作版本变化时需刷新后重新确认。

`POST /work/delete` 接收 `id`、`topicId` 和 `revision`，沿用 Work 工具的删除流程。当前会话找不到工作返回 404，版本不匹配返回 409。

## 人物导航与编辑

主导航从左到右提供 Inputs、Topics、Persons、Addresses 和 Outputs 五个同级页面，切换时保持位置一致，滚动内容时页头仍留在视口顶部。Topics 保留会话列表、消息和工作；Persons 展示跨会话共享的人物列表，以“我”标记服务对象，可按姓名搜索并进入详情。消息带 sender 时提供人物详情链接，Input 卡片提供处理 Timeline 链接。

Outputs 提供跨 Topic 的生成与投递目录，独立展示原始发送意图、披露结果和实际投递，详见 [Output Web 查询](../personal/output.md#web-查询)。

Inputs 提供全局输入目录，支持按 Connector、来源类型、具体观察源、处理状态、异常记录和正文或 ID 组合筛选。筛选区位于主导航下方，横跨列表与详情；宽屏横向排列，窄屏自动换行，列表和详情在其下方展示。服务端先筛选再分页，默认每页 20 条，按接收时间倒序并以资源键稳定排序；列表不读取完整来源证据，也不刷新输入的容量访问时间。筛选和选中项保存在 URL 中，页面轮询刷新已保留的处理事实。

详情展示原文、来源证据，以及接收、路由、各 Topic 研判、各 Work 请求应用与办理回执；显式关联的 Output 独立展示创建与投递。已删除或被同名新资源替换的消费者仍保留旧处理记录，链接只指向 UID 匹配的当前实例。时间线依据和重试历史的范围见 [Input](../personal/input.md#web-检索与处理-timeline)。

人物详情默认以只读正文展示当前认识，标题后的编辑图标进入编辑状态。编辑框右下角提供取消与确认：取消恢复原文，确认直接保存当前认识，不提交姓名或身份中尚未保存的修改。人物详情分为“认识”（默认）、“相关记录”和“身份”三个子 tab，沿用 Topic 的 tab 样式，支持方向键、Home 和 End 导航。姓名在顶部只读展示，点击旁边的编辑图标展开称呼输入框，取消或保存后收起；身份页单独保存外部身份，并展示同名合并候选。切换 tab 保留各区域草稿，保存一个区域不提交其它区域的修改。编辑提交 uid 和 resourceVersion；并发冲突保留编辑状态和草稿，提示重新加载并合并。外部身份重复或 Me 绑定冲突会拒绝保存，本地单人身份不可移除。

`GET /persons/notes?id=...&uid=...&page=1&pageSize=5` 只展示直接挂在该 Person 下的普通 Note，按当前 Person UID 查询 `recentSubject`。仅通过 `people` 关联的笔记不在此列，摘要显示在“认识”中。页面展示总数、页码及上一页/下一页，默认每页 5 条。按更新时间倒序、资源名稳定排序，先按索引分页再解码当页正文；不受 Agent recent 窗口限制。记录首次打开 tab 时加载，刷新保留当前页；失败保留已显示内容，可重试目标页，删除导致页数减少时回到有效页。Person UID 校验拒绝旧实例请求，切换人物取消旧请求，Person 不存储记录副本。未携带 page/pageSize 的旧请求继续支持每批 20 条的 continue 游标。

`GET /addresses/notes?name=...&uid=...&page=1&pageSize=5` 按 Note.addresses 查询场合相关记录，复用上述索引分页与每页 5 条的交互：首次打开 tab 加载，显示总数和页码，刷新和切换 tab 保留当前页，失败可重试目标页，切换地址取消旧请求。Address UID 校验拒绝旧实例请求；未携带 page/pageSize 的请求保留 continue 游标。记录展示保留 sensitivity、visibility 和已设置的 nature。

`GET /persons` 使用同样的固定分页契约，额外返回 `pinned`。`q` 在 SQL 中按姓名筛选；普通人物先按是否已有认识排序，再按资源名稳定排序，显式 Me 根据配置身份置顶，不按名字推断。排序通过 Note 的非空 summary 索引判断是否已有认识，不在候选集合中读取 summary 正文；确定当前页和置顶项后，才读取认识预览、版本和更新时间。列表只返回 ID、UID、版本、姓名、认识预览和更新时间；完整身份、summary、recent 通过 `GET /persons?id=...&uid=...` 按需读取。点击人物不重新获取全量目录，5 秒轮询只刷新当前列表页，编辑草稿不被轮询覆盖。

同名合并候选使用独立的 `name` 精确筛选和 `excludeUid` 条件分页查询，与导航当前页无关。候选列表不判断身份相同；进入确认框时重新读取双方完整身份和资源版本，继续执行原有 UID / version 校验。`POST /persons/edit` 和 `/persons/merge` 沿用同一 Personal 人物服务。打开页面不创建 Topic。

`GET /inputs/list` 保留已有 SQL 分页；筛选选项改由独立的 `GET /inputs/filters` 读取。选项只在页面进入、返回及手动刷新时更新，不随翻页、筛选或 5 秒列表轮询重复聚合。已有筛选值暂不出现在选项中时仍保留当前选择。

`tests/topic-list.test.ts` 与 `tests/person-list.test.ts` 覆盖筛选后分页、置顶、稳定排序、父主题范围、选中项定位和独立候选；`tests/input-browse.test.ts` 覆盖 Input 分页和筛选项独立查询。HTTP 用例同时检查浏览器入口可构建。

## 主动回顾开关

会话列表的「主动回顾」开关修改对应 Topic 的 trigger，默认关闭、间隔 3600 秒。各 Topic 独立控制。尚未持久保存的空会话没有开关。页面不提供间隔编辑。

`GET /topics` 的条目返回 `id` 和 `review`；`POST /topics/review` 接收 `{ topicId, enabled }`，校验会话存在后持久化，拒绝额外的间隔字段。关闭不会取消已有输入或委托。调度和判断见 [Personal](../personal/secretary.md#工作量与时间窗口)。

## 产品图标

`src/web/assets/aide.png` 是共用的 512 × 512 产品图标，用于 Web 页头、中英文 README，也可作为机器人头像素材。`favicon.ico`（32 × 32）用于各页面的浏览器标签和书签，`apple-touch-icon.png`（180 × 180）用于手机主屏幕收藏。尺寸版本均由同一图稿缩放导出，保持图形一致。

HTTP 层按固定路由提供图片并保留二进制字节；页面 CSP 允许同源图片。聊天内容仍由 Markdown 渲染器禁用图片语法。产品图标不替代区分 Channel、Source 与 Harness 的分类图标。

## 来源身份与图标

Channel 与输入 Source 分别用 `ChannelDefinition`、`SourceDefinition` 声明身份、名称和图标；Input 保存 `origin` 与 `originId` 引用。SourceDefinition 表达输入来源，不承担框架资源发现 Source 的生命周期。Harness 的图标属于现有 HarnessDefinition。图标为 24 × 24 坐标内的 SVG path 数据，浏览器只设置 path 属性，不执行标记或请求远端图片。`originId` 为必填；来源缺失的输入直接拒绝，来源由提交入口明确提供。图标由共享固定列表按 `channel:<id>`、`source:<id>`、`harness:<id>` 做稳定哈希，列表顺序、长度与哈希算法保持不变；名称用于区分可能的图标碰撞。

Channel 与 Source 都从 Topic 关联的 Input 生成输入卡片，不创建或反查用户 Message 副本。Source 在提交时生成可读的事实正文，原始证据留在 observation；重要性判断、授权与处理策略属于 Chief。View 只消费事实正文、状态和应用装配的定义目录，不解析各 Source 的业务数据。

接入时通过绑定入口确定 Definition：Channel 的入口补齐来源分类；Source 的入口同时记录产生观察的资源引用 `originRef`。定义分类决定稳定图标，资源实例保存观察范围、水位与错误；目标 sessionId 仅用于路由。Chief 的连续推理由原生上下文承接，业务概览由 Topic summary / recent 保存。

## 本地 HTTP 接口

Web 页面与 HTTP 调用共用服务入口。提交消息后先返回持久化回执，Chief 在后台处理：

```sh
curl -s http://127.0.0.1:7433/messages \
  -H 'content-type: application/json' \
  -d '{"id":"msg-1","topicId":"my-topic","text":"读取当前项目 README，告诉我如何启动"}'

curl -s 'http://127.0.0.1:7433/topics'
curl -s 'http://127.0.0.1:7433/messages?topicId=my-topic'
curl -s 'http://127.0.0.1:7433/work?topicId=my-topic'
```

POST `/messages` 把消息提交到指定的 Topic。Gate 页通过 POST `/gate/messages` 进入全局对话。提交返回 `{ inputId, at }`，标识已持久化的输入。GET `/messages` 只返回 Aide 回复与通知，`after=<message-id>` 使用输出消息的 ID 增量读取；输入和处理状态通过会话 SSE 投影展示。重投同一入站消息使用相同 id；用户回答或核对后的业务重试使用新的 id。接收回执不表示执行完成。

已配置事件触发 Routine 后，可提交对应事件：

```sh
curl -s http://127.0.0.1:7433/events \
  -H 'content-type: application/json' \
  -d '{"id":"event-1","sessionId":"me","topicId":"me","name":"docs.changed","text":"项目需求文档有更新"}'
```

该接口唤醒匹配的 Routine，不自动创建 Work。接口面向本机可信调用，没有认证，不直接暴露公网；远程访问方式见 [部署](../deployment.md)。

## 只读 FS

Aide 进程设置 `AIDE_FS_TOKEN` 后，回环客户端可携带同一 Bearer token 向 `POST /fs/query` 提交 JSON。请用随机 token；跨机器调用使用 [SSH 转发](../deployment.md)。关闭入口只需移除变量并重启 Aide。路径属于 Aide 资源目录，省略时从 `/topics` 开始。Personal 对 CLI 和 Codex 开放 `/topics`、`/persons` 和 `/outputs`。Topic 和 Person 目录可读取摘要 `README.md` 和 `notes/` 下的普通 Note。Person 关联的 Topic Note 可从两处读取。Output 可按名称或从所属 Topic 的链接读取、搜索正文。关联链接仅展示主要对象在此视图中可见的材料。

```sh
curl --fail-with-body http://127.0.0.1:7433/fs/query -H "Authorization: Bearer ${AIDE_FS_TOKEN}" \
  -H 'Content-Type: application/json' -d '{"op":"tree","path":"/topics","depth":2}'
```

从源码 checkout 运行 `make -C cli install` 安装独立的 Go 客户端（Go 1.22+）。命令安装到 `GOBIN`，默认在 `GOPATH/bin`。客户端版本由 `cli/VERSION` 独立维护，运行 `aidecli version` 可离线查看。将安装目录加入 PATH 后，可用 `aidecli fs --help` 查看命令。编译好的二进制可直接复制到同平台的 Codex 机器。CLI 读取环境中的 `AIDE_FS_TOKEN`，连接 `127.0.0.1` 的 `AIDE_PORT`（默认 7433）。使用 SSH 转发时填写本地转发端口。

```sh
aidecli fs ls -l /topics
aidecli fs ls -lt /topics/开发/notes --limit 10
aidecli fs stat /topics/开发
aidecli fs find /topics --depth 1 --type d --name 开发
aidecli fs find -l /persons --depth 1 --name '*Alex*'
aidecli fs tree /topics --depth 2
aidecli fs find /topics --type d --name '*路由*'
aidecli fs rg -l '路由决策' /topics -g 'README.md'
aidecli fs rg '路由决策' /topics -g '**/notes/*'
aidecli fs find /topics --type d -g '!notes'
aidecli fs rg '路由决策' /topics
aidecli fs cat -l '/topics/开发/README.md'
```

省略路径时，`aidecli fs ls` 默认列根目录 `/`。服务端默认按完整名称的 UTF-8 字节序升序排列，路径转义和短名称后缀不参与排序。文本模式下，`ls` 默认自动续页并列出当前目录的全部直属条目。用 `aidecli fs ls /persons --limit 20` 最多输出 20 个可见条目。`ls` 每行输出一个可用于拼接路径的 segment，目录以斜杠结尾。名称过长或重名时，路径段可带 `@1234abcd` 形式的后缀。请复制返回的完整路径段。用 `stat` 查看原名。

用 `-l` 获取更多上下文。

- `ls -l` 和 `find -l` 在首行显示类型、[目录项时间](../personal/fs.md#目录项时间)和路径。预览与名称不同时，在下一行缩进显示，最多 80 个字符。时间按客户端本地时区显示到分钟，缺失时显示 `-`。无摘要的 Topic 和 Person 标记为 `[no summary]`，可继续查找其 `notes/`。`ls -l` 也显示可见的链接目标。
- `ls -t` 按时间从新到旧列出目录，可与 `-l` 合用。服务端先对整个目录排序再分页，`--limit` 限制最终显示的可见条目数。旧服务端不支持 `-t`，缺少目录项时间时客户端仍可从详情显示摘要或 Note 的修订时间。
- `rg -l` 先显示文件名和命中摘录，再显示可复制的路径。
- `cat -l` 展示标题和修订时间。多篇摘要分节显示各篇的名称、时间和可见的维护者路径。普通 Note 展示归属、性质和相关人物路径。维护者指写入这份材料的资源，事实出处和核实程度以正文记载为准。

`ls`、`find` 和 `read` 的 HTTP 请求可选传 `details: true`。列表在返回的条目中提供详情，正文只在首页附加详情。`ls -l` 和 `find -l` 可加 `--json` 读取结构化预览。

`cat PATH` 自动续读并输出完整正文，续页时核对版本。读取期间内容有变化时，命令报错，可重新执行。文本 `find` 和 `rg` 自动翻页，`--limit` 限制整个命令的匹配数。两者在累计扫描达到 65,536 项且仍有后续页时停止，在标准错误提示搜索未完成。`--json` 每次返回一页，`--limit` 限制当页匹配数，默认 20，最大 100。单页还受[目录扫描与文件读取预算](../plugin/resource.md#resource-fs)约束，可能不足一页甚至为空。文本 `tree` 自动续页，按指定深度展示子树（默认 2 层）。用 `tree --limit N` 最多展示 N 个可见条目，根节点计入其中。`read` 按页输出，有下一页时在标准错误给出续页参数。需要单页完整响应（含游标）的脚本可加 `--json`，例如 `aidecli fs ls / --json`。原查询带 `--after <next>` 继续列举或搜索，读取长文时用 `--offset <nextOffset> --expected-version <contentVersion>`。命令出错时向标准错误输出原因并返回非零状态。

| op | 参数及返回 |
|---|---|
| ls | 可传 `sort: "updatedAt"` 按时间倒序分页，续页时保留排序选项。返回直属条目和 next，使用返回的 segment 拼接子路径 |
| stat | 检查条目元信息，followLinks 可选 |
| tree | 枚举子树路径，可给 depth、limit、followLinks |
| find | 按 name、entryType 和 glob 查询。name 匹配完整显示名，entryType 取 directory、file 或 symlink |
| rg | 按 glob 选择文件，按 query 搜索文件正文，返回文件路径和首个命中摘录 |
| read | 读取正文。使用 nextOffset 作为下一页 offset，并传回 contentVersion 作为 expectedVersion |

`find --type d/f/l` 分别选目录、文件和软链接。目录包含 `notes/` 等虚拟目录。`find` 和 `rg` 的 `-g/--glob` 可重复，HTTP 传 `glob` 字符串数组。无斜杠时匹配完整名称，含斜杠时匹配相对起点的路径。多个包含条件取并集，`!` 开头的排除条件优先，排除目录会跳过整棵子树。用单引号保护通配符。

迁移到新接口时，CLI 和服务端配套升级。删除 `--kind` 和 HTTP 查询字段 `kind`，原 `--entry-type directory` 改用 `--type d`。原 `--scan-limit` 已移除。找直属子题可用 `find /topics --depth 1 --type d -g '!notes'`。搜摘要用 `rg '关键词' /topics -g 'README.md'`，只查直属子题的摘要用 `-g '*/README.md' --depth 2`。结果指向文件，取父目录可继续查 `notes/`。`stat` 仍显示资源类型。

列举和搜索用同一查询加 `after=next` 续页，空页也可能带 next。无效参数或游标返回 400，访问未获准返回 403，不可见或不存在的路径返回 404，续读版本变化返回 409。

### 本机 CLI 配置

把 CLI 默认值放在 `~/.aide/cli.json`，设置 `AIDE_HOME` 时从该目录读取。保存了 token 的文件须设为 `0600`。示例中的 `caFile` 是相对于配置文件所在目录的路径，仅在使用私有 CA 时填写。

```json
{
  "baseURL": "https://aide.example.net:7443",
  "fsToken": "替换为你的 token",
  "caFile": "devbox-ca.pem"
}
```

配置完成后直接运行 `aidecli fs ls /`。环境变量 `AIDE_BASE_URL`、`AIDE_FS_TOKEN`、`AIDE_CA_FILE` 和 `AIDE_PORT` 优先于文件中的 `baseURL`、`fsToken`、`caFile` 和 `port`。用本机 HTTP 服务时可以只设置 `port`（字符串）和 `fsToken`。

### HTTPS 直连

`AIDE_BASE_URL` 指向 HTTPS origin，例如 `https://aide.example.net:7443`。CLI 在这个模式下向 `/fs/query` 和 `/inputs` 都发送 `Authorization: Bearer <AIDE_FS_TOKEN>`，使用系统证书信任库验证 HTTPS。若代理使用私有 CA，可给 `AIDE_CA_FILE` 指定该 CA 的 PEM 文件作为该 CLI 的信任库。

在 Aide 所在主机运行 HTTPS 反向代理，将已通过 Bearer token 校验的上述两个 POST 路径转发至 `127.0.0.1:7433`。转发 FS 与携带 codexHost 的 Input 请求时保留 Authorization header，Aide 仍验证 token 与回环来源。`POST /inputs` 由代理校验 token，因此公开代理时应把原始 Aide HTTP 监听放在回环或受信网络内。客户端凭证通过进程环境注入。

```sh
export AIDE_BASE_URL=https://aide.example.net:7443
export AIDE_CA_FILE="$HOME/.config/aide/devbox-ca.pem" # 私有 CA 部署
aidecli fs ls /
```

省略 `AIDE_BASE_URL` 时，CLI 使用 `127.0.0.1` 与 `AIDE_PORT`，可配合本机服务或 SSH 转发。

## 外部推送 Input

外部工具通过 `POST /inputs` 提交观察。入口沿用本机可信 HTTP 服务的访问边界。远程调用可使用 [部署文档](../deployment.md) 中的访问方式。

```sh
curl --fail-with-body http://127.0.0.1:7433/inputs -H 'Content-Type: application/json' \
  -d '{"producer":"codex","id":"msg-001","sender":"me","receiver":"codex","relation":"sent","text":"给接收端加上去重","topicKey":"project-42","topicName":"aide"}'
```

Go CLI 也支持从标准输入提交相同的 JSON 对象，成功后输出接收回执。

```sh
aidecli input submit --stdin < observation.json
```

Codex 发送端只选择人主动提交的自然语言和面向人的最终答复，各自作为一条 Input。工具调用与结果、中途进度、模型推理、宿主注入的上下文均留在 Codex。

- 必填 `producer`、`id`、`text`。producer 最多 100 个字符，以英文字母或数字开头，其余可用字母、数字、点、下划线和连字符。事件 ID 最多 200 个字符，正文最多 32,000 个 UTF-16 码元，请求体上限 128 KiB。
- `sender`、`receiver` 是外部系统的参与者名称。`relation` 从 Me 的视角取 `sent`、`received`、`observed`，默认 `observed`。Codex 最终答复另发一条，使用新的事件 ID、交换双方、填写 `received`。
- Codex 可以附带 `codexHost`，例如 `{"installationId":"f882bd7e-d21b-497d-9233-260353667e12","os":"macos","hostname":"macbook"}`。hostname 缺省时传 ip。接收端验证回环来源和 Bearer token，按方向将已有 Me 和该安装对应的 Person 写入 Input.sender / receiver。插件安装 ID 跨 workspace 稳定，每条 Input 保留当时的 host 快照。调用 `aidecli input submit --stdin --authenticated` 可在本机和 HTTPS 模式下携带 token。
- `attention` 可选，使用 Input 已有的 `immediate`、`high`、`normal`、`deferred`。省略时外部 Source 按 `normal` 调度。Codex 插件的提问与最终答复均传 `deferred`，供 Aide 按 Topic 策略批量整理开发材料。对话中交给 Codex 的任务仍由 Codex 承接。
- `topicKey` 可选。由生产者选择稳定的分组键。Aide 按完整字符串匹配，调用方自行决定如何从外部上下文生成该键。可选的 `topicName` 是创建时的展示名。省略 key 时由 Route 判断归属。
- HTTP 200 和 `{"inputId":"…","at":"…"}` 表示 Aide 已接纳。网络超时后按原 `producer + id` 重投，在 Input 或其去重回执保留期间返回首次回执。首次接纳的内容生效，正文相同的独立消息也应各自分配 ID。Input 以 `source/personal.push` 进入现有路由流程。
