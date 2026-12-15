# Note

普通 Note 保存值得留存的事实性知识（semantic）或可复用的方法与步骤（procedural）。同一知识的新证据可以修订原 Note，保留来源、适用范围和不确定性。每篇 Note 使用统一的 sensitivity 与 visibility；披露范围不同的知识分开保存。Chief 和 Work Agent 使用 upsert_note 写入普通 Note，subject 关联主题或工作，people 关联涉及的人物。summaryOf 标识对象摘要。

Note 为主题与人物的长期认识、主题组织提供依据，提炼主线见 [Personal](README.md#从-input-到认识与成果)。summary 选择长期有效的内容，recent 按更新时间查询 Note；近期展示窗口与 Note 的独立生命周期分别管理。

Note 的分类约束它可以向谁披露。引用如何影响实际投递，见[披露边界](disclosure.md)。

## 梳理与提炼

### 初记与梳理

Chief 先决定当前 Input 是否需要回应或行动。预期还有下文、值得持续跟进的事项用 Ongoing 承接；Task 和 Routine 通过办理报告记录本轮结果。办理中遇到值得留存的事实或方法，Chief 可顺手写一篇普通 Note 草稿。分类明确时填写 nature，拿不准时留空。即使已填写 nature，这个版本也要等 curate 核对后才算梳理过。

Secretary 把同一 domain Topic 下有实质变化的普通 Note 放进同一份梳理议程。默认攒到 8 篇或最早一篇等满 15 分钟就申请一次 `aide:curate`。正文、归属、关联对象、披露范围、nature 变化都值得再看。改名或调整系统篇幅策略沿用上次梳理结果。工作量、子摘要变化与预算压力也可以触发梳理。

Chief 处理 `aide:curate` 时，对照相关 Input、Work 和其他 Note 核对事实，为保留的内容选定 `nature`，按需纠正早先的判断、拆开混杂的事项或合并重复记录。若现有内容和分类已经恰当，核对后即可确认当前版本。Chief 在 `confirm_curated_notes` 中提交实际梳理过的普通 Note 及其最终版本，包括拆分、合并的目标。如果草稿里还有要办的事，先查已有 Work。在授权范围内追加材料、更新 Ongoing，或引用这篇 Note 创建合适的责任。确认 Work 已承接后，保留 Note 中仍有独立价值的事实与方法；整篇仅重复工作安排时可以退役。

梳理回执逐篇记录结果，与已确认版本在同一事务保存。部分版本过期时，有效回执仍然生效。整批提交都无法确认且有版本冲突或缺少 nature 时，Chief 有一次在本轮重读并更正的机会。仍未解决的材料保留在待梳理队列，以本轮暂缓时间参与下一轮排序，让其他等待中的 Note 先得到处理。

### 从事项结论到长期认识

梳理回执表明 Chief 已核对这篇 Note 的当前内容。事项仍在进行时即可提炼已有依据的知识。需要持续跟进的责任及其收尾结论由 [Ongoing](work.md#ongoing) 保存。Chief 核对事项结论及其适用范围后，按需将稳定认识提炼到对象摘要。若新证据表明已有 Summary 中的判断失实或适用范围过宽，Chief 在该对象的 aide:summary 复核中修正。

提炼 Topic、Person 或 Work 的摘要时，引用「我」应注明原作者。区分当事人的原话、助理的推断与建议，以及后来得到的确认。出处无法核实时保留未知。用户采纳建议只更新采纳事实和适用范围。[助理身份与授权](README.md#助理身份与授权)

## 作为 summary 的 Note

summary 与普通事项使用同一种 Note 载体，共用正文、关联、内容版本和分类；差别在于认识的视角、内容层级与上下文使用方式。普通 Note 保存有依据的事实或可复用的方法；summary Note 从特定对象的视角提炼跨事项、长期有效的认识：Topic 面向主题与领域，Person 面向人物，Address 面向沟通场合。summary Note 面向常驻上下文，提供紧凑、稳定的对象认识，具体加载范围由当前任务和上下文预算决定；普通 Note 通过名称目录发现，使用 read_note 按稳定 ID 获取正文及其依据。

每次维护摘要都要重新衡量已有认识和新增材料。换一个情境，关于这个对象的哪些认识仍值得默认读到？这个范围由摘要所属的对象决定。摘要让没跟过原事项的读者也能理解眼前的情况，知道哪些经验可以沿用、哪些信息值得追问，以及什么变化会影响原有判断。长期偏好、持续职责和反复出现的做法，都应写清证据支持的适用范围。具体经过留在可回查的普通 Note。

Person 摘要侧重对人的认识，Topic 摘要侧重对事的认识，按领域和主题组织。同一件事可以为两者提供证据，归属取决于提炼出的结论在解释什么。

例如，Me 在一次架构评审中明确说，自己习惯先读方案再讨论。评审还确认了订单服务必须按请求 ID 去重，因为客户端超时后会重试。前一条描述 Me 的协作习惯，换个项目做架构评审时仍有用。后一条解释订单服务的约束，换一位负责人也要考虑，应写入订单服务的 Topic 摘要。具体评审经过留在普通 Note 中。

### 可选的认识维度

常规复核和单篇超长复核的 `aide:summary` Input 都只提示当前对象的维度。按证据和后续决策需要取舍，允许保留原文。省略缺乏依据的维度，正文无需固定栏目。下表的例子假设已有相应证据。

| 对象 | 可以从哪些角度提炼 | 适合放进 Summary 的例子 | 留在普通 Note 的材料 |
| --- | --- | --- | --- |
| Topic | 持续讨论的对象、目标与边界、关键关系和约束、已作出的取舍、可复用经验、重心变化、影响判断的未决问题 | 社区图书馆的普通图书可续借 14 天。期刊另有规定，答复前先确认馆藏类型。 | 某本书的借出时间和本次续借记录 |
| Person（含 Me） | 持续职责、专业背景、长期关注方向、本人观点、协作关系、偏好及适用条件 | 讨论架构时，他倾向先读设计草案再开会。紧急排障时会先看现场证据。 | 某次评审的发言和临时分工 |
| Address | 常谈的业务、用途变化、受众和角色、沟通惯例、信息披露限制 | 项目上线群现以故障支持为主。求助时通常附请求 ID 和时间范围。群中有外部合作方。 | 某次求助的请求 ID 和聊天原文 |
| Default 自身 | 独立托管的方向、反复出现的需求、值得独立处理的变化、通用做法 | 个人设备咨询仍然零散，设备批量维护已成为持续职责，值得单独评估。 | 各个子题的故障经过。业务结论写入相应子题的摘要。 |

群聊、代码仓和编码会话能说明材料来自哪里。描述 Topic 时还应辨认它们持续关注的对象。[Weave](weave.md#相关性分档) 可以据此找到共同父题，同时保留各自的结论。Default 托管的子题仍按普通 Topic 复核。

### 复核与存储

| 对象 | 复核要回答的问题 |
| --- | --- |
| Topic | 新事项与这个主题有什么关系？哪些范围、约束和既有决策仍能帮助理解它，哪些情况可能已经改变？子主题里的细节只有能解释整个主题时才提炼到父摘要。 |
| Person | 换一个领域与这个人（含 Me）协作，哪些职责、本人表达的观点、偏好或协作方式仍值得预先了解？保留信息来源，一次分工的证据只支持那次分工。 |
| Address | 下次来到这个沟通场合，哪些用途、受众和沟通惯例有助于判断是否适合在这里谈、该怎么谈？已观察到的参与者只说明部分受众，实际披露仍按材料和投递规则判断。 |
| Task | 后续继续推进同一目标时，哪些已确认的发现、约束和结论仍会影响工作？ |
| Routine | 下次履行同一职责时，哪些规律、适用条件和例外仍值得沿用或核实？ |

每份 summary Note 专属于 summaryOf 指向的一个对象，与 subject 一致；现有模型支持 Topic、Task、Routine、Person 和 Address。普通事项 Note 不设置 summaryOf，通过 subject、people、addresses 在相关对象的视图中展示同一份记录；这种相关性展示不改变 summary 的专属归属。对象不再保存内联 summary 字段，正文统一保存在 Note.spec.text。

summaryOf 按对象 UID 建立索引。Topic 可以暂存多篇摘要，等待逐篇归位。Person 和 Address 以单篇为目标，已有的多篇摘要在合并前仍可完整读取和逐篇修改。读取对象时按创建时间、UID 稳定排序，以空行连接为一份正文。每篇仍可按 Note ID 单独读取、引用和归位。首次为对象写摘要时创建 Note，内部名称按对象 UID 和上次退役摘要的 UID 生成，使同一轮创建可重试，每轮新摘要有独立 ID。之后修改正文或 people 均保持 Note UID；清空正文也保留身份。

Chief 在 aide:summary 中用 upsert_note 维护所选 Topic、Person 或 Address 的摘要，Task 和 Routine 各自维护本工作摘要。工具支持 people，省略保留已有关联，[] 明确清空。读取对象的 summaryNotes，以具体一篇的 id 和 version 更新。首次写入提供 summaryOf 对象引用和正文。摘要与对象内容指纹在同一事务提交。只改 people 也改变内容版本，避免元数据变化绕过并发与依赖检查。用户仅修订正文时保留 people；Person 合并双方正文与 people，并保留历史人物引用，不猜测或重写来源。

读取对象时，summaryNotes 按正文顺序列出各篇的 id、uid、version 和关联。多篇时，start、end 标出该篇在完整正文中的 UTF-16 半开区间。只有单篇时才提供 summaryNote、summaryUid。自动上下文最多预览 8 个人物关联并标明省略数量；read_note 可按完整 Note ID 或 UID 读取内容与关联，也可用普通 Note 的 `note-` 加至少 8 位十六进制字符作前缀。前缀唯一匹配时返回完整 ID，零条或多条匹配时提示通过 list_notes 查找完整 ID。Note 正文与分类可独立编辑，省略字段保留原值；摘要 Note 通过同一更新入口保持依赖指纹一致。upsert_note 的回执提供 noteId、uid、version：noteId 用于继续编辑，uid/version 可直接用于 say.notes 或 cite_output，调用方无需推断 UID。Stream.status.references 记录实际使用的 Note UID、读取版本和接纳时校验的正文指纹；summary Note 与普通 Note 使用相同的 sensitivity、visibility 和披露检查。

recent 展示排除 summaryOf 非空的 Note，摘要通过独立位置展示；list_notes 仍可查到它。Note Reconcile 对摘要只修复对象上的派生内容指纹。

**活跃摘要在其对象仍存在时受容量保护。** retention.canEvict 在实际淘汰事务内按 UID 检查对象是否存在，包括已标记删除但尚未移除的对象；直接删除这份 Note 同样被拒绝。对象实际移除后，Note 成为普通容量候选，无需先清空 summaryOf；同名重建的新对象不会保护指向旧 UID 的 Note。没有独立摘要 TTL，也不按名称直接删除 Note。关联不构成反向保留引用，不阻止对象本身回收。

本模型使用新的资源 API 版本，不兼容旧的内联 summary 数据，不提供自动迁移或双写。

## 模型与查询

| 字段 | 含义 |
| --- | --- |
| metadata.name / uid | 稳定 Note ID 和具体资源实例 |
| spec.name | 可维护的事项或知识名称，最长 200 字符；读取与更新使用稳定 ID |
| status.move.parentRef | 当前的 Topic / Task / Routine / Person / Address UID 引用；subject 表示认识的关联对象，people 表示相关人物 |
| spec.summaryOf | 可选的摘要对象引用，与 subject 一致；按对象 UID 索引，Topic、Person、Address 可有多份活跃摘要，Task 和 Routine 各至多一份 |
| spec.people | 涉及的人物引用，按 UID 去重；默认空数组 |
| spec.addresses | 涉及的 Address UID 集合，近期记录按此关联分页，不改变 subject |
| spec.sensitivity / visibility | 整条 Note 统一适用的敏感度与可见范围；定级和拆分规则见 [披露边界](disclosure.md#定级与-note-边界) |
| spec.nature | semantic 表示事实性知识，procedural 表示方法与步骤。Chief 初记草稿可暂缺，curate 确认保留版本前须归类。Task、Routine 新建及拆分出的每篇普通 Note 均须指定；更新可省略并保留原值，对象摘要可省略 |
| spec.text | 事项或长期摘要的完整正文，最多 16000 字符；摘要正文可清空 |
| metadata.creationTimestamp | 创建时间 |
| status.updatedAt | 最近一次内容修改时间 |
| status.writer | Agent 写入者资源和 executionId；用户编辑、配置合并与 Weave 创建摘要不伪造 Agent 执行身份 |
| status.curateAt | Secretary 最早可再次派发当前材料参与整理的时间，可选 |
| status.curationRetry | 最近一次暂缓的材料指纹、时间和梳理 Input UID |
| status.curated | 最近一次确认的材料指纹和梳理 Input UID，可回查该次完成回执 |
| status.pruned / retired | 最近删减或整篇退役的时间、原因、执行身份；退役保留正文和原内容版本 |
| status.splitFrom | 新篇记录拆分来源 Note 的 UID 和当时的内容版本 |
| status.organization | 最近一次移动的来源、目标、原因与时间 |

subject、people 和 addresses 均有索引；recentSubject / recentPeople / recentAddresses 另按 updatedAt 排序，recent 直接查询最新 40 条后应用字符预算，不加载全部历史。Topic 按自身 UID 查询 Note，相关 Work 的 Note 通过 Work 视图展示；Web 人物页的“相关记录”按 subject 查询直接挂在该 Person 下的普通 Note。Agent 仍可按 people 查询跨主题的关联材料。普通事项没有配置 owner；subject / people 不阻止其所关联资源回收。Person 合并保留历史 people 引用，不将旧人物证据自动改写成目标人物。

## 名称与按需读取

普通 Note 创建时由 Agent 提供简明名称，事项范围变化或整理后按需更新。`upsert_note` 可单独修改 name，省略时保留原名；名称不要求唯一，改名保留 ID、UID 与正文引用。`list_notes` 同时搜索名称和正文。

未命名 Note 以正文首个非空行作为占位名称，读取投影带 `nameMissing: true`，Web 显示 `[未命名]`。Agent 在维护该 Note 时补齐名称；补齐前不改写存储。Summary 由所属对象识别，无需额外命名。

Prompt 中的 summary 提供紧凑背景，普通 Note 目录只包含 id、name、nameMissing、nature、updatedAt 和 version。目录独立于正文预览预算，选取最新 40 条并按稳定 ID 排序，最多 8000 个 JSON 字符；提供总数（已知时）、truncated 与 list_notes 查询条件。异步有界读取无法确定总数时明确截断，不把当前页数量当作总量。Topic、Person、Address 和 Work 按各自关联查询；退休 Note 和 summary 不进入普通目录。Agent 根据名称判断相关性，再以 read_note 读取完整内容。Chief、Gate 和 Work 复用只读 Note 检索；读取证据不授予修改其它资源的权限，写入继续校验当前执行和 subject 归属。

目录随每次模型调用重新生成，新增、改名、内容更新、移动和退休都反映到下一次请求。当前背景 part 直接替换，历史消息保留。目录变化可能降低 prefix cache 复用；以信息准确性和任务效果为先，结合缓存使用、token 与延迟衡量成本。

## 工具与并发

Chief 的 upsert_note 新建时可指定 topicId，目标必须在当前责任树内；省略时挂在当前 domain Topic。更新已有 noteId 时只编辑内容与分类、人物等关联，保留原 subject，不因 domain Chief 当前的执行位置而迁移；改变归属使用 move_note。此语义不随 Input.origin 改变。Work Agent 默认并且只可写自身。people 省略保留已有值，[] 明确清空；不能凭姓名猜测 UID。

不传 noteId 时创建，不需要版本；同一执行内相同 tool-call identity 使用同一 Note 名称，重试返回已有 Note，不能覆盖较新的进展。传 noteId 时必须提交该 Note 的 version，由 UID、完整 spec 和内容更新时间计算。不存在或已淘汰的 ID 拒绝更新。相同内容不刷新年龄或版本。

list_notes 可组合 subject、people、addresses、文本 q 和 isSummary 条件。isSummary 省略时返回两类活跃 Note，true 只取摘要，false 只取普通 Note。每次最多扫描一页索引结果，返回有界预览与 continue；搜索无匹配仍可能有下一页。它覆盖 recent 之外的 Note；Work Agent 的查询固定到自身。read_note 提供完整正文；显式读取退役 Note 时同时返回 retired 回执。

read_topic、read_task、read_routine、read_person 返回按更新时间排序的 recent 视图；read_note 按 Note ID 返回完整正文及版本。recent 最多 40 条、合计 16000 字符，是展示预算，不截断存储正文。常驻背景进一步缩减为 3 条、每条 500 字符。被截断时先 read_note 再修改，不能把预览当完整原文。

Note 的替换只校验该 Note 的内容；摘要的编辑同时更新所总结对象的派生内容指纹。不同 Note 和调度字段互不构成编辑冲突。Note Validator 在事务内核验执行仍活跃、目标仍存在、当前归属仍在写入者范围内。Weave 挂靠后仍在收尾的旧 Chief 可完成自身剩余子树的内容写入，不能越过新的归属边界。

摘要写入使用对象 UID、summaryRevision 与上次退役摘要的 UID 计算对象内容版本，单篇的 summaryRevision 等于 Note 内容版本，多篇则由全部成员及其内容派生。Note 正文、summaryOf 与对象上的派生指纹在同一事务提交，JSON test 检查实际材料内容；contextWriter 记录执行依据，Note Validator 读取实际执行与祖先链。summaryRevision 仅为 Note 内容指纹的派生投影，供纯索引、Watch 和父子认知检查使用；常规编辑原子更新，Note Reconcile 修复独立资源更新后的投影，不要求历史作者仍在执行。Person 的 Web 资料整体编辑仍使用资源版本，summary 工具读取 read_person.summaryVersion。

Topic understandingVersion 纳入其查询窗口中 Note 的 UID 和版本。回收和 Weave 归组在事务中重新查询 Note 索引，避免独立 Note 的新增/修改绕过 Topic 版本检查。上下文预览与整理触发分别管理，具体流程见下节。

## 事项归位与提炼回顾

move_note 接受 noteId、version、目标 subject 和 reason。当前 domain Chief 可在责任树内移动 Note，来源和目标均在写入事务内校验，目标可以是 Topic / Task / Routine。移动保留 ID、正文、people 和内容更新时间，记录组织调整；subject 改变使内容版本变化。upsert_note 专注内容维护，已有 Note 的归位使用 move_note。

curate 核对普通 Note 的证据与分类，organize 调整材料在 Topic 树中的归属。Chief 通过 `aide:summary` 单独复核某个对象的默认认识。对新材料，判断下次因另一件事接触这个对象时是否值得默认读到；对已有摘要，核对每项判断的依据、适用范围和确定程度。仍然准确时，完成复核即可。

Secretary 在 Topic 内按到期顺序选取待整理的普通 Note，每次最多 8 条。创建 `notes_changed` Input 和更新本批 Note 的 `curateAt` 在同一事务完成，冷却时长取 `curation.maxWaitSeconds` 与 `capacityCooldownSeconds` 的较大值（默认 15 分钟）。投递回执同时记录当前 Input 的 UID 和对应 Note 的材料指纹（`status.curationDelivery`）。已投递、尚未确认的同版材料只在同一归属对象有新材料且批次有余量时随批带入，单独到期不会触发 Chief。内容、归属或分类等材料变化后重新获得派单资格，改名或调整篇幅预算保留冷却。

## 数量与篇幅驱动的整理

Input 保留大量短暂、步骤级证据；普通 Note 提炼事实与方法；summary Note 沉淀对人、事、场合的长期认识。nature 描述知识性质，不是成熟度或独立的 Skill。整理通过现有 Topic 组织与 Note 工具完成，不引入 Note tree 或知识点实体。

每个 Topic 用 spec.maxNotes 覆盖全局 topic.maxNotes（默认 10），只统计直属活跃普通 Note，排除 summary、退役和正在删除的记录，子 Topic 独立计算。

[Personal 配置](../configuration.md#topic-消费策略)统一决定普通 Note 和摘要的篇幅软预算，默认分别为 4000 和 1500 字符。按 JavaScript 的 UTF-16 length 计量。超额仍能保存，单篇硬上限为 16000 字符。读取上下文的总字符预算独立管理。

`read_note` 按当前策略返回 `maxChars` 和 `overBudget`。Agent 不能改预算。拆分时各篇按落地后的类型应用策略，例如从摘要中提取的普通 Note 使用普通篇幅预算。后续策略变化不会改写正文或内容版本。

首次升级在启动准备阶段移除旧 Note 的 `spec.maxChars`，同一事务重算受影响的摘要版本，并保留对应版本已有的复核记录。Note 的 UID、正文和更新时间不变。持有旧版本的写入方遇到冲突时需重新读取。原先放宽预算的长篇可能重新进入整理队列。

Topic Reconcile 在 Note 变化时检查压力，周期唤醒兜底。数量查询最多读取 maxNotes+1 条；普通 Note 按篇幅降序取前 21 条，最多报告 20 条超额记录，第 21 条用于判断是否还有超额记录。每个 Topic 持有有界压力快照，按当前 root 与下次尝试时间建立索引，Chief 每轮最多取得 8 个 Topic；不会在每次 root 唤醒时全量遍历 Note 历史。

Topic、Person、Address 只有一篇摘要且正文超过摘要复核阈值时，Secretary 通过 `aide:summary` 提醒 Chief 重新取舍。Chief 通读整份摘要，合并重复表达，把有价值的具体经过保存在普通 Note 中。保留影响结论的依据、条件和例外，必要时允许超额。

- Topic 有子题可以承接更具体的认识。提炼后仍需分篇时，每篇应独立回答一个值得预先了解的问题。多篇摘要交给 `aide:organize` 逐篇归位，能完整覆盖内容的子题可以接收整篇摘要或普通 Note。
- Person（含 Me）和 Address 以一篇摘要概括跨情境仍有用的认识。只在特定主题下有用的细节留在该主题的普通 Note 中，通过 people 或 addresses 回查。已有多篇时，即使各篇都短，也由 `aide:summary` 通读各篇，保留其他领域仍有效的认识。先核实依据、写入并确认保留篇，再退役重复篇。合并会改变披露范围或丢失依据时保留原篇。

普通 Note 的压力通过 `aide:curate`、`trigger=note_pressure` 安排 Chief 整理，独立于普通回顾开关；业务输入优先。Secretary 在创建请求时选取到期压力，已创建的请求保持快照，后来的需求留待下一次。请求创建时持久化冷却；完成结果不再修改压力调度。Secretary 根据剩余压力继续安排，同一需求逐步退避，新正文或预算变化恢复基础节奏。数量、长度降到预算内时清除压力。无法安全压缩时允许超额，并完成本轮回执。

upsert_note 负责整合目标信息；prune_note 接受 noteId、version、完整的更短非空正文和 reason，只削减来源正文，保留元数据，也支持 summary 的原子指纹更新；retire_note 接受 noteId、version、reason，让整篇 Note 退出活跃使用。Chief 在 curate、organize 中可削减普通 Note，在 summary 中可削减所选对象的摘要，事务内校验执行身份、当前归属与版本。退役活跃摘要时，同一事务按剩余活跃摘要更新 summaryRevision 并记录退役的 UID。旧摘要保留原正文和内容版本，退出活跃摘要索引，新的摘要单独创建。

split_note 接受 noteId、version、reason、来源保留的更短非空正文 text 和新篇 parts。在同一事务写入来源、所有新篇和摘要对象指纹。来源保留 UID 与角色，新篇继承来源的披露范围和人物、场合关联。普通新篇须指定 nature，可分别提供 name 和 subject。只有 Topic 摘要在 aide:summary 中可以指定 asSummary=true，新篇暂挂原 Topic。随后 aide:organize 可将整篇移动到覆盖其完整含义的子 Topic，或以 asSummary=false 和 nature 将其归为普通 Note。Person 和 Address 摘要只能拆出普通 Note。人物细节默认留在该 Person 下，具体事项可指定当前域内合适的 Topic。Address 摘要拆出的普通 Note 默认挂到当前 Chief 的领域主题。拆分继承已有的 people 和 addresses，不因摘要归属自动增加披露对象。已有位置合适时可以原样保留。重复相同请求返回已有 ID，复核后再提交梳理版本。

合并到已有 Note 时先成功写入目标，再 prune 来源；来源没有独立价值才 retire。中断可以留下重复，不能先删来源再尝试保存目标。Agent 按重要性、稳定性、证据与未决问题决定合并、归位或沉淀，不为达到数量强行删除。

## 生命周期与容量

退役是逻辑状态：退出 recent、默认列表与数量/篇幅统计，正文、分类、年龄及已有引用不变，不支持重新激活或继续编辑。仍可按 ID 显式查询；物理回收继续使用原容量生命周期。保留的 Stream 通过通用 retention.references 固定其引用的 Note，因此生成结束但尚未投递的 Output 不会因整理退役失去证据；Stream 被回收后才释放引用保护。

普通事项 Note 没有 TTL，不随 subject 或 people 删除。NoteDefinition 从 updatedAt 提供释放顺序，复用 ResourceStorage 数量配额，例如：

```yaml
resources:
  kinds:
    aide.dev/Note:
      maxCount: 1000
```

数量配额统计全部 Note，summaryOf 指向仍存在对象的 Note 受保护；达到配额时回收最久未更新的合格事项 Note，低水位和通用字节限制仍按 [Resource 容量](../plugin/resource.md#resource-容量与释放) 执行。持有长期 summary 的对象不因此被删。显式删除使用标准无外部清理的 Reconcile；容量淘汰直接更新存储和索引。

## 版本与验证

Topic、Task、Routine 使用 aide.dev/v1alpha4，Person 使用 aide.dev/v1alpha3，Note 使用 aide.dev/v1alpha5。模型字段和当前校验以各资源定义为准。

摘要引用场景见 tests/summary-notes.test.ts；事项场景见 tests/note-knowledge.test.ts、tests/notes.test.ts、tests/topic-persons.test.ts 和 tests/pi-agent.test.ts：独立并发、同 Note 冲突、创建重试、过期执行、祖先归属竞争、悬空历史引用、容量回收、完整读取与真实工具路径。

Secretary 创建 curate 请求时原子保存触发依据和请求冷却，并按 Topic／origin 的 pending 索引去重。定时与工作量回顾受开关控制，预算压力独立于该开关。Note 压力按稳定材料身份、正文和预算生成需求指纹；改名与 updatedAt 不重置退避。完整 Note 版本继续用于读写与删除校验。

Note Controller 修复 summary 派生指纹；Secretary 的 Note 协调器负责梳理时机。Topic 监听 Note 内容和退役状态变化以检查预算压力，周期检查兜底；预算内的普通 Note 变化不会立即调用模型。

Web 的近期记录项及 summary 正文左下角展示 sensitivity、visibility 和已设置的 nature 原值（例如 `L1 · any · semantic`）；未设置 nature 时省略，属性修改即使不改变正文，也会刷新标记。
