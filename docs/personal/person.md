# Person：身份与认识

## 整体定位

Person 保存人物身份和认识，供各 Topic 共享；Me 是基于已配置身份的本人标记，与执行凭证独立。人物的判断和认识更新发生在 Chief 的正常轮次，不启动 Person Agent。

[Address](address.md) 记录沟通发生在哪里。Person 的 `clearance` 表示此人可接收的最高密级，实际投递还要检查目标场合，见[披露边界](disclosure.md)。

## Chief 协作

### 认识与用户修正

Person 不保存 summary 字段；按 Note.summaryOf 索引查找人物摘要，读取视图的 summaryText 提供长期认识正文；recent 通过独立 Note 的 people 索引查询。Chief 通过 upsert_note 修订 summary，通过统一 upsert_note 的 people 关联人物；共用[有界认识契约](README.md#有界认识与近期依据)。用户在 Web Persons 编辑合并展示的摘要正文，updatedBy 保留用户来源，普通事项 Note 原样保留；后续只改事项 Note 也不改变 summary 的修订来源和时间。Chief 必须读取最新版本并尊重用户明确修正，不能用旧上下文中的推断覆盖它。身份补全、仅编辑身份和启动更新均保留现有认识。Chief 按 read_person.summaryNotes 中具体一篇的 ID 和版本更新已有摘要，内容冲突后重读合并；身份资料的整体编辑继续校验资源版本。

summary 和 recent 查询视图只是人物资料的一部分，不代表完整的长期 profile。职责、关系、经历等资料可以按其自身语义继续组织；近期窗口的裁剪不授权删除长期资料。

人物工具沿用 Work 的接入方式：模型工具调用 Personal 服务，再经 ResourceClient 更新 CRD，无需新增 Core verb 或人物输入队列。读取、补充、合并、纠错在正常 Chief 轮次内发生，Topic summary 维护主题认识，Person summary 维护人物认识；同一 Note 可为两者提供依据。详见 [Chief](chief.md#人物认知)。

## CRD

类型为 `aide.dev/v1alpha3 Person`，见[模型](../../plugins/personal/person/model.ts)。

### Spec

name 保存展示名，identities 保存 provider / scope / id 组成的外部身份。姓名不决定唯一性；Me 按配置与身份匹配，不是凭证推导的 spec 标记。

### Status

participantSources 保存待迁移 Address 参与者的旧人物引用集合，迁移后清空；summaryRevision 保存摘要 Note 的派生内容指纹，正文按 Note.summaryOf 索引读取；recent 查询普通 Note 的有界近期事项。updatedAt / updatedBy 记录资料修订时间与 user、chief 或 connector 来源。完整更新规则见[认识与用户修正](#认识与用户修正)。

### 身份、Me 与关系

Chief 持续理解人，并围绕人的目标推进事。Person 是参与者 CRD，可表示“我”、联系人或 Agent/Harness 产品。Work 是需要持续推进的 Task / Routine。

Person 保存姓名、外部身份和人物认识。身份由 provider / scope / id 唯一确定，姓名只用于展示；同一人可绑定多个账号，跨应用的裸 ID 不作比较。外部资料同步只补全尚未识别的名字，不覆盖用户资料或认知。

Person 是人物身份与认知的基础，Me 是附加的可选身份标记：它告诉 Aide，各个接入中的哪些账号代表“我”。Connector 与 Channel 带来的可识别人类身份都按 Person 组织；未配置该入口的 Me 时，仍正常接收和处理 Input、识别人并积累人物认知。配置 Me 后，Aide 才能将该入口中的身份认作本人，并结合其他已绑定身份形成跨入口的本人认知。

访问授权与本人标记分别声明：Connector 的执行身份决定能访问哪些数据，每个 Channel / Connector 的 Me 配置在自己的平台身份范围内生效，Person 的 isMe 汇总这些标记。以 Lark 为例，外层 appId / userId 校验 CLI 使用的应用与已授权用户，实际凭证由 CLI 管理；me 中的 appId / openId 标记该应用下哪个人是本人，不授予访问权限。执行账号可能属于另一个人，不能从登录凭证推导本人。本地单人 Web 有固定身份 web / local / me。配置按接入分别保存，Person 按现实中的人归一。Lark、WeChat 等接入都配置 Me，就明确声明这些账号属于同一个人。启动时按平台身份查找已有档案，优先保留持有本地 Web 身份的 Person，否则保留最早创建的匹配档案；没有匹配档案时创建一个 Person，并绑定全部已配置身份。已有多个档案时，在同一事务中归并身份和 summary，再删除来源档案；重复启动不重写未变化的数据。历史引用沿用下述人物合并规则。未配置某个入口的 Me，不从登录凭证或其他入口的标记推断。合并后的 summary 或身份数量超过 Person 上限时，保留全部原档案、记录待归并错误并继续启动；用户精简认识或调整身份后可显式合并，不为自动归并丢弃已有认识。撤掉某个 Me 配置只停止该入口的本人识别，不自动拆开已经确认同一人的档案。

[外部推送 Input](../channel/web.md#外部推送-input) 用 `me` 关联本地 Me。Codex 和 DSH 都是开源的 Agent/Harness 产品。每个产品对应一个 Person，身份为 `agent / product / <产品标识>`，初始名称为 `codex`、`dsh` 等。同一产品在不同设备、工作区和 profile 中复用该身份。

Person 目录属于 Personal 插件实例，由各 Topic 共享。资源与引用不携带 sessionId，目录不启动 Harness；Person Controller 分批迁移合并后待更新的 Address 参与者，并参与标准删除生命周期，无外部清理动作。人物资源受容量保护，ResourceClient 写入在同一存储事务内做版本、Schema、身份唯一性校验，包括批量 commit。唯一性通过 provider / scope / id 的精确身份索引校验，只查询新加入的身份；改名、summary 更新和移除身份不扫描人物目录。删除标记与索引移除同事务提交，后续身份转移校验可立即看到释放结果。

Channel、Source 和按需 Connector 消息读取持续贡献人物事实。发送者及上下文中的作者拥有可识别用户身份时解析为 Person；缺少主体类型的提及 ID 保留为证据，避免把机器人建成人物；系统事件不需要人物。Input.sender 是可选的 Person 引用，多作者讨论没有单一发送者时留空，逐条作者保留在 observation 中。Output.receivers 同样引用 Person，可以为空或包含多人；Input.source 与 Output.target 使用 Address。Aide 结合输入性质、已有委托与处理进展，决定是否沟通、对谁表达、送到哪里；这些决定不要求与单条 Input 一一对应。

Input.relation 描述输入相对于 Me 的关系：

| 值 | 含义 |
|---|---|
| sent | 我发出；仍需识别引用与代发内容 |
| received | 明确发给我，如 @、回复本人，或执行账号确属本人时的私信 |
| observed | 来自本人的观察范围，不证明实际已读 |
| 缺省 | 身份或关系依据不足 |

Web 输入为 sent。别人私信机器人或仅 @ 机器人不能据此认定为我收到；Lark Source 对各条消息分别分类，混合讨论仅在本人的观察范围内归为 observed。环境与需求监控属于配置的观察范围。关系随 Input 持久保存，不因后续身份编辑而改写历史。

Input.sender 引用人物 UID，mentions 保留在 observation 中；Chief 可将明确相关的人物引用记入近期 Note，Topic 从自身 Note 派生[近期相关人物](chief.md#近期相关人物)，但不维护另一份人物名单，也不据此自动更新 Person 认识。

## 联系地址

Person 不保存 addresses；`read_person.contacts` 是 identities 与 Address locators 的只读关联投影，按 Address UID 去重，顺序不表达优先级或广播。Channel 定义身份到直接联系 locator 的映射：Lark 使用同一 app scope 的 open_id，本地 Web 使用 web / local / me。不会只比较裸 ID，也不会将 Address.status.people 中的参与关系解释为联系地址。查询排除已删除、归并退出中的地址及群聊；没有匹配身份的 chat_id 不自动成为联系地址。

Input、Source 和 Connector 贡献 app-scoped Lark 人物身份后，Personal 根据已启用的同 app Channel 发现或创建 open_id 单聊 Address，写入已知参与者；发现过程不修改 Person。没有对应发送 Channel 时不自动创建，也不替换 app ID。首次创建允许发言，后续发现与重启保留显式禁言及摘要。Person Controller 补全 Runner 新建或改过身份的 Person 对应的 Address；重复处理不产生写入。联系人发现失败记录上下文并交给协调重试，不阻断 Input 接纳。

机器人 p2p 入站证明 open_id 与 chat_id 属于同一 Address，联系查询会自然指向归并后保留的 UID；仅观察到人与人私聊不能证明机器人单聊，详见 [Address](address.md#字段与发现)。身份变更、人物合并或 Address 删除后，查询结果直接反映当前事实，无需同步人物上的地址集合。

Chief 从 read_person 的 `contacts` 查看候选及禁言状态，再结合原 Input、当前 Channel 能力、场合和披露权限明确选择 target 与 receivers。找到关联不保证 Channel 当前可发送。合适时优先原处答复；已有委托内可以直接答复相关的人，减少让 Me 转达。需要 Me 决策、新授权、信息不能向对方披露或收件场合不明确时再联系 Me。联系地址不扩大行动或披露授权；发送结果不明确时不能换地址盲目重发。

Me 使用相同关联规则，Web 收件处可由本地身份找到。全局 `defaultAddress` 是独立的路由偏好，显式选择 Me 的一个私有联系地址用于通知与兜底，不能从无序查询结果取第一个。Persons 页面展示当前联系地址及禁言状态，并链接 Addresses 页面管理。人物合并转移 identities，参与者继续沿用分批迁移。

Person Schema 严格拒绝旧 spec.addresses，不提供历史数据兼容或迁移。

## Reconciler

Person Controller 先补全联系地址，再按 `status.participantSources` 分批迁移 Address 参与者，每轮最多更新 50 个 Address；没有外部清理动作。身份补全和用户合并由 Personal 服务在资源事务中完成。

### 用户合并人物

Persons 详情按 `spec.name` 精确查询其他同名人物，候选独立分页，不依赖导航当前页；每项展示认识预览和「核对并合并」入口。同名只提供候选，不证明是同一个人；Connector 始终按 provider / scope / id 匹配。用户在当前人物 B 的详情中选择 A 的「合并」，在弹窗核对双方身份与认知后确认 A → B；有未保存修改时先保存或取消。

合并保留 B 的资源 ID 和姓名，将 A 的外部身份去重追加到 B。当前认识保留双方不同的非空内容，用户可在确认时修订；超过 summary 上限时要求精简，不静默截断。独立 Note 保留原始 people 引用；身份合并不改写历史归属或追加事项笔记。Me 档案同样允许显式合并；标记跟随保留下来的平台身份生效，不限定合并方向。编辑人物时不能直接移除当前已配置的 Me 身份；先修改对应接入的配置，或通过合并转移身份。

`Persons.merge` 校验双方 UID 和 resourceVersion，通过 `ResourceClient.commit` 原子提交 A 的删除请求与 B 的更新；删除标记先于身份追加校验，事务外不会看到身份转移的中间状态。任何失败全部回滚，提交后才通知 Watch；Person 的标准 Reconcile 随后 finalize A，重启后也会继续。A 不保留别名或 mergedInto 记录。B 在同一合并事务中保存 `status.participantSources`，包含 A 与 A 尚未完成迁移的来源人物；这只是迁移进度，不重定向历史引用。

Address.people 表示当前已知参与者，按旧人物 UID 索引逐批替换为 B；每批与 B 的版本校验原子提交，失败回滚后由 Reconciler 重试。迁移通过移除旧引用推进，不持有跨写入失效的分页游标。重启后继续读取待迁移集合；B 再次合并时，将未完成来源一并交接给新人物。迁移期间失效参与者仍不能授权对外发送；新观察不能重新加入已删除的人物引用。

Input.sender / Output.receivers 是允许悬空的历史引用，不保证 Person 存在。合并不改写历史 Input/Output，也不将 A 的引用重定向到 B。读取缺失人物时保留消息正文和已有来源证据；引用带 UID 时必须校验，避免把重建的同名资源认作旧人物。后续输入按已转移的外部身份匹配 B。

## 验证

`tests/person-catalog.test.ts` 覆盖身份唯一性、Me、版本检查和用户编辑；`tests/person.test.ts` 与消息 Source 测试覆盖关系归因。Chief 的人物工具与记忆验证见 [Chief](chief.md#验证)。

`tests/person-merge.test.ts` 覆盖合并方向、同名独立、事务回滚、并发合并、Connector 身份重查与历史悬空引用；`tests/person-catalog.test.ts` 验证 HTTP 合并、标准 finalize 与重启后的身份归属。

人物的 `spec.delivery` 配置滑动窗口额度和最小投递间隔，默认不限制；统计来自 Output 成功投递历史，Person.status 不保存计数。配置和执行契约见 [投递频控](output.md#投递频控)。
