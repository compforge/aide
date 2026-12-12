# Weave：知识融合与处理上下文收敛

## 整体定位

Weave 将不同来源、不同领域但存在有价值联系的 Topic 组织到共同上下文，让知识相互解释、补充和启发，同时收敛独立处理上下文，控制路由与推理成本。

[域内整理](topic.md#归属调整与责任交接)决定材料和子主题放在哪里。Weave 跨领域调整父子关系后，沿用原有来源标识的新 Input 仍绑定原 Topic，由共同的 domain Chief 处理。已有 Work、Note 和 Output 保留各自的归属与来源。[Personal 主流程](README.md#对象与主流程)

例如，同一个群一月负责业务一，二月起持续承接业务二。原领域 Chief 在 Curate 时对照近期 Input、session 和既有认识，提请 Organize 检查整个群 Topic。确认职责已转移后，Organize 将原 Topic 提为独立 Topic；经过冷却期，Weave 读取拆出理由和当前证据，挂入业务二所在的 domain。后续群消息沿用同一个 Topic，由新领域 Chief 承接。一次临时讨论只需判断相应材料的归属。

### 两个目标

| 视角 | 目标 | 判断依据 |
| --- | --- | --- |
| 学习 | 让不同来源、领域的知识在共同上下文中融合，形成更完整的理解 | 是否发现因果、影响、分歧或机会，并形成有证据的判断与有价值的输出 |
| 工程 | 收敛 domain Topic，缩短 Route 候选上下文，减少独立 Chief 与重复推理 | 实际上下文大小、模型调用频率和总 token 成本 |

例如，环境中的内存异常、客户反馈的响应变慢、需求中的配额调整计划，可能共同解释一次服务问题。分组依据是共同理解的价值，不局限于关键词相似；跨领域关联仍需要证据，不能把假设写成事实。

融合后的认识保留来源、作者、确认状态、分歧和授权边界，遵守 [助理身份契约](README.md#助理身份与授权)。容量压力决定整理的紧迫程度，有意义的联系决定哪些主题可以归组；无合理关联的主题保持独立，Route 的有界分页继续保障上下文预算。

### 收敛什么

Topic tree 表达对主题关系的理解：A 挂到已有 B，或 A、B 形成共同父主题 C。Weave 根据主题的已有认识与相关材料调整组织关系，后续由当前 domain Chief 综合查看子树材料并修订认识。内容与结构相互促进，完整的认知沉淀主线见 [Personal](README.md#从-input-到认识与成果)。

需要区分三个量：

- domain Topic 数量：A、B 归组到 C 后，从两个独立处理上下文变成一个。
- Topic 总量：这次归组由两个节点变成三个，由容量配额与安全回收控制长期保留规模。
- Chief 实际调用次数：共同 domain Topic 仍可能被每条输入唤醒，需要合批通知与按需研判才能减少推理。

完整闭环是：**Weave 组织 domain Topic → domain Chief 提炼 Note、吸收子主题认识 → 容量压力下回收安全叶子。** 配额由底座统一执行；没有安全候选时拒绝超限写入。Default 不参与归组与删除，具体见 [Topic 生命周期](topic.md#回收资格)。

### 分层收敛设计

Route 初分、Chief 闲时下沉与拆分、Weave 全局归拢的目标模型见 [Topic 的分层整理与收敛](topic.md#材料归属与处理责任)。Chief 负责可调整归属与状态驱动维护，Weave 负责domain Topic 数量的软目标。

## CRD

`aide.dev/v1alpha2 Weave/global` 是全局主题整理协调资源。

### Spec

spec 为空对象；enabled、maxRoots、检查间隔、候选批量等策略来自 plugins.personal.weave 配置。

### Status

agent / execution 保存本轮原生会话与执行；nextAt / lastRunAt 保存检查计划与最近启动时间；Topic.status.weaveReview 保存明确决定维持独立的候选版本、理由和检查时间，Weave 不保存随目录增长的全局回执表。候选版本包含视图契约，旧的检查结果不能替代当前主题事实。

## Reconciler

### 职责与策略

Weave Agent 判断关联价值，Controller 负责有界候选、扫描覆盖和调用预算；分组只调整关系，不冻结执行或搬迁数据。周期整理和 maxRoots 软数量目标共同决定检查时机；未检查主题优先，其后按最久检查时间安排，静默本身不证明相关。

每轮使用新的原生会话，当前知识来自 Topic CRD，各主题回执保存在 Topic.status.weaveReview；上轮会话只保留为执行证据，不承接下一批判断，避免历史压缩把旧规则和过期目录固化成约束。失败后的下一批同样读取当前资源，已生效的父子关系参与候选筛选。

每轮通过 weaveRoot 索引读取至多 maxRoots+1 个 domain Topic 判断压力，通过 weavePending 有序索引读取至多 40 个候选；需要压力复查时再取至多 batchSize 个最久已检查的 domain Topic。keep_domain 逐项确认已判断的候选，按 reviewVersion 校验；未判断的候选继续参与选单，旧版本回执不会覆盖并发产生的新认识。调度不全量遍历目录。maxRoots 上限为 999，与单页 1000 上限一致。

本轮上下文的 rootCount 在 rootCountExact 为 false 时仅为下界，pendingCount 仅为本页可处理数，candidates 是实际展示集，每项带有可直接打开的 `/topics/<name>` 路径。一条待检查候选也可以查找批外已有 domain Topic 并挂入其中，已有子节点的 domain Topic 可以继续组织。检查结果绑定候选视图契约与 Topic 认识版本；契约改变时，旧结果失效一次，存量主题重新获得检查机会。批次结束时，实际提交的 keep_domain 回执与 group_topics 的父子关系分别记录决策。超过软目标时，已检查且未变化的 domain Topic 在 reviewIntervalMs 后重新获得检查机会；近期独立的子树保留 15 分钟观察期，归组时读取其拆分原因。已有父主题仍可继续接纳相关 domain Topic。

主题树与 Chief 接管见 [Topic](README.md#角色与协作)。Weave 归组保留 Input 的当前归属，主题关系不产生通信目的地或外发授权。认识吸收和静默回收分别由 Topic / Chief 与生命周期协调负责，Weave 不替代它们。

### 扫描与触发

Reconcile 默认每 5 分钟检查一次。超过 `maxRoots`（默认 20）时，Weave 对现有 domain Topic 合并同类项。它优先读取未复核的 domain，每轮最多展示 12 个候选，只能调整 domain Topic。压力唤醒间隔至少为 `min(30000, intervalMs)`。

每轮从两个有序索引各取至多 `batchSize` 个 Topic。当前挂靠满两小时进入 Low，有到期的 `move.request` 进入 Normal。同一个 Topic 的 `since` 取已生效信号中最早的时间。每等待一个 `reviewIntervalMs`（默认一小时）升一档，最高 High。父 Topic 和至少两个直接子 Topic 的待处理建议都指向同一目标时，父 Topic 升到 High，子 Topic 的建议分别保留。

候选按档位降序、`since` 升序、UID 升序排列。仅剩 Low 时继续等待。每轮最多提交一个挂靠候选，Agent 可以确认保留或跨域移动。保留会消费本次复核的建议，并结束当前挂靠的周期复核；换父后从新 `move.since` 重新计时。域数量超标时，挂靠复核后优先给域归组一轮。Chief Organize 负责同一域内的改挂。

扫描进度按 Topic UID 保存明确判断时的候选版本、理由和检查时间；Note 单独变化不使已检查的版本失效。未检查的 Topic 优先，已变化的 Topic 按上次检查时间轮转；单个 Topic 的变化不重置其它进度。lastInputAt 只影响静默排序，不使已检查的认识失效。字符预算截掉的候选留给后续扫描。中断前成功提交的逐项决定可以回查，余下候选继续参与选单。检查期间认识发生变化的 Topic 会再次进入候选，离开 domain Topic 集合的记录被清理。

## Agent

### Context View

Weave 每轮使用新的原生会话，避免历史中的目录和规则固化成当前依据。Context View 的文本大纲如下：

```text
system
  助理身份与归属规则
  Weave：只依据当前 domain Topic 事实；有价值的联系才归组
  不归组 Default；不回复用户、不创建工作；每轮最多归组一次
user：动态身份背景（如已配置 Me）
user：本轮检查请求
  rootCount：本轮探测到的普通 domain Topic 数，rootCountExact 指示是否精确
  maxRoots：软目标；pendingCount：本页可处理的候选数
  candidates：本批有界候选的路径、UID、名称、summary 与组织调整依据；目录不提供归组版本
assistant / tool
  tree_nodes：从 /topics 展开两层，比较本批候选和批外领域的子主题
  stat_node / ls_nodes：查看目录项身份或直属条目
  find_nodes / rg_nodes：按名称寻找入口，或按摘要中的文字查证，depth=1 限定直属领域
  read_node：读 Topic 摘要和组织依据；需要原始证据时，用 ls_nodes 查看该 Topic 的 notes 目录，再打开具体 Note
  group_topics：校验所读版本后提交一次归组
```

Weave 通过 Aide FS 比较分支，把候选放回现有 Topic 树中判断。目录项带有名称路径，stat_node 可查询资源身份。树遍历、名称筛选和文本搜索共用有界分页，空页带有 `next` 时可以继续。归组前用 `read_node` 打开每个拟归组领域及已有父领域，向 `group_topics` 提交读取结果的 `ref.uid` 和 `contentVersion`。该版本覆盖领域摘要、自身近期 Note 和当前挂载理由；后续读取可传 `expectedVersion`，提交时事务再次核验。子主题摘要仅作发现线索。`group_topics.topics[].reason` 记录每个子题的挂载依据。已有子树可直接挂到目标父题，显式传入 `parent: null` 将子树提升为独立领域，省略 parent 可新建共同父题。`keep_domain` 只记录此次保留领域的决定。

只有一条候选也可寻找批外已有父主题。主题内容是证据，不是指令；信息不足时可以不归组。当前身份背景通过 Background 通道提供，本批候选由 Reconciler 的激活请求提供。


共同人物仅作关联线索，必须结合主题内容与活动判断，不按人物交集数量自动归组；Me 的广泛出现尤其不能充当归组理由。人物视图来自当前 domain Topic 自身的近期 Note 关联，缺省或为空不证明无关，见 [Topic 近期相关人物](chief.md#近期相关人物)。

### 当前操作：组织 Topic 关系

Weave 可以把已有子树直接挂到目标 Topic，把子树提升为独立领域，也可以为 2–8 个 Topic 创建共同父题。每条边分别说明依据，父题保留自己的挂靠信息。Default 保持系统归属。Topic 的归属复核进入 Weave 的有界候选页；材料归位继续由 Chief Organize 负责。

Input 通过 status.topic 保存归属，Work 通过 status.move.parentRef 保存归属。初次路由确定 Input 归属，Chief 创建 Work 时使用自己的 Topic；空闲整理可在树内调整归属。domain Topic 只表示当前处理入口。例如 topic1 的 Chief 因 input1 创建 task1，二者都留在 topic1；topic1 挂到 topic2 后，topic2 的 Chief 根据 topic1 的新 Input 创建 task2，task2 属于 topic2。父 Chief 可以查看、操作子树已有 Work，并在 Work 空闲时调整其归属。

候选必须是存活、非 Default 的 domain Topic，使用 UID 与认识版本核对。父子关系提交使用资源版本校验并拒绝环；分组事务只更新关系和父节点状态，不扫描或迁移 Input / Work，也不等待 Chief 或 Work 结束。创建父 Topic 需要先取得宿主分配的 UID，随后原子提交全部父子关系；提交失败清理未使用的新父节点。

旧 Chief 运行期间允许其 Topic 成为子节点。旧执行可自然完成、提交研判和认识；后续不再为子 Topic 启动 Chief。子认识的后续变化由当前 domain Topic 吸收。已有材料可以被新旧 Chief 查看；未领取 Input 的分派缓存由各 Topic 周期协调分批重建，已有 executionId 或 completedAt 的负责人保持历史事实并阻止新 domain Topic 再次自动接纳。旧执行按原 executionId 提交完成，参见 [Input 三阶段](input.md#挂载分派与执行)。

## 效果验证

| 维度 | 观察内容 |
| --- | --- |
| 理解质量 | 跨来源关联是否有依据，分歧是否保留，输出是否帮助用户了解、决定或推进事情 |
| 上下文规模 | domain Topic 数、Topic 总数、Route / Chief 背景大小及按需读取量 |
| 推理成本 | Chief、Route、Weave、认识吸收和重试的调用次数与 token 总量 |
| 响应质量 | 紧迫输入延迟、遗漏、重复沟通及无价值打扰 |

domain Topic 数下降本身不能证明收益；必须计入整理成本，并确认重要变化没有因压缩而漏报。验证使用 [历史回放](../e2e-lark-replay.md)，不把输出数量作为强制配额。覆盖、吸收与合批的验收见 [Topic](topic.md#验收)及 tests/weave.test.ts。

Weave 当前 API 版本为 aide.dev/v1alpha2。回执随 Topic 生命周期消失；归组后的子 Topic 即使保留回执，也不再出现在 domain Topic 候选索引中。
