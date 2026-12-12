# Personal：理解人，承接目标，持续推进

Personal 是 Aide 的内置个人助手插件。它在处理 Input、推进工作和按需生成 Output 的过程中，积累对人、事和沟通场合的认识。下一次遇到新问题，这些认识帮助 Aide 判断该问谁、先查什么、有什么承诺还要兑现。[系统分工](../README.md#系统如何分工)说明它与外部接入、资源管理和 Agent 执行的关系。

## 助理身份与授权

Me 是被服务的人。Chief 和各专属 Agent 都以 Aide 的身份工作，对自己的判断和建议负责。独立助理可以质疑已有判断，也可以被 Me 纠正。了解用户偏好只能帮助提出建议，代表 Me 向他人表态或履行承诺，还需有适用于这件事和这个场合的授权。已有委托范围内可以持续推进。

[输入证据](input.md#人物与场合)、摘要、记忆压缩和工作交接都要区分原作者、助理推断、用户采纳和实际授权。对外表达还要核对[沟通目的地](output.md#地址与收件处)。

## 人、场合和事

人物身份、沟通场合和主题归属分别记录。同一条 Input 可以帮助理解不同对象。以一次工作台访问求助为例，判断一条认识应该放在哪里，可以问“下次遇到什么情况，还会用到它？”

| 视角 | 要理解什么 | 有证据时可以留下什么 |
| --- | --- | --- |
| [Person](person.md) · 人 | 下一次和这个人协作，应该了解什么 | 谁长期负责工作台权限，通常怎样确认变更 |
| [Topic](topic.md) · 事 | 这个主题持续关注什么，哪些经验可用于下一件事 | 工作台的会话归属如何影响访问，哪些约束只适用于个人会话 |
| [Work](work.md) · 事 | 具体承诺要推进到哪里，还有哪些问题待核实 | 谁在跟进本次访问恢复，已经核实了什么，何时再确认 |
| [Address](address.md) · 场合 | 在这里谈是否合适，该怎么谈 | 支持群通常需要请求 ID 和时间范围，群里可能有外部参与者 |

普通 [Note](note.md) 保存有依据的事实和方法，Summary Note 提炼关于对象的长期认识。具体进度和完成依据随 Work 保存。一次临时分工只能说明当次责任，曾在群里讨论过也不代表可以向群里披露后续材料。

## 从 Input 到认识与成果

支持群里有人问“为什么我打不开同事创建的会话？”这条 [Input](input.md) 记录了谁在什么场合提出什么问题。Chief 可以查证后通过 [Output](output.md) 答复，也可以先询问缺失信息、建立后续 Work。若调查确认了适用范围明确的权限规则，就把它留给下一次排查。消息、工作、认识与回复没有一一对应关系。

![从本轮研判到下轮研判的两条泳道。办理线上，Chief 可当轮办妥、委托 Agent 或记录待跟进事项，按需对外沟通。认识线上，普通 Note 供下次按需查证，对象的 Summary Note 提供默认背景。](../assets/personal-flow.svg)

### 办理与沟通

Chief 可以在当轮直接答复或调用工具完成办理（System 1）。当轮结束后仍需推进、重复执行或等待核实时，由 Work 承接后续责任（System 2）。当轮答复和后续安排可以同时发生。

#### 后续处理的三种责任

Chief 先查已有工作，再决定追加材料或新建 [Work](work.md)。Task 承担有明确完成条件的目标，Routine 按时间或事件反复执行，Ongoing 跟进同一事项直到有明确结论。

### 跟进未完结的事项

Ongoing 保存待核实的问题和下次核实时间。收到新证据或预约到期后，Secretary 安排跟进，领域 Chief 更新同一事项的进展、下一次预约或最终结论。[核实与收尾](work.md#核实与收尾)

## 主动性与上下文

[Topic tree](topic.md) 是人、各角色的 Reconciler 和 Agent 在办理过程中形成的共享上下文。人沿树查找进展、补充材料或纠正认识。Reconciler 依据当前归属和持久回执安排处理。Agent 结合已有认识和未完成的 Work 作判断。新的证据会改变节点上的认识，持续变化的业务也会改变树的结构。

共享上下文可以跨会话接续。每个角色通过自己的 [World](world.md) 读取可见部分，按需沿 [Personal FS](fs.md) 找到原始依据。

### 对象与主流程

| 分工 | 职责 |
| --- | --- |
| [Route](route.md) | 确定 Input 的 Topic。外部来源可提供稳定的 `topicKey`，让后续变化回到同一主题。 |
| [Gate 与 domain](topic.md#材料归属与处理责任) | Me 在 Web Gate 发起的对话从根 Topic 进入，可跨域查询或交办。直属领域各自负责其子树，深层 Topic 可以单独存放材料。 |
| [Secretary](secretary.md) | 选择下一件待办，把适合一起处理的 Deferred Input 组成 [Batch](input.md#batch)，安排跟进和知识维护。 |
| [Chief](chief.md) | 在当前职责范围内研判 Input，查证事实、推进工作、维护认识并按需沟通。 |
| [Weave](weave.md) | 比较持续关注的对象和职责，调整跨领域的父子关系与 Chief 分工。 |

**Agent = Model + Harness + World**。进入不同 Topic 时，Agent 的常驻和按需知识、会话历史及可用工具随职责而变。见 [World](world.md)。

### 角色与协作

各角色通过持久资源协作。运行时确认单条 Input 或 Batch 进入 Chief 上下文后保存投递回执。Task 和 Routine 的受托 Agent 通过 `report_work` 确认实际办理的材料。需要对外沟通时，`say` 创建 Output，投递器保存发送结果。[输入回执](input.md#路由投递与办理) · [执行机制](../harness/README.md#agent-的使用方式与持续职责)

**意见表达权与对象修改权分离。** 按 [Node Comment](comment.md)，人和 Agent 可以对其他领域负责的对象提出意见，由负责处理该对象的 Agent 判断是否采纳。Secretary 和 Weave 在正常选单时参考评论评估紧急度。

## 认识与沉淀

Chief 办理 Input 时可以先记下普通 Note 草稿，保留证据、适用范围与不确定性。后续维护按需触发，各项职责可以独立执行。

| 维护动作 | 复核范围 | 如何处理 |
| --- | --- | --- |
| [Curate](note.md#梳理与提炼) | 事实、方法与未落实的责任 | 领域 Chief 回看近期 Input、会话和已有 Work，核对事实与方法，合并重复认识，检查尚未落实的承诺。 |
| [Organize](topic.md#归属调整与责任交接) | 域内的材料归属 | 领域 Chief 整理域内子主题，把 Note 和 Work 放在能完整承接它们的最深 Topic。 |
| [Summary](note.md#作为-summary-的-note) | 对象的长期认识 | Chief 复核已有结论，提炼长期认识，修正失效的判断。 |
| [Weave](weave.md) | 跨域的主题关系 | Weave 对照各 Topic 摘要，按需查证普通 Note，调整跨域关系。后续由当前领域 Chief 结合新的范围复核认识。 |

### 有界认识与近期依据

普通 Note 保留可按需查证的细节，Summary 提供下次接触该对象时默认读到的背景。篇幅紧张时，Chief 需要重新衡量哪些结论仍有长期价值，保留会改变判断的条件。分类和对外使用见[披露边界](disclosure.md)。

Topic 摘要由所属领域的 Chief 维护。Person（含 Me）和 Address 跨领域共享，保留了相应发言或来源证据的领域均可贡献认识。Task 和 Routine 分别维护本工作的摘要。谁能参与、何时派单见 [Secretary 的摘要复核](secretary.md#摘要复核)。

## 资源状态与组件协作

各组件围绕持久资源协作，将负责环节的处理时间、去向、结论及异常写入状态。Input 的 route、assess、handle 分别记录路由、投递和办理；详细执行轨迹、工作目标与进展、输出正文分别由执行记录、Work 和 Output 承载。每个对象的字段、版本、维护者与生命周期在其专属文档中展开；通用并发、Conditions 和版本演进见 [Resource](../plugin/resource.md)。

下表列出共享状态和关联。

| 共享片段 | 适用对象与边界 |
| --- | --- |
| status.topic | Input 当前挂载的 Topic，首次挂载记录在 status.initialTopic |
| spec.parentRef / status.move.parentRef | Topic、Note 和 Work（含 Ongoing）的首次挂靠与当前归属，见 [Topic 归属契约](topic.md#crd) |
| summary / Note | 对象的长期认识与独立的事实、方法；recent 为查询视图 |
| agent / execution | Topic、Task、Routine、Route、Weave 的原生会话与执行；Input 只在处理回执中引用执行 |
| organization | Input、Task、Routine、Topic 最近一次组织调整的操作者、原因、时间和前后关系 |
| conditions | Input、Task、Routine、Topic 按各自业务语义声明条件；不强求同一组状态判断 |

Personal 在 plugins/personal/conditions.ts 实现条件更新规则，在 status.ts 构造自身负责的事实与条件；使用现有 ResourceClient 提交，不让 Host 理解 Personal 的业务语义。Work DTO 的 status、nextAt、question、revision 是展示投影，CRD 分别保存暂停期望、等待、执行和业务结果，以 metadata.generation 表达 spec 修订。

对象文档先说明职责与关联，再按需展开 CRD、Reconciler 和 Agent。Agent 下的 Context View 是文本形式的 prompt 大纲，说明 system 和 user 各由哪些部分构成，以发现重复、过期、缺失或越界的上下文。它与执行历史的 SessionView、单次业务证据的 JobView 分工不同；实际请求仍以录制证据为准。

## 运行与验证

Personal 的资源定义与 Controller 经普通 Plugin 契约注册；Source、Route、Topic、Task 和 Routine 各自协调资源，Person 共享目录按需读写。Controller 之间通过资源变更与索引协作，依据持久回执判断业务完成状态。

框架机制见 [Plugin](../plugin/README.md)，原生执行边界见 [Harness](../harness/README.md)，外部接入见 [Connector 与 Source](../connector/README.md)。配置阈值集中在 [配置](../configuration.md)，真实模型和平台效果按 [E2E](../e2e.md) 验收。各主题文档链接相应自动测试；替身测试不证明真实提供方连通或模型判断质量。
