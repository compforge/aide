# Input：事实与处理痕迹

披露权限与实际投递见 [披露边界](disclosure.md)：Input 可携带 producer 给出的 sensitivity/visibility，Chief 据此形成 Note 分类，人物使用 clearance；Output 由 Reconciler 检查后投递。

## 整体定位

Input 保存收到的内容及来源证据，各组件在同一资源上留下自己的处理进展。它使一条信息从接收到路由、研判和办理的过程可追溯。值得持续保留的事项认识由 [Note](note.md) 整合，再按其价值提炼长期认识或调整主题结构；原始内容仍由 Input 保存。认知沉淀与行动的关系见 [Personal](README.md#从-input-到认识与成果)。

`status.initialTopic` 记录第一次挂载的 Topic，移交时保持原值。Gate 单聊在入口即记录 Gate，普通来源在首次确定目标时记录该 Topic。旧记录优先采用首次路由回执中的 Topic，缺少回执时采用可恢复的当前归属。

`status.topic` 保存唯一的当前 Topic 归属，引用固定 UID。`status.route` 只保存首次路由处理记录；spec 中的 topicId / topicKey 保存入站定位信息。Chief 在树内移动 Input 时更新当前归属和迁移原因，保留原始事实与 route / assess / handle 回执；已接纳的 Input 在确认投递后可以迁移。内容查询使用 status.topic；自动待办查询使用 status.assess.topic。

## CRD

类型为 `aide.dev/v1alpha6 Input`。

### Spec

| 信息 | 含义 |
| --- | --- |
| sensitivity、visibility | 可选的来源分类；未填表示尚未定级，由 Chief 根据内容判断；不是投递授权 |
| text、observation | 来源内容与证据；外部观察保留事实，内置 Input 保存梳理、跟进、组织请求及触发证据 |
| origin、originId、originRef | channel / source / chief / aide:handoff / aide:curate / aide:followup / aide:organize / aide:summary 分类、来源定义与可选产生资源引用 |
| handoff | Gate 转交时保留 Gate 和原始用户 Input 的引用，沿用来源地址与回复坐标；按普通业务 Input 调度 |
| sender、relation | 可选的发送 Person 引用，以及输入相对于 Me 的关系 |
| receiver | 可选 PersonRef，记录来源已确认的单一接收者 |
| source | 可选 AddressRef，固定资源 UID，表示事情发生或可以联络的场合 |
| replyToMessageId | 可选原消息回复坐标，不参与 Address 身份 |
| inputKey | 可选的 producer 事件身份字符串，用于跨入口去重 |
| topicId、topicKey | TopicLocator 提供的精确 Topic ID 或稳定来源关联键 |
| topicName | 来源提供的初始名称建议；不参与匹配，不覆盖既有 Topic 名称 |
| attention | InputAttention 字符串枚举：immediate、normal、deferred，表达注意力调度需求 |

字段的完整类型与必选性见 [InputSpec](../../plugins/personal/input/model.ts)。人物、地址、话题线索和调度分别回答不同问题；紧迫性、来源和 relation 都不自动授予执行权限或要求外发。

### 人物与场合

IM 消息由 sender 在 source 指向的 Address 中发出。单聊与群聊都以场合表达可见范围；单一接收者由来源明确标识时，Input.receiver 可引用其 Person。Address.people 积累当前聊天中已确认的参与者，不声明完整或实时成员名单，也不代表实际已读。

`sent / received / observed` 描述 Input 相对 Me 的关系。判断是否面向 Aide 时，要分别看作者和交流对象。Me 发给同事的请求是外部交流，群里有机器人也不能据此判定每条消息都在交办。模型预览按消息保留作者、关系、提及与回复线索，Channel 标出直接交流入口和已知机器人身份。原始正文、标题和完整证据可按需读取。

mentions / mentionDetails 保留在 observation 中，表示正文提及与提醒。@ 不改变可见范围，也不能证明被提及者属于当前场合。Lark Channel 可根据平台明确的 user 类型发现 Person 及其联系地址，但不会把这些人物加入来源 Address；bot、Aide 自身和 @all 不建立 Person，类型未知时保留原始证据，不按名字合并跨应用身份。

Bot 单聊登记与机器人对话的人；Source 观察的人与人单聊登记观察账号与当前聊天中已确认的发言者。群聊积累当前聊天中实际发言的人；转发正文、跨场合引用和 mentions 中的人物不参与这项推导。多作者讨论的逐条 sender、relation 和原始 mentions 保留在 observation 中。

Chief 可从这些证据维护 Note 的相关人物；Topic 的近期人物继续从 Note 派生。相关人物与场合参与者是不同关系。验证见 `tests/lark.test.ts`、`tests/message-source.test.ts`、`tests/output-disclosure.test.ts`。

### Status

`status.topic` 在 Gate 接收或首次路由时绑定，随后可由 Route 从 Gate 移交给 domain，或由 Chief 在合法树范围内调整；`organization` 保存最近一次移动的依据。`route` 保留首次路由结果和重试进度；`assess` 保存唯一研判和 Chief 接纳；`handle` 按 Work UID 保存请求、应用与办理回执。`status.batchId` 保存所属 Batch 的 UID，`status.batchAt` 保存加入当前批次的时间。Input 不拥有批次成员列表、独立会话或顶层 summary/recent。

| 条件 | 含义与维护者 |
| --- | --- |
| Delivered | 运行时已记录材料进入 Chief 上下文 |
| HandlingComplete | 投递前为 Unknown；投递后全部办理义务结束时为 True，成功与否仍读取各回执 |
| NeedsAttention | 投递或办理存在需核对的执行异常 |

处理回执构造函数将这些条件与事实一起提交，通用规则见 [Conditions](../plugin/resource.md#conditions-契约)。

## 处理组件的协作

Input Reconcile 负责确定投递归属、投影 Batch 回执和解析保留策略；Secretary Reconcile 整理待办，两者都不启动 Agent；Route、Topic、Task、Routine 的 Reconciler 观察并处理属于自己的阶段。Agent 通过各角色工具提交判断。

### 内容、身份与调度

外部业务 Input 按 Attention 投给 Chief。运行中的会话通过 `steer` 接收 Immediate，通过 `followUp` 接收 High 和 Normal。待启动或恢复时，Chief 从积压候选中先比较 Attention，同档先处理创建时间较早的一项。Deferred 的重要性、紧迫性低于 Normal，当前由秘书按数量或最早等待时间封批。

未填写 attention 时，Channel 默认 Immediate，Source / Chief / 内置 Input 默认 Normal。attention 不限制 Route 分类，也不阻止明确交给 Task / Routine 的办理。Secretary 的时间检查独立于 review 开关、退避与 Chief 是否空闲。

### Batch

Batch 是 Personal 的独立 CRD，对 Chief 表现为一条特殊的输入：接纳、处理、完成。当前只用于将积压的 Deferred Input 组成一个按 Normal 优先级处理的任务。Normal、High、Immediate、内部维护和显式 handoff 继续独立处理。

#### 成员与调度

Input 保存原始事实、origin、attention、权限依据与 Work 办理回执。成员关系的唯一事实是 `Input.status.batchId`，值为 Batch UID；`batchAt` 记录归组时间，两者一起写入，归组后不可修改。Batch 不保存 inputRefs、inputIds 或成员计数，成员通过 Input 的 batch 索引查询。

[Secretary](secretary.md) 按 `topic.deferred.count` 和 `maxWaitSeconds` 检查数量与最早等待时间。同一来源、originId、材料 Topic、Address、sender、receiver、分类与授权上下文的 Deferred Input 可以组批，每批最多 10 条。Batch.spec 保存处理 Topic、attention 和 oldestAt，当前 attention 为 Normal。同级的 Batch 与独立 Normal Input 按各自的 metadata.creationTimestamp 排序。批次是 Normal 调度项，原 Input 仍为 Deferred；组批不会扩大权限，也不会获得 steer 资格。

创建并完成归组后成员固定：1、2、3 组成 Batch A 后，到来的 4 留在待办，不能追加进 A；A 排队、执行和终结都不改变成员身份。Immediate 优先进入；运行中最多有一个尚未完成的 Batch，其余 Batch 等待。批次配额不足时保留原始 Deferred 待办并定时重试，不走第二套提级机制。

#### 生命周期与职责

- preparing：Secretary 创建 Batch。成员归组与 ready 在同一事务提交；失败不留下半组成员，中断留下的空 preparing 资源由后续协调取消。
- ready：固定成员的批次可被 Chief 接纳。事务内检查成员和真实处理归属，防止与独立研判并发重复领取。
- running：Chief 原子更新 Topic execution 与 Batch 回执。成员不领取独立 execution，不进入独立调度。
- completed：运行时确认 Batch 已进入 Chief 上下文。成员可继续作为 Work 的来源材料。
- failed：无法确认已派发材料的投递结果时，保存错误证据并停止自动重投。明确未投递的 Batch 退回 ready，等待重试冷却结束后按原创建时间参与排序。
- cancelled：Secretary 在接纳前发现材料过期或处理归属失效时取消安排。成员关系仍保留，并通过回填得到取消原因。

Input Reconcile 监听 Batch 终态，按 batchId 将完成或失败回执投影到成员 assess。回填可重复执行，重启后仍能继续；Chief 不等待或逐条写成员回执。运行中的执行身份直接以 Batch 为准，不能依赖异步投影。

Batch.status.phase 表达准备与调度阶段，status.assess 与 Input 使用同一执行、完成及错误回执结构；不另设 summary、error 或 finishedAt 同义字段。

Chief 的首次 prompt、`list_inputs` 与 `read_input` 共用一个 inputId。普通项沿用 Input name，组批项使用 Batch UID，列表按项分页，详情按页展开成员证据。向已有委托转交材料时，以成员 inputId 指明原始来源。原生投递明确拒绝时仅将尚未完成的 Batch 退回 ready；结果不明时核对原生投递事实；已提交的 Batch 完成回执不会被覆盖。domain Topic 拥有 Batch，由对应的 domain Chief Reconcile 触发 Agent。

#### 保留与恢复

Batch 未终结或成员尚未回填时，成员不能删除或被容量回收。Batch 在成员回填完成前也不能删除，避免执行事实丢失。成员持有对 Batch 的引用；正常回收在终结、投影完成并满足引用与保留规则后进行。

Secretary 协调未接纳 Batch，Chief 负责运行中 Batch 的执行恢复，Input Reconcile 负责成员结果投影。实现位于 `plugins/personal/batch/`；独立 Input 与 Batch 的选择位于 `secretary/intake.ts`。验证见 `tests/input-batch.test.ts` 与 `tests/input-admission.test.ts`。

### 路由、投递与办理

| status 阶段 | 写入者与完成条件 |
| --- | --- |
| route | Route 的规则或 route_input 保存完整去向与理由；内置 Input 在创建时直接写入待处理 Topic |
| assess | Topic Reconcile 接纳材料。运行时确认材料进入 Chief 上下文后持久化投递时间和 executionId |
| handle[Work UID] | Task、Routine 由受托 Agent 用 `report_work` 确认办理。Ongoing 的关联材料由 Secretary 递交领域 Chief |

### 投递与办理

首次 prompt 携带一条独立 Input 或一个 Batch。运行时按本次 execution 的消息标识确认材料进入 Chief 上下文，同时更新投递回执和 Topic 工作量。一个 Batch 按一项计数，成员从 Batch 投影回执。

Input 生成时记录原文和来源。是否需要答复、行动或继续跟进，由 Chief 收到材料后结合内容与上下文判断。同一个 Batch 里，有的材料读过即可，有的可能需要稍后回应。因此，调度以材料进入 Chief 上下文为处理完成的依据。有下文、需要持续跟进的事项由 Ongoing 承载，实际答复由 Output 记录。

Chief 按需维护 Note、创建或更新 Work、回复或询问。通过 append_input 的 input.id 将原材料交给 Task 或 Routine 时，handle 按每个受托 Work 的 UID 独立记录办理进展。Ongoing 由 Chief 跟进。Output 保存沟通意图和送达情况。

request 支持 context、update、pause、resume、answer；交接说明 note 与原文分开保存，update 的 changes 包含 title、instruction、trigger。Source 观察只能提供 context，不能作为控制授权。已有 handle 的请求不可替换；后来的独立请求必须有新 Input 身份。

Chief 用 `append_input({ workId, input: { id } })` 向已有 Task 或 Routine 追加材料，保留原始 Input 的身份、来源与权限。同一 Input 可以追加给多个委托，每个委托独立确认一次。Chief 在已有授权内形成新决定时，可直接调用 `append_input({ workId, input: { id, text } })`。创建 Chief 来源的 Input 和建立办理关系在同一事务提交。id 可省略，由工具调用身份生成，两种形式都返回实际 inputId。

Task / Routine Watch Input.handle 并按自身 UID 索引读取未完成记录。Reconcile 原子应用确定性请求并记录 appliedAt；暂停或拒绝请求可直接完成，其余材料必须由执行确认。Task / Routine 的后续输入通过原生 followUp / steer 进入当前 invocation，经 `report_work` 独立确认。原始 Input 不复制到 spec。

暂停、结果未知的工作可吸收事实但不因此恢复。显式更新可为已完成目标提出新的要求；失败请求保存 rejected 原因而不阻塞后续输入。目标删除会把剩余 handle 标为 cancelled。

### 归属与 Chief 通知

Input 由 Route 确定初始 Topic，Chief 可在树内调整当前归属。明确规则允许直接绑定子 Topic；无规则时 Route 在可选 domain Topic 中判断归属，Gate 的全局请求可留在 root Topic。Weave 不迁移绑定或研判记录。

秘书通过 `assessReadyArrival` 按负责人、attention 和顺序查询未接纳 Input，跳过仍在重试冷却期的条目。

初始 prompt 在发送前检查当前 Topic 版本与 execution，并在同一事务写入 Input 或 Batch 的接纳回执。竞争失败时重新选单。归组后由 Batch 接纳和完成，所有成员可追溯到这次投递。

投递明确失败时，原条目按 Topic 的 trigger 间隔重试。Batch 冷却期间其他就绪 Batch 可以先行。已投递的条目保留首次时间，后续 provider 异常只影响 execution。重启恢复先核对资源回执和原生会话中的投递标识。已派发且缺少确认依据的条目保留结果未知的错误记录，供核查。

`tests/input-admission.test.ts` 覆盖跨领域竞争、初始 prompt 与 followUp 竞争、批次重选、明确拒绝、未知结果保留、重启恢复和归组后按树查询材料。

## 读取、展示与保留

### 上下文预览

自动送入 Route / Chief / Task / Routine 的预览保留正文、来源与身份信息，不展开 observation；有证据时附上 read_input 入口说明，正文超预算时明确提示截断。原始证据和完整正文仍由 InputPrinter.describe 提供，Web 与按需读取不丢失信息。预览减少每轮重复携带的材料，不改变输入的路由、处理确认或保留策略。

### 查询、保留与展示

待办事实保存在 Input.status。Definition.indexes 为 routePending、topic / assessPending / assignedPending / deliveryExecution、handle / handlePending 提供按阶段和资源 UID 的查询，消费方按索引读取。索引与资源更新在同一事务提交，机制见 [Resource](../plugin/resource.md#索引)。

全部阶段完成且当前 Chief 执行释放后，Input 才可进入容量回收候选；Source 的未提交引用仍可保护它。目标删除明确取消剩余阶段。处理痕迹随 Input 保留，入站去重回执有独立的有界窗口；窗口内重投不会让已回收输入重新执行。用户核对后重新交办是新的 Input。

InputPrinter 同步处理资源快照，describe 保留正文、来源、人物关系与 observation，summarize 生成有界单行预览。Web 和 Agent 读取同一事实表达，打印不会查询外部上下文或调用模型。全文按需分页读取，预览预算不等于模型上下文窗口。

### Web 检索与处理 Timeline

Web 的 Inputs 页查询 Personal 全局 v1 目录中的保留输入，包括尚未路由和静默处理的输入。Connector 从已持久化的来源地址或观察事实识别，来源类型使用 origin / originId，具体观察源使用 originRef 的 UID；删除或停用 Source 不会抹去已有输入的来源选项。正文检索、状态条件与来源条件均在分页前应用。Chief 投递失败展示为独立的 failed 状态，不属于 pending 或 completed；详情保留原始错误，保留投递失败的原因。

处理 Timeline 读取同一 Input 的 route / assess / handle。分派、最近记录的执行开始、请求应用、完成回执分别展示；目标实例不存在时保留记录但不链接同名新实例。处理完成要求 route 和所有已分派消费者都完成，不以 Output、原生执行结束或 Work 的当前状态代替。

Output 只在其 inputIds 显式包含当前 Input 时关联，不按相邻顺序、相同 executionId 或相似正文推断。Output 的创建与投递是独立事实；没有关联 Output 也可以是正常的静默处理。

现有 Input status 并非逐次追加的审计日志；重复执行可能只保留最近的 startedAt / executionId 和异常信息。界面展示路由尝试次数与计划重试时间，异常没有独立时间戳时明确显示时间未记录，不能伪装成完整历史。重启后仍可读取保留的回执与 Output，Input 被容量回收后详情返回不存在。

## 验证

`tests/route.test.ts` 覆盖原子分派与重试；`tests/input-assessment.test.ts` 覆盖投递、办理交接和释放；`tests/work-context.test.ts` 覆盖精确确认与事务回滚；`tests/topic-intake.test.ts` 覆盖接收与重投。

`tests/input-browse.test.ts` 覆盖筛选后分页、来源选项、稳定排序、消费回执终态、独立 Work 消费者、已删除目标、明确 Output 关联及 HTTP 页面与查询。

[状态测试](../../tests/status.test.ts)覆盖条件转换、版本冲突与事务回滚。

## 挂载、分派与执行

Input v1alpha6 使用 AddressRef 保存来源位置，并将内容归属和处理分派分开，投递检查使用 Note 的最终分类，Input 分类提供来源依据。Input 通过 sender 表示发言人，通过 source 表示场合；已确认的单一接收者记录在可选的 receiver 中。

1. 挂载：明确定位或 Route 分类写入 status.topic（topic1），保留首次 route 回执。
2. 分派：沿 topic1 的 parent 链找到负责接单的 Topic，写入 status.assess.topic（topic2）。Route 完成后立即尝试确定性分派；独立 Input Reconcile 恢复中断、处理后续归属变化，不调用模型；直接交给 Routine 的订阅事件没有 assess 阶段，不因此额外触发 Chief。
3. 执行：唤醒 topic2，按分派索引有界选择待办；事务领取 executionId 后才向 Chief 投递，完成后保留 completedAt/result。

`status.topic` 是归属事实，沿 parent 链计算负责接单的 Topic 的成本为 O(h)。未领取 Input 的 `assess.topic` 是最终一致的负责人缓存，也是负责接单的 Topic 查询待办的索引键。Input Reconcile 在缓存为空或与当前负责人不同时修正；领取事务沿真实祖先链校验，拒绝过期负责人并持久化缓存失效，随后重新分派。

每个 Topic 的接收 Reconcile 在固定周期及启动时检查祖先 UID/generation 指纹，发现变化后持久化 `assignmentRefresh`，通过 live 分页每轮最多检查 40 条直属未领取 Input，清空与当前 Chief 不符的负责人后保存游标。指纹包含祖先 generation，连续移走又移回也会重新检查；中途再发生结构变化就按新指纹重开刷新。每个后代独立检查当前祖先链，不在 Watch 中执行子树扫描或一次性广播。parentRef/generation 本身是持久化的变化事实，漏掉通知也会由周期检查发现。

刷新进度使用 Topic CAS，失败页面可以重复；已领取和已完成 Input 排除在刷新集合之外。缓存清空触发 Input Watch，Topic 每轮也按直属 unassigned 索引修复最多 40 条缺失缓存，覆盖通知丢失。普通材料移动将挂载变化与未领取缓存失效一起提交；这样在 live 游标之前移入的待办也可通过 unassigned 索引恢复。分派收敛的及时性受 Topic 协调周期和待办规模影响。

`executionId / completedAt` 是处理事实。领取后保留实际接纳 Topic，结构变化不改写其负责人或执行记录，旧执行按原 executionId 收尾；新的负责 Topic 不再自动领取。结果未知保留接纳身份，明确拒绝投递才可撤回该次领取。已处理材料下沉不重新研判，现有树内材料移动仍要求在途研判先完成。

验证：tests/input-assignment.test.ts 覆盖分派恢复、祖先改挂领域 与移回、分批刷新中断恢复、缓存失效 Watch 与周期补偿、事务拒绝过期分派、旧执行收尾、直属容量和无树扫描的待办查询。

### 输入事件身份

`spec.inputKey?: string` 是 producer 提供的不透明事件键，与话题关联 `topicKey` 和资源身份 `metadata.uid` 分开。提供时必须在 Personal 全局接纳范围内唯一，同一事件重试或经不同入口发现时必须稳定一致。InputStore 只按完整字符串比较，并派生稳定资源名，不解析平台字段；未提供时沿用资源名、owner 与内容的既有幂等检查。

同一条 Lark 消息通过 Channel、不同 app 的 MessageSource 或多个观察账号被发现时，只接纳一个 Input。两个入口共用 Lark 接入层的字符串 key 生成函数，消息身份使用平台 `chatId + messageId`，不包含入口、appId、观察人或正文；同样的正文在不同发送中仍是不同 Input。Channel 和 Source 共用此身份及持久去重回执，入站在资源事务中接纳，重启和容量回收后的重投沿用原回执窗口。

Channel 是直接请求的接纳入口。若 Source 先发现消息，后到的 Channel 在原 Input 上接纳其直接请求事实，更新正文、人物、Immediate、来源 Address 与回复坐标；保持 Input UID、创建时间、既有 Topic 归属和所有处理回执。该单向接纳是 Input 内容不可变约束的唯一消息入口例外，之后的 Source 观察和 Channel 重投均不改写事实，不重新触发已经领取或完成的处理。接纳更正不自动补发已产生的 Output，也不重放外部动作。讨论批次包含新的消息事实，不能用锚点原消息把它当作重复请求吞掉。


## 保留与回收

创建时间使用 `metadata.creationTimestamp`。每个处理阶段保存 `completedAt`，错误同时保存 `lastError/errorAt`；仍需重试或核对的 Route/Work 记录 `retryable: true`。新的尝试清理旧错误状态，失败不伪装成成功。

`plugins.personal.input.retention` 默认 `successSeconds: 86400`、`errorSeconds: 604800`，要求后者大于前者。Input Reconcile 将解析结果保存到 status.retention，Host 在每次回执事务内重新计算资格，避免异步更新到期时间导致提前删除。所有处理义务结束后，取各阶段「完成时间 + 成功保留期」或「失败时间 + 错误保留期」的最晚期限；另有硬性期限「创建时间 + errorSeconds」，两者取最早值。创建上限复用错误保留期，不另加配置；一直未处理、重试中、等待 Work 的记录也受硬上限约束。

GC 不仅在满额时工作：到期 Input 在周期检查中进入标准删除流程。压力下按以下顺序选择，阶段之间重新检查水位：

| 条件 | Input 候选顺序 |
| --- | --- |
| 到期 | 到期时间最早优先，不要求容量压力 |
| 达到 lowWatermark，默认 90% | 所有处理义务已完成，按完成时间从早到晚 |
| 仍达到 highWatermark，默认 95% | 有 errorAt 的记录，按错误时间从早到晚 |
| 仍达到容量上限 100% | 其它 Input，按创建时间从早到晚 |

Batch 未终结或成员未回填时，由 canEvict 阻止删除与回收；Secretary 会取消过期的未接纳 Batch。Batch 终态且成员回填后恢复普通保留策略。后两档其它记录允许丢弃尚未完成的处理记录；这是保存容量优先的保留策略，不表示业务已经完成。硬到期或压力丢弃不被入向保留引用无限延长，Source 只能在独立的去重窗口内依赖接收回执，窗口外不承诺永久去重。进入 deleting 后立即从待办索引移除，不再自动接纳；原生执行不会因记录回收而重放。实际删除仍由资源生命周期完成，只有物理移除才释放准入额度。通用机制见 [Resource GC](../plugin/resource.md#gc)。

## 评论

Web 的 Ongoing 和 Output 共用评论入口。评论以 `origin: "comment"`、`originId: "web"` 接纳成 Input，`originRef` 保存被评论对象的精确 UID，`source` 指向 Me 的私有 Web 收件处。提交键用来对同一对象的重试去重。详情按对象 UID 展示仍保留的评论，并链接到 Input 的处理回执。

Ongoing 评论沿用工作材料的办理流程。Chief 的下次跟进会读到新评论，已关闭的 Ongoing 可查看历史。Output 评论带提交时的原正文并交给所属 Topic 的 Chief，原 Topic 回收后由 Gate 接收。Chief 将评论当作 Me 的反馈，按内容纠正理解、调整 Work 或记录长期偏好。
