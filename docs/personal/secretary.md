# Secretary 为 Topic 的 Chief 选择下一件工作

## 职责与一轮调度

目前秘书在根 Topic Gate 和直属 domain 选单，领域内的子 Topic 由所属 domain 承接。秘书观察树里的 Input、Batch、Note 和 Work，在 Chief 能接单时，按当前事实选一件交给它。Chief 读取材料，判断要不要回复、推进工作或整理认识。根 Topic 通过相同的 Chief 接纳对话 Input，领域的封批与维护规则在 domain 内运行。[Chief 的接纳与连续执行](chief.md#接纳与连续执行)

<a id="reconciler"></a>

每个 Topic 只有两个 Controller。Secretary（`secretary`）在 Chief 忙时也能独立投递、修复分派、向父级传播业务活跃时间、记录容量压力和封批。Chief（`agent`）按 Topic 串行接纳、执行、恢复和释放会话。空闲时，Chief 在取得执行名额后调用秘书的选单逻辑，按最新事实决定下一单，避免持久化一份可能过期的待执行清单。

1. **唤醒。** 资源变化、定时到期，或接活的 Topic 清除本轮执行状态，都会让秘书重新检查。
2. **看闲忙。** 已分派的 Immediate 唤醒两个 Controller，并提升当前接手 Topic 的排队优先级。已有执行时，秘书先按索引查找可直投的业务 Input，再处理后台任务。接纳成功后短暂等待再检查，显式拒绝由 Chief 在本轮结束后接手。
3. **列出候选。** 空闲时遇到 Immediate，仍按业务到达时间重置复核退避，跳过领域树的维护候选扫描。其余情况下，在工作窗口内，秘书根据各项规则观察事件、条件和经过的时间，给满足规则的内部事项指定 Attention 和等待起点。
4. **选择并投递。** Chief 空闲时，待投递 Input、就绪 Batch 和内部候选按同一顺序选单。已有 Input 或 Batch 直接复用；选中的内部候选才创建 Input、登记本轮材料并投递。其余需求留在原资源上，下次按最新事实判断。

外部业务 Input 到达已有运行中的 Chief 时可以直接投递。Immediate 使用 `steer`，High 和 Normal 使用 `followUp`。例如，用户确认已经收货，Chief 可据此关闭 Ongoing。秘书下次查看这个事项时，已经无需为它生成跟进 Input。

## Deferred 归组

Chief 忙时，秘书仍可为它准备下一批材料。兼容的 Deferred Input 达到数量阈值，或同组最早一条等到时限，秘书就封一个 Batch。默认是 **10 条或 10 分钟**。即使只有一条也能按时封批，后来到达的 Input 不会推迟最早一条的期限。

封批固定本批成员，晚到的材料归入下一批。就绪的 Batch 保存在 CRD 中，等 Chief 空闲后与其他就绪事项一起参与选择。成员兼容条件、原子归组和恢复规则见 [Batch](input.md#batch)。

<a id="容量与维护请求"></a>

## Chief 空闲时如何选单

[节点评论](comment.md#复核紧急度) 只在正常选单时影响紧急度。每个节点按相关职责的最近处理时间估算新增意见。近期累计至少 3 条且最新一条在一个复核间隔内，或最早一条已等待两个间隔，可将对应的摘要、容量整理或到期跟进候选提升到 High。评论不会开启工作窗口、改变核实计划或绕过冷却。

先比较 **Immediate > High > Normal > Deferred**，同档取较早者。已存在的 Input 和 Batch 使用各自的创建时间。内部候选使用本轮需求的起点，下表给出默认规则。High 的等待时间直接从需求起点计算，首次检查时就可能满足。冷却、已投递记录和工作窗口仍决定候选资格。

| 内部 Input | 事件或条件 | 时间与 Attention |
| --- | --- | --- |
| `aide:curate` | 8 条待整理 Note、10 次待回顾工作量或 Note 容量压力均可触发 Normal | 零散 Note 或工作量等满 15 分钟也可触发 Normal。需求满对应时间阈值的两倍升 High，默认 30 分钟 |
| `aide:organize` | 领域交接（`domain_change`）触发 Normal | 从最早未通知的变更起计，默认满 30 分钟为 High |
| `aide:organize` | Topic 的直属未归集 Input、受托 Work 或子 Topic 数量超限时为 Normal | 从首次观察到持续超限开始计时，默认满 30 分钟为 High |
| `aide:summary` | 全局每 15 分钟检查 Topic、Person、Address | 到复核时刻为 Normal，从本轮复核计时起点满 30 分钟为 High |
| `aide:summary` / `aide:organize` | 单篇摘要超过 `note.summaryMaxChars`（默认 1500 字符）时派发 summary。多篇时，Topic 派发 organize，Person 和 Address 派发 summary | Normal，同一对象的同一材料版本只派发一次此类请求 |
| `aide:followup` | 开放的 Ongoing 收到补充材料，或到了 `nextCheckAt` | Normal，等待起点取到期时间与材料挂入时间中较早的一项 |
| `aide:stow` | 当前 Chief 会话实测 prompt 严格超过 `stowPromptTokens` | Normal，以本轮首次超阈值为起点，与其他 Normal 按时间排序 |

有 `topicKey` 的 Topic 按直属业务 Input 统计 `maxUnfiledInput`，让尚未拆分的来源也有机会触发复核。无 key 的 Topic 沿用未归集 Input 统计。超限只提示 Chief 检查内容，是否[拆分](topic.md#从已有材料组织出新主题)取决于持续关注的事项。

### 材料归属复核

[Weave](weave.md#整体定位) 调整领域归属时，为迁入方和仍独立的迁出方分别递增 `weaveRevision`。各领域在自己的[工作窗口](#工作窗口)内安排 `aide:organize`。窗口关闭时保留需求，迁移本身不会延长窗口。迁入方根据 `move.reason` 和当前子树判断是否继续下沉，迁出方检查剩余分组和材料。请求最多提示 8 个新挂入的直属 Topic，即使没有迁入提示也要检查当前树。

同一领域派单前的多次变动可合并。成功投递后，`notifiedWeaveRevision` 只确认本次请求携带的版本，投递期间出现的新变动留给下轮。域内拆题、改挂和撤销分组不会再次触发这项交接。Curate 独立按 Note 和工作量安排。

Curate 或其他参与者可以用 `comment_node` 在相关节点上留下 `purpose=move` 的建议，说明依据和建议目的地。已有容量整理候选从最近 32 个有讨论的材料节点中检查本 Topic 与直属材料，参考上次整理投递 `organizedAt` 后的意见，最多附带 8 个节点的引用和统计。Chief 重读原文和评论，按整篇 Note 的完整含义、Work 的完整职责决定归属。域内子 Topic 由 Organize 调整，跨域挂靠由 [Weave](weave.md#扫描与触发) 独立判断。

工作窗口内，领域 Chief 空闲且没有待投递业务时，秘书也可按父子间的材料分布以 Deferred 优先级参与选单；选中后投递普通 `aide:organize`。每个 Topic 按当前保留的直属业务 Input、以 Topic 为 subject 的活跃普通 Note，以及直属 Task、Routine、Ongoing 分别计数。三个直属数加上各子树对应数，得到 `subtreeInputCount`、`subtreeNoteCount`、`subtreeWorkCount`。统计按当前归属推导，包含已完成但仍保留的 Work。

一个父 Topic 的整棵子树至少有 8 条业务 Input 时，分别计算每个孩子在这棵树中的 Input、Note 和 Work 份额。某类材料的份额相差至少 25 个百分点，且按 Input 份额折算相差至少 2 条时，可以提示 Chief 核对归属。父节点的直属材料计入分母。Chief 按内容判断：跨分支的结论可留在父节点，多次催审也可能只对应一项 Work。一次最多给出 8 个孩子，相同的分布提示只派一次。

同一轮材料分布检查也会给父节点附上最多 8 个可能冗余的子分组。子节点挂靠满两小时，不承担 primary 职责，且没有 Address、直属业务 Input 或直属 Work，且孩子数至多为一或子树静默达到 `topic.idleMs` 时，可以触发这项复核。即使业务 Input 不足 8 条也适用。请求挂到父节点，以免待处理的请求本身阻止退出。保留现有工作窗口、指纹去重和退避。Chief 在 `aide:organize` 中决定是否[撤销分组](topic.md#撤销分组)。

### 工作量与时间窗口

业务 Input、整理与跟进 Input 或一个 Batch 成功投递后，各计一次 Chief 工作量。默认累计 **10 次**，或最早一项尚未回顾的活动已等 **15 分钟**，秘书就可以安排一次 Curate。请求只覆盖选中时的完成水位，此后的活动留给下轮回顾。一次 Curate 自身计入完成量，单靠它不会启动下一次定时回顾。

秘书按持久化的活动时间和当前配置计算下次检查。连续几次没有回顾需求时，可以拉长检查间隔；新的外部 Input 仍能通过资源变化及时唤醒秘书。同一容量问题重复出现时也有冷却时间。配置开关、阈值与退避策略见 [Topic 定时协调与回顾](../configuration.md#topic-定时协调与回顾)。

### 摘要复核

Chief 在当前 domain Topic tree 内分工处理知识。Curate 从近期 Input 和 session 中提取有用信息，创建、读取、更新或退役普通 Note。Organize 调整域内子题，按事件归位 Input，按完整含义和职责归位 Note 和 Work。Summary 维护 Topic、Person、Address 的长期认识。跨 domain 的 Topic 挂载调整由 Weave 负责。

Topic 摘要由当前所属领域的 Chief 维护。Person（含 Me）和 Address 的摘要由多个领域共同维护。领域树内仍保留的业务 Input 以 `sender` 证明人物发言，以 `source` 证明场合使用。只被提及或列为收件人不算发言。Input 移动或 Topic 重组后按当前归属判断。Default 与其他领域遵循同一规则。

有参与记录的领域可以在工作窗口内复核共享摘要。Person 和 Address 已有多篇时，`aide:summary` 按整组内容版本安排[合并复核](note.md#数量与篇幅驱动的整理)。同一版本只允许一个领域成功派单。此前的归位回执仅代表已安排 Organize，仍需一次合并复核。常规、超长和合并复核共用[可选的认识维度与例子](note.md#可选的认识维度)。

Curate 确认普通 Note 的最终版本时，可在 Person（含 Me）上追加 `purpose=summary` 的评论，引用 Note UID 与版本。摘要复核时由 Chief 自行查证。评论不证明参与关系，也不授予跨域读取原文或修改摘要的权限。

Gate 保存全局 15 分钟时钟。按每类最近 32 个讨论检查 `summaryReviewedAt` 之后的建议，在工作窗口与参与范围内优先选择紧急、等待较久的对象。整点有常规候选时保留常规轮转，优先选择有 Summary 或相关普通 Note 且尚未复核或最久未复核的对象。无新建议时各时段都按常规轮转。Chief 忙或其他候选胜出时保留本轮机会。派单成功或检查确无对象，Gate 才推进时钟。复核完成可以保留原文。[摘要复核实现](../../plugins/personal/secretary/summary.ts)

## 一轮结束与工作窗口

材料成功进入 Chief 上下文时，运行时记录投递回执；Chief 结束整轮执行时，接活的 Topic 才清除 `status.execution`。前者确认这件材料已经送达，后者唤醒秘书选择下一件。因此，即便材料已经送达，Chief 仍然可能在使用工具处理它。投递结果不明确时，沿用原记录核实。[Chief 的完成与重试](chief.md#完成与重试)

### 工作窗口

每棵领域树的工作窗口从 domain Topic 最近一次外部 Input 的到达时间（`status.lastInputAt`）起持续 30 分钟。Channel、Source、Gate 转交和用户对 Ongoing 的补充都属于外部活动。内部 Input 保留原来的活动时间。领域从未收到外部 Input 时，窗口关闭。

窗口内，各类内部工作按自身条件参与选单。窗口外，秘书继续封批和投递就绪业务，一般内部维护暂停，仅兼容升级前已派发的人物复核。Ongoing 的预约即使已到期，也留到下次外部 Input 到来后再判断。已经开始的执行继续完成，窗口结束本身不会派单。

### Stow

`status.agent.promptTokens` 是当前 Chief session 最近一次普通模型调用的完整输入 token 数，包含缓存读写。默认严格超过 128,000 时，Stow 具备触发条件。它以 Normal 与其他候选共同参选。同一窗口可以有多个空档，每份实测值最多派一次。

运行时接到 Stow 后核对工作窗口、session、预留该观测的 Input 与当前读数，直接调用 Pi compact。Stow 的压缩用量归入 Usage 的辅助调用；投递 Stow 不增加 Curate 工作量。失败保留原读数与此次尝试记录；新的普通调用提供新的观测，压缩成功和会话更换清除旧读数。[Stow 选单](../../plugins/personal/secretary/stow.ts) · [Chief 会话](../../plugins/personal/chief/agent/session.ts)
