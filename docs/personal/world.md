# World · Aide 0.3.0

**Agent = Model + Harness + World**。Model 提供推理能力，[Harness](../harness/README.md) 负责运行一次推理、调用工具和恢复会话，World 决定这一轮面对什么事、能看见什么、能改变什么。

这个名字来自《楚门的世界》。楚门每天走进同一座小镇，昨天发生的事改变了他今天对邻居的理解，身边的人和地方也决定了他可以向谁求证。Aide 借用的是这个视角。一个刚启动的 agent 进入某个 Topic，读到以往留下的认识，看见还在等回复的人和未完成的 Work，也拿到这个位置允许使用的工具。换一个 agent 接班，这些事实仍然成立。

## 从哪里进入这个世界

[所有 Topic 形成一棵树](topic.md#材料归属与处理责任)。Gate 是唯一的 root Topic，处理它的 Chief 称为 root Chief。每个直属孩子都是 domain Topic，处理它的 Chief 称为 domain Chief。各 domain Topic 可继续细分。Input、Note 和 Work 挂在对应位置。0.3.0 为控制唤醒成本，只让 Gate 和 domain 独立接收 Topic 层的工作，更深的 Topic 由所属 domain 的 Chief 承接。这是当前调度策略，树深和知识归属不受两层限制。

| 组成 | 进入后能得到什么 | 持久位置 |
| --- | --- | --- |
| Knowledge | 自己的 Summary Note 随轮加载，普通 Note 先看名称和目录，需要原文时用 ID 读取。Work 记录仍需履行的责任。 | Topic、Note、Work |
| Session / History | 同一职责可以续接原生会话。新 session 从资源恢复当前认识，按需回看事实、答复与办理回执。 | 承担职责的 Topic、Route、Task 或 Routine 的 `status.agent.sessionId`，以及 Input / Output 等资源 |
| I/O tools | Route 可以提交分派，领域 Chief 可以处理领域工作，Gate 可以读跨领域证据并维护全局 Routine。调用时按当前 execution 和目标资源校验。 | Harness 按角色和资源绑定的工具 |

[World 接口](../../plugins/personal/execution/world.ts) 在 Host 按 owner UID 装配。Route、Topic、Task 和 Routine 各自保存 session。秘书为根及直属 Topic 选活，Chief 进入所选 Topic 的 World。Host 根据 Topic 在树上的位置装配 World，绑定该 Topic 的 session、背景读取、职责说明和 I/O。Chief 接受装配好的 World。首次接活、恢复会话以及同一会话收到新 Input，都走相同的 Chief 入口。[Topic World 装配](../../plugins/personal/topic/world.ts) · [Chief 入口](../../plugins/personal/chief/agent/agent.ts)

根的 Summary 记录受理 Me 的全局请求、优先交给相应领域及跟进回复的职责。Gate 从 `/topics` 查找负责的领域。知道名称时用 `find_nodes`，只有职责线索时用 `rg_nodes` 搜索摘要。两者用 `depth: 1` 查直属领域，遇到 `next` 用 `after` 续页。可用 `ls_nodes` 浏览子目录，有摘要时读取 `README.md` 核对职责。交办时对直属领域目录调用 `stat_node`，把所得 UID 传给 `append_input`。需要材料计数、Note 目录、快照或页面链接时仍可用 `read_topic`。引用认识时保留 Note 的 UID 与版本，判断进展时查看最新回执。跨域读取只提供证据，写入工具会校验本轮 execution 和目标。根通过 `schedule_routine` 维护自己承担的周期职责，通过 `update_summary` 修订常驻认识；一次性领域任务交给相应 domain。domain 的 World 提供领域内的 Note、子 Topic 和 Work 操作。[根 Topic 的工具与背景](../../plugins/personal/topic/root-world.ts)

Activation 表达本次唤醒的原因。Input 投递携带 deliveryId、成员身份、origin 和可选 batchId。Task 或 Routine 的 timer 携带原定 dueAt。运行中的新消息在被原生 session 接纳时切换当前材料与工具。World 每次推理前读取当前 Knowledge，权属和工具范围由执行层校验。

### 按路径和按对象读取

`read_node({path})` 按 [Aide FS](../plugin/resource.md#resource-fs) 路径打开一个资源，适合从目录逐层发现对象。它返回当前角色可见的正文、资源引用和版本。Weave 用 `ls_nodes` 找到 Topic 的路径，再用 `read_node` 核实摘要和挂靠依据。需要调整归属时，`group_topics` 使用这次读取的 `ref.uid` 和 `contentVersion` 校验判断依据是否仍然有效。

已知对象 ID 或 UID 时，Chief 可以用 `read_topic`、`read_note`、`read_work` 等专用工具获取业务详情。两种读法都在资源正文首页附上当前节点的[近期评论](comment.md#评论随正文返回)。`stat_node` 只查看目录项和元信息。读取、评论和修改分别按当前角色的权限校验。

## 一条请求的去向

Me 在 Gate 说「把仓库下载到 devbox」。接收时 `status.initialTopic` 和 `status.topic` 都指向 Gate。Route 若选中开发环境 domain，便把同一条 Input 的 `status.topic` 改挂到该 domain。Chief 用自己的工具执行，在原对话返回路径和 commit。Gate 由 `initialTopic` 找回这条消息，由 Output 回执得知用户是否收到结果。收到领域答复或追问后，Gate 让领域继续说。超时或交付异常时，由 Gate 在原处交代状态。

如果 Me 说「每天给我一个跨领域简报」，Route 可以把 Input 留给 Gate。Gate 在自己名下创建 Routine，记录指令、时区和触发条件。Routine 到点后读取当时的领域资料并回报。Me 后续调整简报时，可以更新同一项 Routine。两种请求从同一入口进入，交付责任分别落在 domain 和 Gate。[路由](route.md) · [Chief 的交办与回复](chief.md#单聊中的交办与回复) · [Work](work.md)

## 用 Summary 试验 RSI

先选一条能从结果判断的纠正，例如「晨报优先列出仍等我决定的事项」，并保留原始纠正与之前的晨报。Gate 在自己的 Summary Note 中写下适用范围，后续 session 可以在没有旧对话的情况下读到这个版本。有稳定跨次交付要求时，同时更新相应 Routine 的工作指令。

要判断更新 Summary 本身有没有改善行为，固定模型、Harness、工具、输入样本和 Routine 指令，只改变 Summary。用两组新 session 分别重放同一批问题，记录 summary 版本、实际工具调用和最终 Output。至少包含一个应当采用新规则的例子和一个应当沿用原处理方式的例子。回执能证明写入与读取发生过，改进幅度由这组对照结果判断。
