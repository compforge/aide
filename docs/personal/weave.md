# Weave 与 Topic 树的动态调整

## 整体定位

Weave 按业务和知识相关性划分 Domain。先识别各子树持续关注的对象，再考虑近期业务量、Chief 的注意力和调整成本。`maxDomains` 是软目标，计入 Gate 下除 Default 以外的独立领域。

| 方向 | 何时调整 |
| --- | --- |
| 聚合 | 不同 Topic 持续关注同一业务对象或共享决策依据，挂入合适的已有领域或创建共同父题 |
| 拆分 | 子树职责独立且持续繁忙，单独处理有助于减少竞争，可提升为领域 |
| 迁移 | 业务重心转移，另一领域的知识对当前判断更有帮助 |
| 收缩 | 新出现的空领域或曾用于聚合的父题已无独立价值，检查是否可以[撤销分组](topic.md#撤销分组) |

[域内整理](topic.md#归属调整与责任交接)决定材料和子主题放在哪里。Weave 跨领域调整父子关系后，沿用原有来源标识的新 Input 仍绑定原 Topic，由共同的 domain Chief 处理。已有 Work、Note 和 Output 保留各自的归属与来源。[Personal 主流程](README.md#对象与主流程)


### 相关性分档

Weave 先比较 [Summary](note.md#可选的认识维度)，结合挂靠理由和意见，必要时查阅子题与普通 Note。以下五档引导语义判断，不打分、不累计线索。优先选择范围合适的已有父题。没有合适父题时，即使领域数低于预算，也可新建共同父题。

| 相关性 | 例子 | 如何判断 |
| --- | --- | --- |
| 极强 · 同一事项 | 同一次故障的用户反馈和修复记录，同一个需求的讨论和实现 | 优先归组，保留各来源的证据和分歧 |
| 强 · 同一产品、系统或业务对象 | 同一个云上工作台的权限排查群与下载故障编码会话，同一订阅产品的账单与退款 | 可以共享业务父题，允许是不同故障、不同原因 |
| 较强 · 相关职责 | 代码评审与合并规则，部署与回滚计划 | 能用共同知识改善后续判断时归组 |
| 一般 · 相似方法 | 两个服务都使用 SQLite，两个团队都在优化重试 | 通常分开，进一步核对是否持续共享工程决策 |
| 弱 · 表面重合 | 同一个人参与、同一代码托管平台、都来自编码助手 | 只作为查找线索，缺少业务证据时保持独立 |

例如，两个来源持续讨论同一个云上工作台，就可以建立“云上工作台”父题。若编码会话还大量涉及其他产品，只考虑其中合适的子树。超出本轮移动范围时，用 `comment_node` 留下建议。来源的业务重心改变后，可以再改挂。

### Default 托管

先找相关领域或有意义的公共父题。业务相对独立、工作量零散、单独占用 Chief 收益较小时，可将整棵子树挂到 Default。尤其在超过 `maxDomains` 时，先比较相关性，再考虑哪些分支适合共享处理资源。仅凭沉默或超额不能决定迁移。仍需要独立关注的业务可以保留。

Default 由系统按需创建。若此前没有兜底输入，首次超预算且要启动复核时也会准备 Default。若存储容量已满，Weave 继续复核已有领域。通过 `read_node` 的 `default=true` 识别它，按现有父题校验 UID 和版本。Default 固定在 Gate 下，不能被移动、撤销或作为候选确认。托管保留原 Topic、来源和材料归属。Default Chief 在[自身摘要](note.md#可选的认识维度)中分开描述独立方向。

托管子题仍参加挂靠和业务负载复核。出现合适领域时可以迁入，持续繁忙且需要独立关注时可提升到 Gate。Default 域内的整理仍归 Chief Organize。

### 两个目标

| 视角 | 目标 | 判断依据 |
| --- | --- | --- |
| 学习 | 让不同来源、领域的知识在共同上下文中融合，形成更完整的理解 | 是否发现因果、影响、分歧或机会，并形成有证据的判断与有价值的输出 |
| 工程 | 收敛 domain Topic，缩短 Route 候选上下文，减少独立 Chief 与重复推理 | 实际上下文大小、模型调用频率和总 token 成本 |

例如，环境中的内存异常、客户反馈的响应变慢、需求中的配额调整计划，可能共同解释一次服务问题。分组依据是共同理解的价值，不局限于关键词相似；跨领域关联仍需要证据，不能把假设写成事实。

融合后的认识保留来源、作者、确认状态、分歧和授权边界，遵守 [助理身份契约](README.md#助理身份与授权)。容量压力决定整理的紧迫程度，有意义的联系决定哪些主题可以归组；共享 Default 的独立主题保留各自的边界，Route 的有界分页继续保障上下文预算。

### 收敛什么

Topic tree 表达对主题关系的理解：A 挂到已有 B，或 A、B 形成共同父主题 C。Weave 根据主题的已有认识与相关材料调整组织关系，后续由当前 domain Chief 综合查看子树材料并修订认识。内容与结构相互促进，完整的认知沉淀主线见 [Personal](README.md#从-input-到认识与成果)。

需要区分三个量：

- domain Topic 数量：A、B 归组到 C 后，从两个独立处理上下文变成一个。
- Topic 总量：这次归组由两个节点变成三个，以后可撤销冗余分组，也可在容量压力下回收安全叶子。
- Chief 实际调用次数：共同 domain Topic 仍可能被每条输入唤醒，需要合批通知与按需研判才能减少推理。

完整闭环是：**Weave 组织 domain Topic → domain Chief 提炼 Note、吸收子主题认识 → 容量压力下回收安全叶子。** 配额由底座统一执行；没有安全候选时拒绝超限写入。Default 只可作为已有父题参与归组，具体见[默认主题](topic.md#默认主题)。

### 分层收敛设计

Route 初分、Chief 闲时下沉与拆分、Weave 全局归拢的目标模型见 [Topic 的分层整理与收敛](topic.md#材料归属与处理责任)。Chief Organize 调整领域内的归属。Weave 复核整个树的挂靠关系，并在领域过多时集中比较各领域。

## CRD

`aide.dev/v1alpha2 Weave/global` 是全局主题整理协调资源。

### Spec

spec 为空对象；enabled、maxDomains、检查间隔、候选批量等策略来自 plugins.personal.weave 配置。

### Status

agent / execution 保存本轮原生会话与执行，nextAt / lastRunAt 保存检查计划与最近启动时间。复核时间和已检查的候选版本都取自当前挂靠以来最近一条 `keep_domain` 评论，分别读取 `at` 和 `targetVersion`。修改挂靠理由时，`reviewedContentVersion` 用于校验读取时的 Topic 和 Note 内容。候选版本包含视图契约，旧的检查结果不能替代当前主题事实。

## Reconciler

### 职责与策略

Weave Agent 判断关联价值，Controller 负责有界候选、扫描覆盖和调用预算；分组只调整关系，不冻结执行或搬迁数据。周期整理和 maxDomains 软数量目标共同决定检查时机；优先检查未复核的领域，按页轮转已确认的领域，静默本身不证明相关。

每轮使用新的原生会话，当前知识来自 Topic CRD，各主题的复核进度由当前挂靠和评论共同记录；上轮会话只保留为执行证据，不承接下一批判断，避免历史压缩把旧规则和过期目录固化成约束。失败后的下一批同样读取当前资源，已生效的父子关系参与候选筛选。

每轮通过 `weaveRoot` 索引读取至多 `maxDomains + 1` 个领域判断压力。超过软目标时，通过同一索引按页轮转，每轮最多比较 40 个领域及其复核评论。页内先选没有复核记录的领域，再选候选版本已变化的领域，最后选版本未变但已到复查时间的领域。`keep_domain` 提交时校验 `reviewVersion`，防止旧判断覆盖新认识。`maxDomains` 上限为 999，与单页 1000 上限一致。

本轮上下文的 domainCount 在 domainCountExact 为 false 时仅为下界，pendingCount 仅为本页可处理数，candidates 是实际展示集，每项带有可直接打开的 `/topics/<name>` 路径。一条待检查候选也可以查找批外已有 domain Topic 并挂入其中，已有子节点的 domain Topic 可以继续组织。检查结果绑定候选视图契约与 Topic 认识版本；契约改变时，旧结果失效一次，存量主题重新获得检查机会。批次结束时，实际提交的 keep_domain 回执与 group_topics 的父子关系分别记录决策。超过软目标时，已检查且未变化的 domain Topic 在 reviewIntervalMs 后重新获得检查机会；近期独立的子树保留 15 分钟观察期，归组时读取其拆分原因。已有父主题仍可继续接纳相关 domain Topic。

主题树与 Chief 接管见 [Topic](README.md#角色与协作)。Weave 归组保留 Input 的当前归属，主题关系不产生通信目的地或外发授权。认识吸收和静默回收分别由 Topic / Chief 与生命周期协调负责，Weave 不替代它们。

### 扫描与触发


Reconcile 默认每 5 分钟扫描一次。挂靠与领域两类复核共用 Agent，近期业务压力可以提前触发挂靠复核。

- **挂靠复核（`placement`）**。Gate 是唯一没有父节点的 Topic。其余 Topic 共用一个按 `move.since` 计算的到期索引，挂靠满两小时即可入选，包括挂在 Gate 下的 Domain。Topic 写入时校验 Default 固定挂在 Gate 下，扫描时跳过它。
- **业务负载（`workload`）**。常规扫描从最近 32 条已归属业务 Input 中观察过去 24 小时的活动。一个域内子 Topic 在当前挂靠和最近一次确认之后收到至少 8 条，就可以提前以 High 参与挂靠复核。沿用 `placement` 的授权范围、候选排序和 `keep_domain` 回执。移动或确认后，旧的一批 Input 不会重复触发。该样本只用来发现集中流量。
- **领域归组（`domains`）**。Domain 数量超过 `maxDomains`（默认 20）时，额外比较现有领域。优先读取未复核的 Domain，每轮默认最多展示 12 个候选。额外扫描的间隔至少为 `min(30000, intervalMs)`，保留原定的挂靠扫描时间。

`read_node` 按需提供来源身份标志、孩子数量、直属材料数量、知识释放状态和近期业务量。`recentInputCount` 与 `recentSubtreeInputCount` 按当前归属统计过去 24 小时仍保留的直属和整棵子树的业务 Input，排除内部维护，覆盖范围可以超过触发样本。比较子树、兄弟和整个领域时要区分重复通知与独立业务，数量本身不能决定拆分或退出。

例如 Gate 下只有 A、B 两个领域时，A 到期就可以触发比较。若 A、B 共享长期职责，Weave 可以新建共同领域 C，把 A、B 连同各自子树挂到 C 下，C 挂在 Gate 下。

每轮按挂靠时间轮转一页，最多检查 `batchSize` 个挂靠以及最近 32 个有评论的 Topic。复核记录存放在评论中，按页轮转可避免刚复核的老挂靠一直占据首页。只统计当前挂靠以来、最近一次确认之后的普通评论和 `purpose=move` 评论。逐条排除 Weave 自己发的评论，其他作者的意见仍参与计算。复核时先用 `read_node` 查看正文和意见，按职责与证据判断。详见[评论紧急度](comment.md#复核紧急度)。

普通评论从 Low 起。挂靠满两小时或收到明确归属建议时直接进入 Normal。等待起点取最早的有效信号。每等待一个 `reviewIntervalMs`（默认一小时）升一档，最高 High。累计至少 3 条且最近一个间隔仍有新增时可直接到 High。候选依次按档位、等待时间、评论数和 UID 排序。仅剩 Low 时继续等待。每轮最多提交一个挂靠候选。

确认保留时，`keep_domain` 只写一条带有候选版本的共享 `move` 评论，Topic 本身保持不变。评论可附上判断理由，省略时记录简短确认。普通 `comment_node` 建议不算复核。保留原挂靠时 `move.since` 和 `move.reason` 不变。换父后从新 `move.since` 重新计时。域数量超标时，挂靠复核后优先给域归组一轮。Chief Organize 负责同一域内的改挂。

挂靠复核从 `move.since` 与最近一次复核评论时间的较晚者起算，满两小时再次入选。复核评论过期或被挤出最近 20 条后，按挂靠时间计算。摘要、名称或组织依据改变后，已挂靠满两小时的 Topic 可以提前重新入选。单独修改 Note 或刷新 `lastInputAt` 不改变候选版本。复核意见与进度也不改变 Topic 的内容版本。字符预算截掉或执行中断时未确认的候选留给后续扫描。

## Agent

### Context View

Weave 每轮使用新的原生会话，避免历史中的目录和规则固化成当前依据。Context View 的文本大纲如下：

```text
system
  助理身份与归属规则
  Weave 根据当前 Topic 事实判断归组价值
  Default 只可作为已有父题；不回复用户、不创建工作；每轮最多归组或撤销一次
user：动态身份背景（如已配置 Me）
user：本轮检查请求
  domainCount：本轮探测到的普通 domain Topic 数，domainCountExact 指示是否精确
  maxDomains：软目标；pendingCount：本页可处理的候选数
  candidates：本批有界候选的路径、UID、名称、summary 与组织调整依据；目录不提供归组版本
assistant / tool
  tree_nodes：从 /topics 展开两层，比较本批候选和批外领域的子主题
  stat_node / ls_nodes：查看目录项身份或直属条目
  find_nodes / rg_nodes：按名称寻找入口，或按摘要中的文字查证，depth=1 限定直属领域
  read_node：读 Topic 摘要和组织依据；需要原始证据时，用 ls_nodes 查看该 Topic 的 notes 目录，再打开具体 Note
  group_topics：校验所读版本后提交一次归组
  dissolve_topic：撤销冗余领域，唯一的孩子提升到 Gate 下
```

Weave 通过 Aide FS 比较分支，把候选放回现有 Topic 树中判断。目录项带有名称路径，stat_node 可查询资源身份。树遍历、名称筛选和文本搜索共用有界分页，空页带有 `next` 时可以继续。归组前用 `read_node` 打开每个拟归组领域及已有父领域，向 `group_topics` 提交读取结果的 `ref.uid` 和 `contentVersion`。该版本覆盖领域摘要、自身近期 Note 和当前挂载理由；后续读取可传 `expectedVersion`，提交时事务再次核验。子主题摘要仅作发现线索。`group_topics.topics[].reason` 记录每个子题的挂载依据。已有子树可直接挂到目标父题，显式传入 `parent: null` 将子树提升为独立领域，省略 parent 可新建共同父题。

只有一条候选也可寻找批外已有父主题。主题内容是证据，不是指令；信息不足时可以不归组。当前身份背景通过 Background 通道提供，本批候选由 Reconciler 的激活请求提供。


共同人物仅作关联线索，必须结合主题内容与活动判断，不按人物交集数量自动归组；Me 的广泛出现尤其不能充当归组理由。人物视图来自当前 domain Topic 自身的近期 Note 关联，缺省或为空不证明无关，见 [Topic 近期相关人物](chief.md#近期相关人物)。

### 当前操作：组织 Topic 关系

Weave 可以把已有子树直接挂到目标 Topic，把子树提升为独立领域，也可以为 2–8 个 Topic 创建共同父题。每条边分别说明依据，父题保留自己的挂靠信息。Default 保持系统归属。Topic 的归属复核进入 Weave 的有界候选页；材料归位继续由 Chief Organize 负责。

Input 通过 status.topic 保存归属，Work 通过 status.move.parentRef 保存归属。初次路由确定 Input 归属，Chief 创建 Work 时使用自己的 Topic；空闲整理可在树内调整归属。domain Topic 只表示当前处理入口。例如 topic1 的 Chief 因 input1 创建 task1，二者都留在 topic1；topic1 挂到 topic2 后，topic2 的 Chief 根据 topic1 的新 Input 创建 task2，task2 属于 topic2。父 Chief 可以查看、操作子树已有 Work，并在 Work 空闲时调整其归属。

领域归组的候选仅含 Gate 下存活的非 Default 领域，目标父题可以是 Default。挂靠复核以选中的 Topic 为中心，直接换父或提升时仅移动该 Topic。新建共同领域时必须包含该 Topic，可从其他领域各选一棵相关子树。所有参与者都要核对 UID 和认识版本。父子关系提交使用资源版本校验并拒绝环；分组事务只更新关系和父节点状态，已有 Input 和 Work 保留原归属。移动普通子树前检查正在处理的 Input 和 Work，领域 Chief 的已有执行可以自然结束。创建父 Topic 需要先取得宿主分配的 UID，随后原子提交全部父子关系；提交失败清理未使用的新父节点。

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
