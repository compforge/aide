# Gate：全局信息域与行动范围

Gate Topic / Agent 代表 Aide 的全局信息域和行动范围，目前由 Me 与 Aide 独享。Web `/gate` 汇集双方单聊的对话、跨领域认识与工作；Me 在群里 @ Aide、其他人的消息以及 Source 观察仍归领域 Topic / Chief。

## 树与责任边界

Gate、领域 root 与子 Topic 表达同一棵 Topic tree 中的结构位置。Gate 是唯一无 `parentRef` 的 Topic，全局单例使用内置 `id=gate` 定位。`isGateTopic(topic)` 判断是否为 Gate，`isRootTopic(topic)` 判断是否为 Gate 的直接子 Topic；业务代码统一使用这两个方法。领域 root（含 Default）的 `parentRef` 指向 Gate；领域内的子 Topic 结构保持不变。首次启动时创建内置 Gate，后续复用其 UID；创建领域 root 时将 parentRef 指向该 Gate。

物理树表达全局信息范围，执行范围止于各领域 root。每个领域 root 配套自己的 Chief，处理本领域及后代；Gate 跟踪由自己接收的 inputId，并研判留给自己的全局和协调请求。多条请求可以在同一次执行中投递，每条各有自己的研判回执。Route、Weave、领域导航、维护和回收使用“领域 root”语义。Weave 可以在 Gate 下归组多个领域 root，知识吸收止于领域 root。

Gate 保留聊天上下文。转交可通过 Input 追溯；Gate 结合交办 Input 的接纳与投递回执、关联 Work 和原处答复判断进展。旧回答是历史上下文，回答变化中的事实时重新读取领域证据。领域 Note 和 Topic / Person / Address summary 是知识归属；Gate 的 Summary Note 常驻自身职责、持续有效的用户偏好与交办经验，Gate 可以按版本更新它。领域维护由各 Chief 执行。

Gate 不被普通删除、容量回收或空闲 session 释放。Gate 可拥有跨领域 Routine，例如每日简报。新 Task 交给领域 Chief，既有 Gate Work 可继续履行。

## 接收与运行

Channel 先确定作者与会话事实，Personal 决定路由。Web 是本机 Me 的单聊入口；Lark 必须同时满足 Channel 接纳、发送者与配置的 Me 匹配、`chatType=p2p`。Me 在群里 @ Aide 不满足单聊条件。Source 观察和仅有 `relation=sent` 的输入不会进入 Gate。

单聊先记入 Gate，`status.initialTopic` 固定为 Gate。入口的会话坐标用于回复。普通消息按无业务 key 交给 Route，选择一个 domain 或留给 Gate。用户在原入口查看答复。消息保留原 Address 和回复坐标，跨渠道共享连续性不改变投递目的地。

Gate 使用独立 `plugins/personal/gate/agent/`、`gate` Harness、提示词、工具及 `gate:<Topic UID>` 原生 session scope，不组合 Chief Agent。双方复用 Pi、Harness 执行、Input 接纳和会话恢复底座。`harnesses.gate.model` 可独立配置，缺省复用 Chief 的已解析模型；`harnesses.gate.packages` 独立配置，通过 `aide harness sync gate` 安装。

## 查询与交办

每次请求加载 Me 和当前接纳的 Input，按需检索相关领域，不常驻整棵树的正文。查询通常按“Topic → summary 与 Note 目录 → read_note / Work → 原始 Input”展开。引用 Note 保留 UID、版本和分类，预览截断时补读全文。

| 角色与工具 | 职责 |
| --- | --- |
| Gate：list_topics / read_topic、list_notes / read_note | 全局检索领域认识，返回来源链接 |
| Gate：list_inputs / read_input、list_work / read_work | 追溯证据，查询 Task、Routine 或 Ongoing 的进展，按需把 Me 的新信息交回负责领域 |
| Gate：append_input | 协调多个角色时派发子请求，返回可继续跟进的 Input ID |
| Gate：schedule_routine / update_summary | 创建、调整自己的全局 Routine，更新自己的 Summary Note |
| 领域 Chief、Task、Routine：say | 按需使用 respondToInputId 向原单聊地址答复 |

群聊成员是角色。Gate 可以邀请领域 Chief，root Topic 是该角色的投递目标。普通消息由 Route 结合当前事项和最近问答选择承接领域，跨域或未匹配的请求由 Gate 接手。消息开头显式 `@Gate` 指向 Gate，单个 `@名称`（或 root 的 ID、UID）唯一命中时直接寻址该 Chief。模糊或多方请求交给 Gate 协调，副问题独立交办。用户始终留在原来的单聊。Web 输入框以 `@` 开头时可搜索 Gate 和当前 root Chief，近期邀请的 Chief 优先显示。方向键浏览，Enter 选定，Esc 关闭。选择保留 Topic UID，同名角色也可精确寻址。角色头像用于候选、提及、邀请回执和发言。交办成功后，Gate 结束本轮，由 Chief 在原处追问或给出结果；确认需要 Me 介入时再说明具体阻塞。

普通路由和唯一点名都把同一条 Immediate Input 挂到负责领域，来源、身份和首次接收方保留。Gate 主动协调的子请求使用单独的 `aide:handoff` Input。目标 Topic 的 Reconciler 负责唤醒或 steer 既有 Chief；角色自行决定如何执行和答复。转交正文保留用户原话、原始 Input 引用、地址、发送者与回复坐标；Gate 可附此前消息中的仓库 URL 等上下文。首次交办的 Input ID 标识该事项，补充通过 `continueFrom` 指向同一领域的交办并沿用 requestId。连续排队的同一事项可由空闲 Chief 一次接收，各条 Input 独立保留投递回执。同一条用户 Input 转给同一领域时复用投递标识。Chief 结合已有认识研判，当轮答复或建立、更新 Work。Gate 对话按 Output 的 conversation 关联展示领域答复。投递、Work 进度与 Output 送达分别读取对应资源。

Gate Web 在用户消息下展示受邀角色与接收状态，领域回复显示发言角色。Chief 或 Work 的答复经原 Output 送达，Gate 可直接采用，最近邀请及已送达的回答也会进入 Gate 下一轮的上下文。交办经过两个 Topic 调度周期仍未收到接收回执，Gate 在原地址发一次等待提示。终端接收异常、答复投递异常、或本轮结束后仍缺少答复时，Gate 按回执提示；同一消息、同一状态的提醒在重启后保持幂等。

Web Gate 的 Note 和 Work 分页展示跨领域的认识与工作，Gate 名下的 Routine 可以从 Work 卡片点「调整」，修改请求回到原对话，沿用同一个 Routine ID。筛选和补充入口见 [Web](../channel/web.md)。近期转交记录可在 Inputs 按来源筛选。

## 验证

- `tests/gate-handoff.test.ts` 验证转交去重、补充请求与定向回复。
- `tests/pi-agent.test.ts` 的 Gate 场景：真实 Pi SDK 与本地脚本模型驱动 Gate 查询、领域交办、Chief 创建 Task、回报和重启恢复。验证协议及业务链路，不证明真实模型的回答质量。
