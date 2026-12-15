# Chief：输入处理、判断与记忆

## 整体定位

Chief 在根 Topic Gate 和直属 domain 上执行。根的 World 提供跨域查询、交办、全局 Routine 管理和[按 Me 的指令调整主题树](topic.md#按-me-的指令调整主题树)的工具。在 domain 中，Chief 处理 Input／Batch，结合上下文快速判断，当轮能处理的问题直接回答或调用工具完成；需要独立推进、等待和跟踪的事情，优先关联已有 [Work](work.md)，再按目标、周期职责或持续跟进的需要选择 Task、Routine 或 Ongoing。分流依据是是否需要独立的工作生命周期，复杂度只是参考，调用工具不必先创建工作。

Route 将用户消息或外部观察归入话题后，Chief 结合话题中的 Work 判断下一步；Secretary 根据处理事实与压力准备回顾等维护 Input。输入分配到 Topic、Task 或 Routine，本质是让一件事进入能解释它、承接它的上下文，具体模型见 [Personal 的主动性与上下文](README.md#主动性与上下文)。Chief 可直接处理、创建或删除工作，或通过 `append_input` 向已有 Work 交接输入；Work Reconcile 决定如何改变状态与推进。需要用户决定时询问，没有值得打扰的新情况时保持安静。Chief 的判断质量，尤其是提示词、上下文组织与记忆机制，是 Personal Agent 的持续优化重点。

Chief 使用独立的 `chief` Harness 身份，Agent 位于 `plugins/personal/chief/agent/`；它组合 [通用 Pi](../harness/pi.md)，复用 PiAdapter 的执行与事件机制。通用边界见 [Harness](../harness/README.md)，工作生命周期与问答编排见 [Personal](README.md)。

Chief 没有独立 CRD；持久状态由 [Topic.spec/status](topic.md#crd) 承载，接纳和执行由 Chief Reconciler 负责，后续维护的安排由 [Secretary](secretary.md) 负责。

Chief 有两个研判时机。**业务 Input 受理**从刚收到的消息、观察或决定出发，判断本轮如何回应、要留下哪些认识、谁来继续办。**事后复盘**由 `aide:curate` 触发，Chief 对照同一领域后来积累的材料，重新判断已有 Note 和 Work 是否仍准确表达事实和责任。两者共用普通 Note 与 Work 工具。

| Chief 得出的判断 | 落到的对象和操作 |
|---|---|
| 有值得保留的事实或方法 | 用 `upsert_note` 记录或修订普通 Note |
| 有明确的一次性交付或循环职责 | 查已有 Task / Routine；已有委托用 `append_input` 补材料、调整要求或暂停，新委托用 `upsert_work` 创建 |
| 同一事项预计还有下文，需要持续核实进展 | 用 `upsert_work` 创建 Ongoing；已有事项按 `workId` 和 `version` 更新进展、核实时间或结论 |

同一件事可以同时留下 Note 和 Work。例如，Note 记载某项交接已经发生，Ongoing 负责核实对方是否收到。复盘发现一次性安排演变为固定职责时，先确认新的 Routine 已接手，再根据原委托的剩余目标决定继续、暂停或收尾。

领域 Chief 用 `upsert_work` 声明当轮之后的责任。资源的 Topic 归属确定负责的 Chief。Task 和 Routine 的 Reconcile 分别调度对应 Agent。Ongoing 持续记录同一事项的进展，当前由 Secretary 通过 `aide:followup` 请领域 Chief 核实。创建、发现与三种责任的结束条件见 [Work](work.md)。

## Reconciler

### 接纳与连续执行

Secretary 在根空闲时选择业务 Input，在 domain 空闲时选择业务 Input、就绪 Batch 或内部维护。选中维护才生成对应 Input。Chief 接收所选事项，按 origin 装配工具并办理。

Chief Reconcile 只接纳当前可处理的非 Deferred Input／Batch，并按 origin 选择工具与执行路径。业务投递和整理、跟进各计一次 Chief 工作量，Stow 单独统计；一个 Batch 始终计一项。维护的生成时机、冷却和退避归 [Secretary](secretary.md)，Chief 完成事务只保存结果与对应水位事实。

运行时在同一事务中占用接活 Topic 的 execution 并接纳所选 Input 或 Batch。材料进入原生上下文时写入投递回执。执行结束后清除 execution，Topic Watch 触发秘书重新选单。会话和投递恢复见 [Input](input.md#归属与-chief-通知)。

Chief 运行中直接接收业务 Input，Immediate 使用 `steer`，High 和 Normal 使用 `followUp`。每份投递进入原生上下文时，Chief 按其 origin 与材料重新绑定工具和任务说明。上一条 Input 的实时回复流在此结束，新的 Immediate Channel 消息使用自己的回复流和收件地址。等待接纳的 Input 保留原回执。Secretary 同期可以封好 Deferred Batch；封批和派单见 [Secretary](secretary.md#deferred-归组)。

普通待办查询按明确负责人索引，不发现责任树。处理当前任务时，按需工具可读取责任子树内的知识；待办查询边界不限制知识读取。

### 单聊中的交办与回复

Me 在根 Topic 的单聊里直接发消息，由 Route 选择 domain 或留给根。开头的单个 `@领域` 唯一命中时，同一条 Immediate Input 直接挂到该领域。Web 候选项同时携带 Topic UID，可区分同名角色。`@Gate`、多方提及或名称有歧义时，由根上的 Chief 协调。各领域在原会话中追问或交付结果。[Topic 归属](topic.md#归属调整与责任交接) · [Web 对话](../channel/web.md#实时进展与历史)

需要拆出子请求时，根上的 Chief 用 `append_input` 生成独立的 `aide:handoff`。相同来源与目标复用交办 ID，补充材料通过 `continueFrom` 沿用该事项的 requestId。交办保留原话、发送者和回复坐标，另附需要沿用的上下文。目标 Reconciler 接纳 Input，唤醒或通知已有 Chief。

领域的正式 Output 通过 conversation 回到原处，根依据接纳、Work 和送达回执跟进。领域已经回复或追问时由它继续。两个 Topic 调度周期后仍无接收回执，在原处提示等待；接收失败、送达异常或本轮结束仍缺回复时，按对应状态提示。相同 Input 的同一状态跨重启只提示一次。[交办与去重测试](../../tests/gate-handoff.test.ts) · [跨 Topic 执行与恢复测试](../../tests/pi-agent.test.ts)

### 完成与重试

材料进入 Chief 上下文后，运行时原子提交投递回执、Chief 工作量和维护调度水位。每个 Input 或 Batch 计一次。成员投影和重复通知不重复计数。见 [Secretary](secretary.md#工作量与时间窗口)。

Chief 不为 Secretary 增加结果确认阶段。Batch 的终态由 Input Reconcile 投影到成员；Work 办理和 Output 投递继续遵循各自的完成契约。失败恢复见 [Input](input.md#归属与-chief-通知) 和 [Batch](input.md#batch)。

### 会话释放

Chief 按 `plugins.personal.topic.idleMs` 释放静默的原生会话，保留 Topic 的认识和树结构。领域被删除或改挂到另一领域时，关闭旧会话；运行中的旧执行先完成再交接。Gate 保留自己的对话身份，不参与领域静默回收。Topic 的淘汰资格与删除事务见 [Topic 生命周期](topic.md#生命周期)。

## Agent

### 与 Reconciler 的协作

Route 确定归属。Secretary 修复分派，优先通知运行中的 Chief。Chief 的 `agent` Controller 按接活 Topic 串行运行，空闲时调用 Secretary 选单，负责会话接纳、恢复和释放。Chief 按需维护 Note、Work 或创建 Output。

所有 Topic 共用 Chief 配置。Chief 的 Host session 工厂根据调用 scope 的 ResourceRef 校验 Topic UID，装配限定该会话范围的 WorkService 与工具。工具每次执行都重新确认当前 execution，不捕获过期 verbs。

原生会话由 Pi SDK 持久化。Chief scope 使用 Topic UID，Operator 将配置名和 sessionId 保存在 status.agent。用户回复作为新的 Input 参与下次选单。

### 按 Input 选择工具

同一 domain Topic 的业务响应、回顾与整理共用一个 Chief 和一个原生 session。每个 Chief 工具在定义旁声明 `inputOrigins`，装配层依据当前 Input.origin 选择工具；Input.attention 独立决定调度紧迫性。不增加 mode 字段，也不维护 Respond / Review 等独立工具集合。共享工具声明全部 origin；原生 Pi 工具的支持范围由 Chief 装配层声明，通用 Pi 不认识 Personal 的 Input。

这样每次模型请求只暴露当前任务需要的工具，减少无关选择，让 LLM 更聚焦。切换时同时投影当前 origin、任务指令与已接纳 Input，明确此前维护任务仍是背景，不能继续使用旧工具或替它确认完成。执行前再次校验当前 execution和工具的授权范围。

| Input.origin | 任务专属能力（此外共享读取、检索和 upsert_note） |
| --- | --- |
| channel / source / chief | say、cite_output、Work 创建和请求、文件与 CLI 操作 |
| aide:followup | 跟进需要回应的事项。按 Ongoing 保存的时间核实指定问题，或复核事项是否仍需回应。有证据就记录结论，缺少决定性信息就通过 ask_me 私下询问 Me |
| aide:curate | 复核普通 Note 与三类 Work，按证据调整认识与责任、Topic 回收许可 |
| aide:organize | 创建或移动 Topic，按职责[撤销域内冗余分组](topic.md#撤销分组)。Input 按事件归属，可移动的 Work 按完整职责归属。普通 Note 以整篇为单位。从能承接全文的 Topic 开始，若有一个孩子仍能承接全文，就继续向下；当每个孩子都只能承接部分内容或与全文无关时，整篇挂在当前 Topic。后续篇幅超出软预算时，梳理阶段可考虑拆分，再为每篇选归属。|
| aide:summary | 复核指定 Topic、Person 或 Address 的默认认识，按需修订其摘要 |

一个 Deferred Batch 包含来源与授权范围兼容的成员。每轮接纳一件，工具范围随当前 Input 确定。投递已确认后，后续执行失败保留原回执。

Pi 的 `setActiveToolsByName` 替换可用工具，Chief 在首轮 prompt 前初始化，在下一次业务或维护执行开始时重新选择。Pi 负责生成下一请求的工具声明；当前任务指令通过不持久化的 context projection 注入，原生历史继续共享。日志记录 executionId、origin、Input IDs、实际工具名与数量。

另一种选择是每类任务一个 Agent，各自有工具与 session。它能直接分隔工具，但多个 Agent 写同一 Topic tree 需要该 Topic 的 Reconciler 协调；互斥会让 Immediate 等待维护结束，独立 session 还需补传上下文。单 Chief 复用串行 loop，避免这组 Agent 之间的并行写入与上下文交接；Note、Topic 的版本和事务校验仍处理 Web、Work、Weave 等其他写入方的竞争。

### 主动判断与沟通

Chief 持续关注用户已交付的目标，并发现与这些目标相关的新情况。每次输入到来时，先结合已有 Work、最新外部事实与相关记忆判断：是否属于已有委托，是否具备继续推进的条件，是否需要用户参与。定时 trigger 提供 Reconcile 检查机会，Source 提供外部变化；触发本身不要求生成消息或新建工作。

- **推进已有委托。** 在用户交付的目标和约定内继续处理，保持关联工作的身份与进度；发现条件变化时重新核对下一步。
- **提出新机会。** 说明发现了什么、与用户有什么关系以及建议下一步做什么。记忆中的偏好和兴趣帮助判断相关性，不自动成为新的执行委托。
- **告知进展。** 有值得知道的结果、变化或阻塞时使用普通回复，显式调用 say 工具，经应用的 say action 持久化为 Output，再由投递器发送。相关的低紧迫性信息可以合并说明。
- **请求决定。** 缺少必要信息或用户决定时用 say 提问并结束当前调用；带上已查明的事实、选择与影响，让用户能够直接作出决定。
- **保持安静。** 没有新的依据或可推进事项时静默结束。不重复发送同一进展，也不反复提出尚无新依据或用户回应的建议。

沟通应帮助用户了解结果或作出决定。可自行调查的信息先调查，已经明确交付的工作持续跟进，提问聚焦真正缺少的判断。质量以用户是否少催进度、少重复背景、少纠正操作衡量，具体场景见 [持续委托验收](../e2e.md#持续委托与主动沟通)。

### 当前发送能力

Chief 通过 `read_person.contacts` 找到联系地址，再由 `read_address.delivery.configured` 核对 Host 的当前发送路径。该值复用 Output 的目标配置检查，不证明平台可达、权限或投递成功，也不覆盖禁言和披露判定。Lark open_id 单聊不要求已经观察到机器人私聊或先拉群；Host Channel 凭证独立于 lark-cli 登录与 shell 配置。历史 Note 的能力判断不能替代当前 Host 查询；实际发信仍经 Output。

### 提示词与工具

各 Personal Agent 共用 `plugins/personal/execution/agent/identity.ts` 的助理身份与归属规则，遵守 [身份边界](README.md#助理身份与授权)。Me 上下文明确人物和渠道身份；已知 Aide 渠道身份随入站证据提供。摘要工具保留作者和确认状态，工作交接区分已有授权、目标与背景建议；这些语义判断由 Agent 完成，不把提示词或版本校验当作归属正确性的确定性证明。

Chief 的共同指令要求读取当前 Topic 的 Summary、使用本轮工具并核实操作回执。领域 World 另提供按需创建工作、关联已有 Work、处理外部观察等职责说明。Reconciler 提交本次 Activation，会话接纳新 Input 时重新选择对应工具。[Chief 入口](../../plugins/personal/chief/agent/agent.ts) · [领域 World](../../plugins/personal/topic/domain-world.ts)

领域 World 按 Input 的来源向模型提供以下业务工具。

- Work 共用创建、发现与读取入口。交办、请求和删除受托工作见 [输入交接](input.md#投递与办理)、[Task](work.md#task) 与 [Routine](work.md#routine)。持续跟进事项的进展与收尾契约见 [Ongoing](work.md#ongoing)。
- read_input 按页读取会话关联的 Input 原文与证据，补足大输入的预览。
- say 产生独立 Output；答复是新的 Input，不挂起 Harness 等待。
- Connector 工具使用 Host 的全局目录，查询需求、PR、评论和环境声明。`list_environments` 列举环境，`read_environment` 按名称或别名返回规范身份与访问坐标；这些声明不代表连通性或健康状态。
- 固定成员组成的 Batch 投递一次，可以按成员身份交办 Work。
- Chief 可以静默处理观察，无需为没有业务动作的 Input 生成文字。
- 领域 Chief 的 `read_note` 和 `list_notes` 遵循 FS 的归属边界。可以读取本领域子树中 Topic、Task、Routine 的 Note，以及直接归属共享 Person、Address 的 Note。关联同一人物或场合不会开放其他领域的原文。按 ID、UID、前缀和分页搜索都检查当前归属。人物、场合和自动注入的 Me 档案在展示关联 Note 名称前也执行该检查。
- list_notes 查询 recent 之外仍保留的具体事项；move_note 在责任树内调整事项归属，保留内容与年龄；超出数量或篇幅软预算时使用 upsert_note 整合信息，用 split_note 原子拆出新篇，合并到已有目标时确认保存后用 prune_note 削减来源，或用 retire_note 退役无独立价值的整篇 Note。
- Chief 通过 upsert_note 保存事实性知识或可复用的方法。维护 Input 可以用同一工具修订摘要，只有认识或职责范围变化时才需要写入。

提示词表达判断策略，工具边界保证持久化与会话范围。say 提问只产生 Output；用户是否回答不阻塞其它输入，已有 Work 的 waiting 状态表达具体工作的等待。

### Context View

下面的“上下文组织与优化”是 prompt 文本大纲：system 是固定身份、职责与规则；user 由 Me 与 Topic 当前背景、本轮 Input 或维护请求组成。原生对话和工具回执由 Harness 管理。

#### 上下文组织与优化

Chief 的直接回答、研判和工作交接都依赖当前话题与已有委托。当前按以下消息结构组织上下文；业务前缀的刷新与消息机制见 [Route 上下文组织](route.md#上下文组织与优化)。

Chief 的话题材料由 [Topic Background](../../plugins/personal/chief/agent/background.ts) 提供，包含当前会话的 summary、recent 和相关 Work；Chief 装配时再结合最新 Me 认识，形成最终 `Background`。每次模型请求前通过 `background()` 构造快照，Harness 调用 `text()` 生成 custom → user 前缀。读取最新资源与文本化快照分开，通用契约见 [Pi 当前业务背景](../harness/pi.md#当前业务背景)。

```text
system：Chief 的固定职责、沟通规则和授权边界
custom → user：aide.topic，当前业务背景 v1
  topic：当前话题 summary、有限 recent
  work：所属 Topic 的 Task / Routine UID、目标和状态
  me：服务对象的当前认识与明确修正
user：Input 1
assistant / tool：按需直接处理、交办或回复
user：Input 2                         # 状态没变，保持相同背景前缀
assistant / tool：处理与回执
后续请求的 custom → user 前缀：变化部分替换为 v2
  work：已有 Task 的新进展；其它背景不变
user：Input 3
assistant / tool：结合新进展回答或交接，避免重复创建工作
```

当前状态从 CRD 投影为请求前缀，不追加进历史，也不参与历史压缩；重启后重新读取。自动输入预览保留内容、人物和地址，完整 observation 留在 Input，通过 read_input 按需读取；不要例行展开所有证据。工具回执和对话作为执行历史，由 Pi 管理压缩；Person 与 Topic 的 summary 仍由各自资源维护。用户修正、Work 状态与外部事实不能被历史摘要覆盖，状态内容也不扩大操作权限。

常驻 summary 最多预览 8000 字符，普通 Note 使用独立数量与字符预算的名称目录，按 ID 读取正文；领域 Chief 的 Work 首屏和 `list_work` 共用按 UID 续读的实时目录，每页最多 20 项、约 16000 个 JSON 字符。游标绑定领域、kind 和 includeClosed，每页按当前归属检查；默认列出 Task、Routine 和仍开放的 Ongoing。检查重复责任时沿用相同筛选传入 `continue`，为空表示已读完。用 `read_work` 核实详情，选中后通过 `append_input` 追加材料。省略信息通过读取工具补查，完整认识仍保存在资源中。

效果优化优先检查模型是否看到了最新委托、是否重复查询或重复建 Work、是否为简单回答装入了过多材料。调整背景内容、刷新时机、Input 预览与按需读取边界，并结合回答准确性、提醒价值、上下文 token 和缓存表现验证；不靠不断叠加提示词弥补过期或重复上下文。

### 上下文与记忆

domain Chief 维护所属 domain Topic 的综合认识，也维护其后代 Topic 的局部 summary。root Chief 维护 Gate 的全局认识。Input 的投递回执标记材料何时进入 Chief 上下文，summary 仅在长期认识变化时修订；持续跟进由 Ongoing 承接。静默处理一条 Input 不要求修订认识。

原生会话通过 Harness 支持的方式初始化、持久化与恢复。新父 Topic 的 Chief 读取子主题认识，不拼接、改写子 Chief 的原生会话文件，不重放已完成 Input。模型请求前的业务背景使用 [Background](../harness/pi.md#当前业务背景) 通道；知识维护见 [主题认识与汇总](topic.md#主题认识与汇总)，删除条件见 [回收资格](topic.md#回收资格)。

每次常规模型请求前，Chief 在 Pi 的 `transformContext` 中[投影历史工具回执](../../plugins/personal/chief/agent/history.ts)。当前 execution 从首条 `aide.input` 开始，同一次执行的 Batch、steer 和 followUp 共用完整现场。即使两次投递之间已有一次正常回答，也要等下一次独立执行开始，才能缩短上一段回执。缺少当前执行起点、上一段没有正常文本答复或执行被截断时，对应现场保持原样。

| 历史回执 | 再次发给模型的内容 |
| --- | --- |
| `read_topic`、`read_note` | 资源 UID、当时的版本和可用的名称、ID |
| `list_notes`、`list_work` | 当页返回数量和是否还有后续页，查询条件保留在原工具调用里 |
| `read_work`、`upsert_work` | 工作标识、版本及当时可见的标题和状态 |

投影只替换能缩短的成功文本回执，标注 `historical: true`，保留原调用 ID、错误、用户消息和助手答复。历史引用说明当时看到了什么，依赖正文或当前状态时须重新读取。Pi 原生记录不变，重启后从同一分支重建投影。每次执行首次缩短回执时记录数量和减少的文本字符数，Token 用量以实际模型回执为准。

Chief 独立处理一条原生 `aide:curate` Input 并正常收尾时，zone compactor 在同一会话写入 Pi checkpoint。fixed 区域的系统指令与当前 Topic 背景继续由原有机制提供。history 收敛为一条定长回查提示，Chief 可按 Topic 用 `list_inputs`、`list_notes` 找回业务材料。下一条 Input 及其工具调用组成 active 区域。curate 中途收到其它 Input、仍有排队消息，或最终答复失败、取消、截断时保留现场。checkpoint 写入原生会话，重启按同一边界恢复，原始事件仍可观察。整个过程无需模型生成摘要。

事实与方法由 Note 承载，主题、人物、场合和工作的长期认识由各自 summary 承载，Topic tree 保存主题组织关系。职责与沉淀主线见 [Personal](README.md#从-input-到认识与成果)。

Chief 处理 `aide:summary` 时通读所选对象的摘要及相关证据。Person 与 Address 的认识可以来自多个领域；修订时保留其他领域仍然有效的内容和用户修正，遇到版本冲突重新读取。各对象的内容职责见 [作为 summary 的 Note](note.md#作为-summary-的-note)。

#### 人物认知

Chief 每轮读取共享目录中的 Me，将姓名、用户明确修正和精简后的当前认识放入上下文。其它人物通过 list_persons / read_person 按需查询；工具读取完整资料和最新版本。Topic 背景中的[近期相关人物](chief.md#近期相关人物)只提供引用与名称，供 Chief 发现需要进一步读取的人物，不自动携带所有人的认识。

read_person 提供人物摘要 Note 的 id 和 version，供 aide:summary 按需修订。近期计划、交往和参与事项通过统一 upsert_note 的 people 关联 Person，保留实际作者和确认状态，不从他人的表达推断本人意图。详见[有界认识与近期依据](README.md#有界认识与近期依据)。
工具只更新人物认识，无法改写外部身份或 Me 标记。用户修正直接保存到同一个 summary，Chief 继续维护时应保留其含义。发生版本冲突时重新读取并合并；Web 编辑与其它会话更新在下一轮可见。用户的明确修正优先于历史推断。

sent 提供本人表达的线索，仍需辨别引用与代发；received 和 observed 不代表本人认可或授权。混合讨论逐条核对作者。人物认知用于理解和服务，不产生新的执行委托，也不向其它聊天参与者披露私密画像。

人物资料的唯一存储来源是 Person CRD，Web Persons 提供编辑入口。人物维护使用专用工具，由 Chief 维护对应的 summary。

连续上下文由 Pi SDK 管理历史、压缩与恢复。每轮只提供选中事项的预览，Chief 可按需回读。

Chief 每轮读取 Topic Summary Note，按需用 `list_notes` 和 `read_note` 查询普通 Note。Pi 原生 session 保存对话历史。

#### 扩展生命周期

PiAdapter 在 open 时绑定无 TUI 的扩展运行环境并触发 `session_start`；Pi 在执行中驱动提示词、工具和压缩钩子；close 先取消正在执行的调用，再等待 `session_shutdown`，最后 dispose 原生会话。扩展加载或启动失败会阻止本次 Harness open，并记录错误；运行期钩子错误通过 `pi.extension` 日志报告。

### 与 Route 的协作

输入分派契约见 [Route](route.md)。Chief 可以研判当前 Topic 子树的材料并按需交给 Work；Route 与 Chief 隔离原生上下文，通过 Topic summary 和 Input 共享路由所需的认识。Default 的 Chief 按普通话题规则判断，不因兜底身份获得额外授权。

### 近期相关人物

事实与方法保存为独立 Note CRD，`status.move.parentRef` 关联 Topic / Task / Routine，`spec.people` 关联人物。省略 people 保留已有引用，[] 清空；历史人物可悬空。完整契约见 [Note](note.md)。

上下文里的 persons 从当前 Topic 自身 Note 查询窗口中按 UID 去重，最多预览 8 人，返回 source=recentNotes、Note 数和省略人数；不回查 Input 或递归汇总子树。父 Topic 不复制子 Note。人物删除或重建时显示 unavailable，不展开私密资料。

Route 在候选首屏的条数和字符预算内补充活动与人物。领域 Chief 在读取具体 Topic 时按需查看人物。人物名称采用只读投影，不刷新 Person 的访问时间，不开启写事务。Note 自动预览同样最多携带 8 个引用，超出部分以 peopleOmitted 标明，完整引用保留在 Note 中并可分页读取。完整 Topic 读取只解析所选 Topic 的人物。Weave 在归组前通过 read_node 读取近期相关人物。

共同人物仅是语义关联的参考，结合名称、summary、近期活动与组织调整原因判断；不按人物交集阈值自动归组，也不以缺少交集否定关联。Me 的广泛出现尤其不能充当归组理由。人物关联变化保留在 Note 内容版本中，后续整理或定时回顾时按需纳入判断。验证见 `tests/topic-persons.test.ts`。

### 研判与上下文

维护 Input 用 upsert_note 的 Note 版本修订长期认识，提交时校验版本、当前执行与真实归属。upsert_note 默认当前 Topic，可指定子树中的 subject，通过 people 关联人物；不同 Note 不互相锁住。完整规则见 [Note](note.md)。

领域 Chief 的自动背景从当前领域目录 `.` 读取一页，列出直属子 Topic 的名称和相对路径。`next` 非空时，向 `ls_nodes` 传同一路径及 `after=next` 继续。办理具体 Input 时可从其 `directory` 开始，按名称用 `find_nodes`，按摘要用 `rg_nodes`。有摘要时可读 `README.md` 核对职责；归档时用 `stat_node` 取得目标引用。需要材料计数、Note 目录、版本或回收依据时，按 UID 调用 `read_topic` 并按 `nextOffset` 续读。变更前先读相关 Note 的完整正文。

Personal 配置普通 Note 和摘要的篇幅软预算，默认分别为 4000 和 1500 字符。单篇存储上限为 16000 字符。maxNotes 默认 10，超过直属活跃普通 Note 数量或单篇篇幅预算时，按 [Note 整理](note.md#数量与篇幅驱动的整理) 安排 Chief。contextChars 默认 48000。近期依据仍受统一数量和字符预算约束。详情见[配置](../configuration.md#topic-消费策略)。

## 验证

`tests/pi-agent.test.ts` 使用真实 Pi SDK 和模拟模型验证 Chief 和 Route 的工具、原生会话恢复以及扩展生命周期。

同一测试还验证 Chief 通过真实 Pi 工具调用 read_person，以及续轮、跨会话和用户纠正后的刷新。人物目录与 Web API 的版本、身份和回收边界见 tests/person-catalog.test.ts。
`tests/person.test.ts` 与消息 Source 测试验证身份作用域、机器人与本人区分、关系持久化和混合上下文逐条归因。

现有 Source → Chief → 用户决定 → Work 验证继续覆盖 Personal 装配。以上不能证明真实模型会正确选择值得保存的事实，或后台提炼、压缩后召回的实际质量；这些效果需要真实使用评估。真实 Channel 验收见 [E2E](../e2e.md)。
