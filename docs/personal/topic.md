# Topic

Topic 按事项组织 Input、Note、Work 和相关沟通。父子关系表达主题范围，也决定材料由哪个 Chief 处理。一个 Topic 可以跨多个场合，同一场合也能涉及多个 Topic。[Personal 主流程](README.md#从-input-到认识与成果)

## 材料归属与处理责任

| 节点 | 材料与职责 | 处理者 |
| --- | --- | --- |
| 根 Gate | Me 与 Aide 的单聊、跨域查询和交办、全局 Routine | root Chief |
| 根的直接子节点（domain） | 本领域及其子树的输入、认识和工作 | 各自的 domain Chief |
| 更深的子 Topic | 本主题的局部证据、认识和工作 | 所属 domain Chief |

为控制唤醒成本，当前只有根和直属领域独立运行 Chief。主题划分可以继续细化。

Gate 是唯一无父节点的 Topic。Web 的 `/gate` 从这里进入。Lark 单聊和群内提及按各自的 `topicKey` 进入对应 Topic，回复回到原聊天。见 [World](world.md) 和 [Chief 接纳与执行](chief.md#reconciler)。

- **材料归属。** [Route](route.md) 确定 Input 的挂载点。查祖先和后代时可以沿父子关系遍历整棵树。
- **处理责任。** 从挂载点向上找最近的独立接活节点，[Secretary](secretary.md) 为其选单。反过来，从某个节点向下确定办理范围时，遇到下一个独立接活节点就停在那里，该节点和它的材料由它自己处理。[树查询](../../plugins/personal/topic/tree.ts) · [办理范围](../../plugins/personal/topic/scope.ts)

## 主题、人物与场合

Topic 摘要保留对事情的认识，包括适用范围、约束、决策及其依据。[Person](person.md) 和 [Address](address.md) 分别保留对人和沟通场合的认识。三者通过 Input 和 Note 关联。

领域 Chief 维护本域内的 Topic 摘要。多个领域若各自保留了人物发言或场合使用的证据，就能共同维护对应的 Person 或 Address 摘要。具体证据和并发派单规则见[摘要复核](secretary.md#摘要复核)。

## 主题认识与汇总

普通 [Note](note.md) 保存事实和方法，[Work](work.md) 承接需要继续推进的责任。确定归属时，选择能覆盖整篇 Note 含义或整项 Work 职责的最深 Topic。

Topic 的 Summary 提炼下次处理这个主题时值得默认读到的认识。它可由多篇 Note 组成，读取时合成一份正文，`status.summaryRevision` 随成员或内容变化。父主题可综合子主题的结论，保留来源与分歧。业务活动时间 `lastInputAt` 从子节点异步向上传播；阅读、梳理和修改摘要不刷新它。[Note](note.md) · [Secretary](secretary.md)

例如，仓库 Topic 可以持续接收已合入 MR 的 Input。针对某个 MR 的决定或待办可归入已有的对应子 Topic。若几份 MR 的评审证据共同支持一条在该仓适用的兼容性约定，这条 Note 归仓库 Topic；跨这些 MR 的同一项迁移工作也归仓库。仓库摘要可据此提炼评审时值得默认了解的约定。重复的状态更新本身可以不产生新的 Note 或 Work。

## 生命周期

### TopicLocator 能力

Topic 有两种来路。外部来源可在 Input 上带稳定的 `topicKey`，比如某个仓库或 Lark 群话题。Channel 或 Source 的 locator 只提供定位线索。入站先按 Input 身份去重，Route 再按 key 复用或创建 Topic；并发接纳同一 key 只绑定一个可接纳实例。显式选择已有 Topic 时可直接给 `topicId`。来源建议的名称只用于新建时展示。[定位接口](../../plugins/personal/topic/locator.ts) · [来源规则](route.md)

Aide 也可以自行组织 Topic。没有明确定位线索的 Input 由 Route 在当前主题中选择归属；Chief 可以在责任树内创建子主题，Weave 可以为相关领域建立共同父主题。已有来源 key 继续指向原节点，后续输入仍然找得到它。[Weave](weave.md)

### 默认主题

从根的单聊进入且没有合适领域的请求由根承接。其他没有合适归属的输入进入 Default。系统首次需要时创建并持续复用这个 domain Topic。Default 固定挂在 Gate 下，不能移动或删除。Weave 可让它[托管独立子题](weave.md#default-托管)，也可将子题迁出或提升为独立领域。Default 与其他领域按相同的参与证据维护共享摘要。主动联系 Me 的地址由 Channel 单独确定。[默认通知地址](../channel/README.md#默认通知地址)

### 归属调整与责任交接

Input 的 `status.initialTopic` 记录最初接收它的 Topic，`status.topic` 记录当前挂载点。从根转给 domain 时，原消息的身份、地址和回复坐标随它保留，根仍可按首次接收方查询。Task、Routine、Ongoing 用 `status.move.parentRef` 指向所属 Topic。Note 通过 subject 或相关人物、地址提供认识；Output 使用实际回复地址或显式目标投递。树上的位置不赋予额外权限。[Input](input.md) · [Ongoing](work.md#ongoing) · [Output](output.md)

Chief Organize 整理域内材料并调整域内子 Topic 的父节点。Weave 按各 Topic 的职责跨域调整子树。改变父子关系保留材料的直接归属；单独移动材料保留身份及回执，已完成的 Input 不会因此再次消费。结构写入在事务内核验操作者、祖先链、环和在途执行。Weave 移交已有子树时校验在途执行；归组领域时旧 Chief 可以收尾，后续处理由新 domain Chief 接手。[树内整理](chief.md#按-input-选择工具) · [跨领域组织](weave.md)

### 撤销分组

一个 Topic 可以由 Weave 或 Chief 创建，后来也可能承接独立职责。复核时先看当前的来源身份、长期认识和业务责任，再判断它是否仍值得作为一层分组保留。长期静默、没有孩子、只剩一个孩子和摘要重复都是线索。即使下属群聊已停止讨论，一份仍然指导交付决策的共同方法也足以保留这个 Topic。

`dissolve_topic` 只撤销当前职责范围内的冗余分组。Weave 在挂靠复核中仅可撤销选中的 Domain，在领域复核中可撤销已查看的 Domain。Chief 仅在 `aide:organize` 中撤销本域内的后代。Gate、Default、带 `topicKey` 或绑定 Address 的 Topic 受保护。仍有直属业务 Input 时先核对归属。对于有知识的节点，Chief 在 Curate 中通过 `release_topic` 确认当前版本已无独立价值或已妥善沉淀，新的知识会使许可失效。缺少许可时保留分组。

例如 A → B → C，若 B 的职责已完全由 C 覆盖，读完 B 和 C 后，提交各自的 UID、认识版本与调整理由。工具在同一事务中将 C 挂到 A 下并申请删除 B。C 的身份、子树和材料归属保持原样。若 A 是 Gate，C 成为独立领域。B 没有孩子时只申请删除，有多个孩子时需先按相关性分别处理。未完成的投递、Batch、在途执行、Task、Routine、开放的 Ongoing 或同名冲突等阻碍会使整笔操作回滚。提交成功后由 Host 完成删除。见 [验证场景](../../tests/weave.test.ts)。

### 回收资格

释放静默 Chief 会话会保留 Topic。容量不足时，底座按最后业务活动时间检查叶子节点；没有 Input 时使用创建时间。Gate、Default 以及持有会话、执行、错误或子节点的 Topic 受保护。待处理的 Input、仍归属该主题的 Task 或 Routine、开放的 Ongoing 也会阻止回收。有知识的叶子还需要 Chief 针对当前 `reclamationVersion` 记录释放理由，Note 内容或归属变化会使旧许可失效。没有安全候选时，底座拒绝超限写入。[资源容量与释放](../plugin/resource.md#resource-容量与释放)

复核回收时应覆盖嵌套子树、重启后继续协调，以及签发许可后又有新材料到达的情况。删除在事务中重新检查依赖。新输入以后可以用同一 key 创建新的 Topic，其 UID 独立；历史证据继续引用原实例。

## CRD

`aide.dev/v1alpha5 Topic` 有独立 ID 和 UID。Topic、Note、Task、Routine、Ongoing 的 `spec.parentRef` 记录首次挂靠，历史数据仅在首次归属可证实时回填。`status.move.parentRef` 指向当前父节点，直接子节点由索引反查。`since` 由系统在首次挂靠或换父时记录，修订 `reason` 保留原时间。参与者通过 [Comment](comment.md) 提交 `purpose=move` 的归属建议。FS 的 `stat` 和 `read` 在父节点可见时返回 `move`。系统以保留 ID `gate` 创建并复用根节点。[Topic 模型](../../plugins/personal/topic/model.ts)

## Aide FS 中的 Personal 目录

Personal 将可浏览资源投影到 [Aide FS](../plugin/resource.md#resource-fs)。顶层有 `/topics`（Gate）、`/persons`、`/addresses`、`/inputs` 和 `/outputs`。子 Topic 直接挂在父 Topic 下。每个 Topic 都有 `notes/`、`works/tasks/`、`works/routines/`、`works/ongoings/` 和 `inputs/`，各层只列本 Topic 直接归属的材料。递归探索使用 tree 或 find，列目录返回的名称路径段可直接用于读取或查询元信息。

Topic、Person、Address、Task 和 Routine 有活跃摘要时，其目录出现只读的 `README.md`。读取返回组合正文、版本和来源 Note 引用，多份摘要的引用包含正文区间。编辑通过原有领域工具完成。`notes/` 列出普通 Note 和组成摘要的 Note。人物和场合的关联 Note 仍以软链接出现。

同一父 Topic 下的活动子 Topic 按 FS 显示名精确匹配，创建、改名和归组时在写入事务中检查唯一性。显式写入遇到冲突后由调用方换名，自动来源的同名标题从 `标题 (2)` 起顺延。不同父目录可以各有同名 Topic。历史同名项仍可按 FS 返回的限定路径访问，更新状态时保留原名。

Input 的主路径为 `/inputs/<name>`。其 `status.topic` 确定哪一个 Topic 的 `inputs/` 显示链接。换归属后主路径稳定，旧链接消失。首次接收方和历史回执仅作为历史证据。Output 在 `/outputs` 与所属 Topic 的链接共用一个名字，由 UTC 创建时间和最多 48 个 Unicode 码点的正文预览组成。创建时尚无正文的流式回复用「回复 + Topic ID」定位。名字固定后可复制路径读取后续正文。领域 Chief 的当前目录是自己的 Topic，本轮 Input 可携带材料所在的相对路径。Gate、领域 Chief、Route 和 Weave 按自身视图访问这些路径。

## 验收

[接纳测试](../../tests/topic-intake.test.ts)覆盖输入接纳，[归属测试](../../tests/topic-ownership.test.ts)覆盖树调整与并发，[默认主题](../../tests/default-topic.test.ts)和[删除测试](../../tests/topic-delete.test.ts)覆盖保护条件；跨领域组织见 [Weave 场景](../../tests/weave.test.ts)。
