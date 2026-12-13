# Lark Channel

Lark Channel 把机器人单聊和群内 @机器人的文字接到现有 Personal 请求入口，再把持久消息送回原聊天。它是当前两个 [Channel](README.md) 之一，负责平台协议、收发记录和重连；Chief 负责接话与判断，Task / Routine 由 Personal Plugin 推进。

机器人接收发给 Aide 的消息。以用户身份观察单聊、群内提及和本人发言的配置见 [Lark 消息观察](../connector/lark-messages.md)。

实现位于 `src/channel/lark/`：`index.ts` 负责 Channel 生命周期与收发，`client.ts` 封装 SDK，`card.ts` 负责进展卡片。

## 配置机器人

1. 在 [Lark 开发者后台](https://open.feishu.cn/app) 创建企业自建应用，开启机器人能力，设置应用可用范围。Aide 使用单一执行身份；同一应用内的单聊与群聊共用服务端 CLI 能力和凭据，会话划分不提供权限隔离。
2. 开通应用权限 `im:message.p2p_msg:readonly`（读取发给机器人的单聊消息）、`im:message:send_as_bot`（以应用身份发送消息），以及 `cardkit:card:write`（创建与更新流式卡片）。Channel 不依赖 lark-cli 的用户登录态。
   需要群内 @ 接入时，再开通 `im:message.group_at_msg:readonly`（获取群组中用户 @机器人的消息），并将机器人加入目标群；无需开通读取群内所有消息的权限。
3. 在 Web「接入」新增 Lark 渠道，填写机器人 App ID / App Secret；也可以在 `config.yaml` 的 `channels.<实例标识>` 中配置。保存后重启 Aide。配置文件权限应为 `600`，凭证不要提交到仓库或发到聊天中。完整示例见[配置](../configuration.md#沟通渠道)。

4. 在日志看到 `Lark WebSocket connected` 后，在开放平台的“事件与回调”选择“使用长连接接收事件”，订阅 `im.message.receive_v1`。
5. 发布应用版本，使权限、机器人能力和事件配置生效。Lark 中找到机器人，发一条文字消息。

服务命令：

```sh
systemctl --user restart aide
journalctl --user -u aide -f
```

本地运行同样读取 config.yaml。未配置 Lark 实例或实例 enabled 为 false 时不启动对应机器人；可以配置多个不同应用的实例，每个应用只配置一次。HTTP 服务仍监听本地，不需要暴露公网。需要代理时配置服务的 `HTTPS_PROXY` / `HTTP_PROXY`；WebSocket 也会使用代理。

同一个机器人应用只运行一个消息消费者，避免多个 Aide 或其他机器人程序竞争事件。参考 Lark 官方的[事件订阅配置](https://open.feishu.cn/document/server-docs/event-subscription-guide/event-subscription-configure-/request-url-configuration-case)、[接收消息](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive)和[发送消息](https://open.feishu.cn/document/server-docs/im-v1/message/create)。

## 收发与恢复

单聊使用 `lark:<appId>:<chatId>`。普通群消息按 `lark:<chatId>` 定位，群话题按 `lark:<chatId>:thread:<threadId>` 定位。
同一应用、聊天和话题的用户身份 Source 与机器人 Channel 共用同一组候选 Topic，不同群话题分别保存上下文。
新建来源 Topic 优先显示群名称；群话题附带首条接纳内容的简述。Channel 在事件持久化之后、提交业务 Input 之前，通过现有 SDK 的 chat.get 读取群名，保存为 observation.chatName，并由 TopicLocator 提供初始名称。名称查询沿用 SDK 客户端和 15 秒超时；按群缓存 5 分钟，最多保留 256 项，包括失败结果。可开通 im:chat:read 供机器人读取群名；无权限、名称缺失或查询失败时正常接收消息，沿用正文预览名称。群改名时，仍沿用旧群名的普通群 primary 可跟随更名。已整理的标题、线程标题和同级重名冲突时的标题保持不变。名称不影响来源 key 或回复地址。
完整规则及创建、采集和回复地址的区别见 [Topic 创建与归属](../connector/lark-messages.md#topic-创建与归属)。
可在网页左侧选择该会话，或使用 `/?topic=<编码后的 Topic ID>` 查看消息与工作，实际 ID 可从收消息日志取得。

服务启动时通过 Lark `/bot/v3/info` 获取当前机器人的 `open_id`。群消息只有在 mentions 中精确包含该身份时才接收，SDK 负责去掉本机器人的 @占位符并保留其他成员的显示名称。普通群消息、@其他机器人、@所有人及机器人发送的消息均忽略；不会将普通聊天注入 Chief 上下文。群内追问的回答也需要 @Aide。

身份查询失败时日志提示群接入已禁用，单聊继续可用；修复访问条件后重启服务重新解析身份。过滤原因写入 debug 日志，接收日志包含 chatType、messageId 和 topicId，不记录消息正文。

入站事件先保存到 `AIDE_HOME/channels/` 再确认接收，后台依次交给 Aide，避免模型响应超过平台回调时限。Lark 消息 ID 用于去重；未处理的收件在重启后继续。消息提交后异步处理，Chief 失败会保留提示，等待用户核对后新发消息明确重试。已进入业务执行的中断仍遵循 `uncertain` 规则，不自动重放。

出站包括 Chief 回复、业务追问、Task 结果和 Routine 通知，由 Output Reconciler 按资源协调检查、发送和退避重试；不同 Output 可并发，Channel 不轮询业务消息。长文本分段发送，每段单独记录送达。Output.spec.target 记录发送意图；披露检查后的 status.delivery.target 确定实际发送应用与收件目标：普通群回复使用 chat_id，话题内回复保留原消息位置（见下文），默认联系 Me 使用同一应用下的 open_id。后者直接调用 message.create(receive_id_type=open_id)，无需先有私聊或查询聊天历史；网页和其他应用的 Output 不会被转发。群进展沿用流式卡片；业务 Output 经统一 Reconciler 调用 Channel transport 投递到所选群或话题位置。

投递记录按消息 ID 保存，不依赖时间游标，避免遗漏稍后写入的消息。发送失败或进程在发送后落盘前退出时，重试沿用相同的 Lark `uuid`。平台的去重窗口有限，超过窗口后仍可能重复送达，不能保证端到端 exactly-once。收发历史暂不自动清理，适用于单用户原型。

## 过程反馈与最终答复

Lark Channel 使用 CardKit JSON 2.0 卡片，内容来自 Output Reconcile 选定的实际 Stream。
Chief 为 Immediate Channel Input 提前创建 Output，以批次追加 think/text；Channel 不再旁路读取 Harness 投影。
私密 Me 地址可展示进行中的内容；外部地址等 Stream 结束并通过完整披露检查后才发送。

卡片正文直接使用顶层 Markdown；同级“查看过程”折叠面板默认收缩，标题显示处理状态与工具调用数量，展开后查看已获准披露的阶段说明及工具记录。没有“回答”折叠容器或重复正文预览。中断提示在正文中保持可见。
增量更新只修改稳定 ID 的正文、过程文本及过程标题；不重新设置 expanded 或替换子组件，保留读者的展开选择。每 750ms 合并一次当前内容，复用官方 SDK 客户端、凭证和超时。
卡片 ID、发送 UUID、递增 sequence 与已确认组件内容持久化，重启或重试继续同一卡片。
回复使用 Output 实际目标中的 replyToMessageId，保留原消息位置。

可选环境变量 `AIDE_WEB_URL` 指定 Me 可访问的 Web origin（例如 `https://aide.example.com`，不含路径、查询或凭证）；未配置不显示链接。只有实际目的地通过私有 Me 场合校验时才在过程面板附“在 Web 查看完整过程”。链接绑定 Output 的 conversation UID 与真实 executionId；Gate 接收的领域答复打开领域执行。群聊和其他人的私聊不附链接，也不读取 Gate 私有过程。

Stream 结束后关闭 streaming_mode，最终更新成功才返回回执；Output 的 delivered 还要求确认最后一个 seq。
更新失败交给 Output 重试，不把成功创建卡片当成送达。正文超过卡片预算时，卡片显示前缀，剩余正文按稳定 UUID
分段补发，确认全部成功才结束投递。卡片预算包含序列化 JSON 的转义开销；完整内容保留在 Stream / Web。
中断的 Stream 显示中断状态，Output 记录 failed。

需要额外开通 `cardkit:card:write` 并发布应用，客户端需支持 Card JSON 2.0。协议依据：[创建卡片实体](https://open.feishu.cn/document/cardkit-v1/card/create)、[流式更新文本](https://open.feishu.cn/document/cardkit-v1/card-element/content)、[更新卡片配置](https://open.feishu.cn/document/cardkit-v1/card/settings)、[批量局部更新](https://open.feishu.cn/document/cardkit-v1/card/batch_update)、[全量更新](https://open.feishu.cn/document/cardkit-v1/card/update)。

## 话题内回复

群话题的 Input 引用按 chatId 归一的 Address，另存原消息 ID；say 回复该 Input 时，Output 保留这个位置。投递使用原生 SDK 的 message.reply 与 reply_in_thread，按 Output 分段生成稳定 UUID 并保存回执。普通群消息、私聊和按 open_id 主动联系仍走对应的发送路径。Topic key 决定信息归属，回复地址决定实际投递位置，两者分别保存。


## 出站失败与频控

业务 Output 的发送由 Lark 适配器将 HTTP 429、接口频控码 99991400 和群频控码 230020 转为可重试拒绝。
优先遵守响应头 `x-ogw-ratelimit-reset`（秒）及 `Retry-After`（秒或 HTTP 日期），同时有效时取更晚的时间；
缺失或非法提示交给 Output 控制器退避，不在 Channel 内等待或重发整条消息。
已知权限拒绝转为永久失败，网络超时、服务端错误及缺少 message_id 保持结果未知。
错误码依据[消息常见问题](https://open.larksuite.com/document/server-docs/im-v1/faq)、[通用错误码](https://open.feishu.cn/document/server-docs/api-call-guide/generic-error-code)和[频控策略](https://open.feishu.cn/document/server-docs/api-call-guide/frequency-control)。

Output 重试继续使用稳定的分片 UUID；已持久确认的分片不重发，后续分片失败不会提前确认整个 Output。
适配器报告安全诊断，不透传 SDK 自由文本、响应体或凭证。完整生命周期见 [Output 投递与恢复](../personal/output.md#投递与恢复)。

发送前由 [Address](../personal/address.md) 的 muted 控制 Aide 能否发言；进度卡和 Channel 固定错误提示也遵守此设置。禁言期间原计划回复保留在 Web Output。新发现的外部场合默认禁言，在 Web Addresses 页面解除禁言后仍须通过披露检查。

引用消息的 `parentId` / `rootId` 随 Input 保留，Chief 可按需读取原文；详见[引用消息读取](../connector/lark-messages.md#引用消息读取)。

事件的 `mentioned_type` 区分真人与机器人；适配器保留 mention 的占位符、open_id、姓名和类型，Personal 只为明确的真人发现 Person 与联系 Address，不额外请求通讯录权限。协议来源：[接收消息](https://open.feishu.cn/document/server-docs/im-v1/message/events/receive.md)。缺少类型的 mention 保留证据，不猜测身份。私信中的 mention 与群聊一样使用 SDK 转为可读名字，原始对应关系仍可从 Input observation 回查。

## 验证与边界

发“先问我的称呼，收到回答后写一句问候”，应收到 Chief 追问；回复称呼后收到问候，无需创建事项。需要验证持久工作时明确交办 Task，并核对工作状态和结果。再交办一个定期检查任务，关闭网页后等待 Lark 通知；重启 Aide 后，已送达消息不应重新发送。

自动测试覆盖真实 Plugin Worker 下的单聊问答，以及收件恢复、去重、异步通知、发送失败补投和消息隔离；SDK 传输使用替身。长连接建立、应用权限和真实 Lark 投递必须用已配置的机器人验收。`/health` 成功只证明 HTTP 服务存活，`channel started` 也不等于连接成功。

当前接收用户单聊文字与群内 @本机器人的文字；已寻址的非文字消息或空文字会提示改发有效文字。Codex 的原生工具授权和 Hook 信任仍到网页处理；Lark 文字不会被当作这些授权的自动确认。图片与卡片入站、多账号和通用 Channel SDK 暂不提供。

Chief 通过 say 提问，用户在原聊天回复形成新 Input，群内回复仍需 @Aide。消息不会自动转换为确认结果；Chief 根据上下文理解。Hooks 信任和工具权限仍通过网页 Approval 处理。详见 [Personal](../personal/README.md)。

流式协议测试覆盖真实 SDK 请求、积累文本与递增序号、问答续轮、重启去重、更新失败重试、超长答复，以及真实 Harness 事件写入 Stream 的思考和正文增量；网络与模型使用替身。正文使用原生 Markdown，卡片代码没有独立搜索开关；消息搜索与客户端内查找能否命中正文，需要在真实 Lark 客户端单独验收，不能仅以默认展开推定。真实效果需在已授权机器人上验收：发起需多次工具调用的问题，观察处理状态、思考和正文变化，完成后检查过程折叠、最终答案不重复，再验证追问和中断。

群聊自动测试覆盖真实 SDK mention 解析、精确身份匹配、清理占位符、其他人名保留、并发重复事件、重启恢复与群/单聊隔离。真实验收还需在目标群 @Aide，核对事件收到、进入 Chief、卡片送回原群；随后发送不 @、@其他机器人和 @所有人的消息，确认不触发新的 Chief 输入。截图或替身测试不代替这项群聊现场验证。
