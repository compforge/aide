# Topic 与 Topic tree

**Topic tree 是人和 Aide 在办事过程中共同形成、持续使用和修正的上下文。** 一条消息到来时，人可以沿树找到之前的判断，各角色的 Reconciler 能确定谁有待办，Agent 能查到支撑判断的材料。做完这件事，新的证据和人的反馈又可能改变某个结论，甚至改变两个主题之间的关系。

## 为什么需要 Topic

群聊、代码仓和会话保留了材料的来源。一件事可能横跨多个来源，同一个来源也可能先后讨论不同的事。Topic 让人和 Aide 可以围绕持续关注的对象组织材料。

- **组织材料。** 各子题保留自己的证据和未完成的工作，沿共同父题可以找到彼此的材料。
- **积累认识。** 跨场景仍然成立的约束可以写进父题 Summary。只对某次判断有效的细节留在子题，方便核实。
- **划分责任。** 新消息仍能按来源找到原来的 Topic，由当前所属领域的 Chief 结合整棵子树的认识接手。

[Person](person.md) 记录对人的认识。Topic 表达持续关注的事，[Work](work.md) 承接其中还要推进的具体目标、职责或跟进事项。[Address](address.md) 补充讨论发生在哪里、怎样沟通合适。同一个人或群可以涉及不同主题，详细关系见 [Personal](README.md#人场合和事)。

## 一棵有用的树

下面是一次可能的组织结果。缩进表示当前父子关系，右侧标出独立接单的位置。

```text
Gate                              root Chief
├── 社区图书馆                    domain Chief
│   ├── 读者交流群
│   └── 借阅系统开发
├── 志愿服务                      domain Chief
│   ├── 志愿者招募
│   └── 值班安排
└── Default                       domain Chief
    ├── 个人设备维护
    └── 临时技术调研
```

普通领域优先把需要共享知识的事放在一起。读者群讨论续借期限，借阅系统开发者关心到期提醒，两边都需要了解同一套借阅规则。各自的讨论和实现细节留在子题。

树会随关注点变化。读者群偶尔讨论一次值班，只是复核线索。如果这个群后来长期负责志愿者排班，Weave 可以把它改挂到“志愿服务”下。群的身份和以往讨论仍在，接手新消息的 Chief 随之改变。

## 材料归属与处理责任

Topic 可以按业务需要不断细分。为了控制独立会话和唤醒成本，当前只有 Gate 和它的直属孩子独立运行 Chief。因此，查找一条消息时要分清它挂在哪个 Topic，以及哪个 Chief 负责办理。

| 位置 | 职责 | 处理者 |
| --- | --- | --- |
| Gate，唯一无父节点的根 | Me 与 Aide 的全局对话、按指令调整主题树、跨域查询和交办、全局 Routine | root Chief |
| 普通 domain，Gate 的直属孩子 | 理解本领域并处理整棵子树的材料和工作 | 该领域的 domain Chief |
| Default，固定在 Gate 下的特殊 domain | 接收缺少合适领域的输入，托管零散的独立业务 | Default 的 domain Chief |
| 更深的 Topic | 保留局部证据、认识和工作 | 所属 domain Chief |

对需要 Chief 处理的 Input，从当前挂载点向上找最近的独立接单节点。反向查询办理范围时，从该节点向下遍历，在下一个独立接单节点之前停止。Gate 可以跨域查阅和交办，普通领域的待办仍由各自的 Chief 接手。[节点身份](../../plugins/personal/topic/boundary.ts) · [树查询](../../plugins/personal/topic/tree.ts) · [办理范围](../../plugins/personal/topic/scope.ts)

两个独立领域挂入一个新父题后，三个 Topic 共享一个 Chief。即使独立 Chief 减少了，每条输入仍可能唤醒它。评估成本还要看实际调用、上下文大小和 [Batch](input.md#batch) 合批效果。

### 默认主题

Web Gate 单聊没有合适领域时可留在 Gate，其他无合适归属的输入交给 Default。系统按需创建并复用 Default，固定挂在 Gate 下，不能移动或删除。默认通知地址由 [Channel](../channel/README.md#默认通知地址) 单独确定。

当独立处理收益有限时，Default 可以让多个低频子题共用一个 Chief。上例中“个人设备维护”和“临时技术调研”各有自己的认识。若设备维护逐渐发展为持续工作，可迁入相关领域或独立接单。Default 和普通领域一样，只有满足参与证据要求才能维护共享的人物和场合摘要。托管策略与预算见 [Weave](weave.md#default-托管)。

## Topic 如何产生

### TopicLocator 能力

外部来源能提供稳定的定位线索。比如 Lark 群、群内话题或仓库可以有自己的 `topicKey`。Channel 或 Source 的 [TopicLocator](../../plugins/personal/topic/locator.ts) 只从入站事实中提取线索。每条 Input 最多携带一个 key。入站先按 Input 身份去重，再由 [Route](route.md#接纳与确定性规则) 确定唯一归属。

同一 key 可以对应多个 Topic，其中恰有一个 primary。首次接纳时创建的 Topic 标记 `spec.primary: true`，负责接收共性问题和无法细分的消息。并发创建由事务保证唯一。已有的单一来源绑定沿用 primary 身份。来源建议的名称只用于新建时展示。

显式选中已有 Topic 时可以给 `topicId`。缺少精确线索时，由 Route 根据入口、已有上下文和候选领域确定归属。Web 的 `/gate` 是全局对话入口。Lark 单聊与群内提及按来源定位，回复仍使用原聊天的坐标。[单聊交办与回复](chief.md#单聊中的交办与回复)

### 从已有材料组织出新主题

同一来源反复讨论不同事项，且各自积累认识有助于后续判断时，Chief Organize 先查看现有子题。需要新子题时，读取父题的 `understandingVersion`，用 `split_topic` 一次创建一个子题。子题获得独立 ID 和 UID。有来源的父题把 key 传给子题，子题标记 `primary: false`。没有来源的父题拆分后，子题也没有 key。

```text
读者交流群       key1  primary
├── 图书续借     key1
└── 读书会报名   key1
```

Organize 按实际内容分别归位 Input、Note 和 Work，共性材料留在原题。明确询问报名的消息可以直接进入“读书会报名”。同时涉及两件事且难以确定主旨的消息由“读者交流群”承接。Weave 可以把报名子题改挂到活动领域，三个 Topic 仍是同一来源的候选。

方向重新合并时，先把仍有用的材料归到保留的 Topic，再按[撤销分组](#撤销分组)的规则退出冗余子题。只剩 primary 后，新消息恢复直接投递。

## 主题认识与汇总

人和各角色从同一棵树读取上下文，各自留下的证据、判断和反馈又会影响下一次办理。

| 参与者 | 从哪里判断 | 对下一次处理的影响 |
| --- | --- | --- |
| 人 | 在 Web 查看关联主题、摘要、近期记录和正在推进的事 | 提交 Input 补充事实或交办，留下评论指出结论的适用范围 |
| Route 与 Input Reconcile | 读取来源定位和当前祖先链 | 确定消息归属和负责办理的 Chief |
| Secretary 与 Chief | 根据领域待办、工作窗口和材料变化选单。办理时读 Summary，再按需查 Note 和 Work | 核实事实，按需回复、记录待跟进事项或形成新的认识 |
| Task 与 Routine Agent | 按委托目标、已有进展和可见证据推进工作 | 回报处理结果，保留后续可以核验的依据 |
| Weave | 比较各题 Summary、当前挂靠、评论和近期活动，按需读 Note | 调整跨域关系，让后续工作能用到更合适的知识 |

共享上下文由资源及其关系承载。换一个会话也可以沿树找到同一条证据。各角色通过自己的 [World](world.md) 查阅允许访问的部分，[Personal FS](fs.md) 提供路径。人和 Agent 都能提出[评论](comment.md)，由有权维护对象的角色核实。评论不会自动下达任务，挂到共同父题也不会授予对外披露权限。

### 从办事中提炼认识

- **Curate** 回看近期 Input 和会话，整理普通 Note，区分已验证的事实和待查证的推测。后续责任由 Work 承接。
- **Organize** 在本域内选择能覆盖完整含义或责任的最深 Topic。跨多个子题的同一项工作可由共同父题承接。
- **Summary** 复核哪些认识值得下次默认读到。父题综合子题时保留来源、分歧和例外，单次处理经过留在普通 Note。
- **Weave** 据此比较不同分支的关注对象，调整后再由当前领域 Chief 结合新的材料范围修正认识。

例如，读者指出“可续借 14 天”只适用于普通图书。Chief 查阅相关 Note 和借阅规则，核实后把适用条件补进图书馆摘要。下次有人问期刊能续借多久，Chief 就知道要另查期刊规则。

这些动作各自按需调谐。一条 Input 可以当轮办妥，也可以只更新认识，或与多条材料共同支撑一条结论。[普通 Note 与 Summary](note.md#作为-summary-的-note) · [维护选单](secretary.md#chief-空闲时如何选单)

领域 Chief 维护本域内的 Topic 摘要，Default 的子题也遵循此规则。多个领域有参与证据时可以共同维护 Person 和 Address 摘要。Gate 的全局认识由 root Chief 通过 `update_summary` 维护，领域的 [摘要复核](secretary.md#摘要复核) 另行选单。

## 归属调整与责任交接

| 改变的关系 | 谁来调整 | 保留什么 |
| --- | --- | --- |
| 材料挂到 Topic | Route 确定 Input 初始去向，Chief Organize 整理域内 Input、Note 和 Work | 材料身份、来源和已有回执 |
| Topic 挂到 Topic | Gate 按 Me 的明确指令改挂。Weave 从全树寻找相关 Topic，跨域迁移只挂到领域根，也可创建共同领域或提升子树。Chief Organize 决定域内位置 | 被移动节点的 UID、来源 key、子树和材料的直接归属 |

跨域变更后，迁入方和仍独立的迁出方分别收到[归属复核请求](secretary.md#材料归属复核)。域内位置合适时，Chief 可以保留现状。

假设归组前，读者交流群还是独立 domain，它的 Chief 创建了一个 Task。归组后，原 Task 和群消息仍在该子题。未拆分时，下一条带同一 key 的 Input 也到这里，由社区图书馆的 Chief 接手。它能查看原 Task，无需重建。原始地址、回复坐标与 [Output 投递](output.md) 保持独立。

组织变更在事务中检查执行归属、版本、祖先链和环。移动普通子树时要核验子树内在途办理和工作。独立领域被挂到其他节点下时，旧 Chief 的已有执行可以自然收尾，随后由新领域接手。未领取 Input 的负责人随结构变化重新分派，已领取或完成的回执保留实际办理事实，避免重复消费。[域内整理](../../plugins/personal/topic/organize.ts) · [交接校验](../../plugins/personal/topic/organization.ts) · [Input 分派](input.md#挂载分派与执行)

先判断共同理解的价值，再考虑近期负载、独立处理收益和调整成本。相关性分档、挂靠复核、领域预算与具体操作见 [Weave](weave.md)。

### 按 Me 的指令调整主题树

Me 可以在 Web Gate 直接说明要移动的 Topic 和目标位置。普通消息由 Route 判断意图，开头写 `@Gate` 可直接交给根上的 Chief。Gate 在自己的会话和工具范围内执行，复用 Chief Harness。明确的调树指令无需等待 Organize 或 Weave 复核。

| Me 指定的目标 | Gate 执行的操作 |
| --- | --- |
| 已有 Topic | 将选中的子树直接挂到目标下，允许域内和跨域移动 |
| 根节点 Gate | 将选中的子树分别提升为独立领域 |
| 根下新建一个共同父题 | 将 2 至 8 棵子树一起挂到新领域下。可指定名称，也可由 Gate 根据共同职责命名。新领域的 Summary 由接手的 Chief 维护 |

Gate 用 `read_topic` 将 Web 的 `topicId` 解析为资源 UID。按代码仓定位时，`find_repository_topics` 从 [Forge 来源标识](../connector/forge.md) 查仓库名或完整路径，保留原 Forge 和路径供核对。改名和换父都不改变这一标识。同名候选无法区分时先向 Me 澄清。

Gate 根据当前原话区分询问、建议与执行指令。工具限定本次投递的原始 Web Input，写入事务重查 Gate 执行、Input 归属和节点版本。历史消息和评论只能提供参考。每次 `group_topics` 最多处理 8 棵子树，Gate 和 Default 的位置固定。所有挂靠一起提交，失败时清理本次新建的空父题。成功回执列出原父节点、是否移动和目标链接。`status.organization.gateInputUid` 记录授权来源。调整后的关系仍参与后续自主整理。[Gate 工具](../../plugins/personal/topic/root-world.ts) · [共享挂靠逻辑](../../plugins/personal/topic/group.ts)

## 生命周期

| 想解决的问题 | 动作 | 节点去向 |
| --- | --- | --- |
| 静默会话占用资源 | [释放 Chief 会话](chief.md#会话释放) | 树和认识保留 |
| 当前业务不再需要独立 Chief | 改挂到合适领域或交给 Default 托管 | 保留子树，可再次提升 |
| 中间层已无独立价值 | 撤销分组 | 可将唯一孩子上移，再删除冗余层 |
| 存储容量不足 | 按回收资格选择安全叶子 | 通过依赖校验后回收 |

### 撤销分组

复核当前来源身份、知识和责任。长期静默、没有孩子、只剩一个孩子或摘要重复都只是线索。一份仍能指导交付决策的共同方法就可能值得保留这个父题。

`dissolve_topic` 只处理当前职责范围内的分组。Weave 在挂靠复核中仅可撤销选中的 domain，在领域复核中可撤销已查看的 domain。Chief 仅在 `aide:organize` 中撤销本域后代。Gate、Default、承担 primary 职责或绑定 Address 的 Topic 受保护。要先归位直属业务 Input。有知识时，Chief 在 Curate 中通过 `release_topic` 确认当前版本已无独立价值或已妥善沉淀。

对于 A → B → C，读完 B 和唯一孩子 C 后，提交各自的 UID、认识版本与调整理由。工具在同一事务中将 C 挂到 A 下并申请删除 B，若 A 是 Gate，C 就成为独立领域。没有孩子时只申请删除，多个孩子须先分别处理。未完成的投递、Batch、在途执行、Task、Routine、开放的 Ongoing 或同名冲突等阻碍都会使整笔操作回滚。成功后由 Host 完成删除。[撤销实现](../../plugins/personal/topic/dissolve.ts)

### 回收资格

容量不足时按最后业务活动时间检查叶子，没有业务活动时使用创建时间。Gate、Default 以及持有会话、执行、错误或子节点的 Topic 受保护。待处理的 Input、归属该主题的 Task 或 Routine、开放的 Ongoing 也会阻止回收。有知识的叶子需要 Chief 针对当前 `reclamationVersion` 记录释放理由，知识内容或归属变化后重新核验。删除事务重查依赖，没有安全候选时底座拒绝超限写入。[回收校验](../../plugins/personal/topic/retention.ts) · [资源容量与释放](../plugin/resource.md#resource-容量与释放)

同一 key 仍有其他存活候选时，禁止删除或回收 primary，即使其他候选已移出当前子树。最后一个来源 Topic 退出后，同一 key 可以创建新的 primary，历史证据仍引用原实例。

## CRD

`aide.dev/v1alpha5 Topic` 的关键字段分别回答以下问题。完整定义见 [Topic 模型](../../plugins/personal/topic/model.ts) 和 [写入校验](../../plugins/personal/topic/definition.ts)。

| 问题 | 字段与约束 |
| --- | --- |
| 是哪个主题 | `spec.id` 是 Topic ID，`metadata.uid` 标识这个资源实例。Gate 使用保留 ID `gate`。`spec.topicKey` 可绑定来源，`spec.primary` 标记来源兜底职责。两者随 Topic 身份保持不变 |
| 最初挂在哪里 | Topic、Note、Task、Routine、Ongoing 的 `spec.parentRef` 记录首次挂靠，历史数据仅在首次归属可证明时回填 |
| 现在挂在哪里 | `status.move.parentRef` 指向当前父节点，直属孩子由索引反查。Gate 没有父节点 |
| 为什么挂在这里、待了多久 | `status.move.reason` 解释当前关系。系统在首次挂靠和换父时记录 `status.move.since`。只修订理由或确认原挂靠会保留开始时间。[写入规则](../../plugins/personal/node/move.ts) |
| 哪些认识发生了变化 | Summary 正文存放在 Note，`status.summaryRevision` 反映摘要成员或内容变化 |
| 最近何时有业务 | `status.lastInputAt` 从子题异步向所属 domain 传播。读取、梳理和修订摘要不刷新它。[活动传播](../../plugins/personal/topic/conditions.ts) |

Input 单独用 `status.initialTopic` 和 `status.topic` 保存首次和当前归属。需要 Chief 处理时，`status.assess.topic` 记录分派。查看当前父关系、材料路径和引用方式见 [Personal FS](fs.md)。

### 更新范围

Topic 提交后只通知订阅者数据有变化。调用方查身份和当前状态时用 `resource` 或 `byRef`。需要展示待办和历史输出时才用 `get` 或 `list` 生成完整视图。

- Chief 用 `recordPromptUsage` 记录当前 Session 的上下文用量和 Stow 状态。旧 Session 的观测以及重复的用量记录不会触发新版本。
- Gate 交办时用 `recordExternalActivity` 在同一事务内推进 `lastInputAt`。Route 沿归属路径更新活动时间时只提交状态差异，首次命名才同时写入 spec。整条路径与 Input 回执仍一起校验版本、原子提交。
- 回顾开关和回顾计数由 `setReviewEnabled` 一起更新。改挂与删除依旧按[归属规则](#归属调整与责任交接)和[回收资格](#回收资格)核对依赖。

## 验收

- 验证同一来源拆分、跨域路由、兜底与撤销后恢复直达。[Route](../../tests/route.test.ts) · [Agent 工具回放](../../tests/pi-agent.test.ts)
- 验证 Gate 按 ID 归组、按仓库定位、拒绝过期授权和批量移动回滚。[Gate](../../tests/gate.test.ts) · [Route 与 Chief 回放](../../tests/pi-agent.test.ts)
- 从来源进入并定位当前 Chief，检查嵌套子树和换父后的接手情况。[接纳](../../tests/topic-intake.test.ts) · [树与范围](../../tests/topic-tree.test.ts) · [归属与并发](../../tests/topic-ownership.test.ts)
- 验证来源身份、Default 托管与流出、已有工作保持归属、已完成消息不会重放。[默认主题](../../tests/default-topic.test.ts) · [Weave 场景](../../tests/weave.test.ts)
- 验证重启后继续协调、知识释放后又有新证据、撤销受阻时整笔回滚。[知识维护](../../tests/note-knowledge.test.ts) · [删除保护](../../tests/topic-delete.test.ts) · [真实效果评估](weave.md#效果验证)
