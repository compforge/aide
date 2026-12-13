# 需求平台：需求、评论与人物

Aide 持续观察指定负责人名下的工作项和讨论，把变化交给 Chief；Chief 可以忽略、直接答复，或交给 Task / Routine 跟进。[Input](../personal/input.md) 保存观察事实，[Person](../personal/person.md) 关联人物。答复由独立的 [Output](../personal/output.md) 记录，Host 把它投递为指定工作项的评论。

## 配置

需求平台实现由外部 Connector 包提供，安装方式见 [Connector 扩展](extensions.md)。
Connector 声明在 `connectors.<name>`，kind 为 requirement，version 为 v1；私有 config 由提供方解释。
Aide 只消费 RequirementOperations、公开 metadata 和规范身份，不内置平台 CLI 或项目字段。

配置好名为 `work` 的 Connector 后，Personal 的观察策略如下：

```yaml
plugins:
  personal:
    sources:
      requirements:
        - id: my-requirements
          source: work
          userKeys: [your-human-user-key]
          intervalMs: 300000
```

执行凭证由 Connector 管理。公开 `metadata.me.userKey` 标记被服务的人，`identity()` 返回规范 provider/scope；
Source 的 `userKeys` 仅决定观察哪些负责人，可以包含他人，不会把这些人标记成 Me。

`me` 可省略。没有匹配的 Me 身份时，Input.relation 保持未知。Person 身份使用提供方标识、规范 host/project scope 和 user key；显示名不参与身份匹配，也不凭同名把不同平台的人物合并。Connector 读取会贡献人物身份和姓名，Chief 通过 `upsert_note` 积累认识。

## 观察与恢复

需求列表按配置类别、负责人字段及更新时间窗口分页。一次扫描固定结束时间，沿提供方 session/cursor 读完所有页才推进水位。随后扫描保留一分钟重叠窗口。发现新工作项，或列表返回的更新时间、标题、状态、负责人发生变化时读取详情。列表重叠窗口再次返回同一条记录时复用已保存的检查点。已跟踪工作项每 30 分钟补查详情，按工作项错开复核时间，以核实从负责人列表消失的完成、关闭或转交。升级时保留原有观察检查点，并为存量工作项分配复核时间。

首次发现尚未结束的工作项会生成 Input，并以发现时间建立评论基线。后续标题、状态、负责人和描述变化会生成新的事实输入。评论独立按 intervalMs 观察，默认每 5 分钟读取一轮。工作项的 updated_at 与评论水位无关。首次发现前的历史评论仍可按需读取。完成或转交的工作项读完截至观察到结束或转交的评论后退出跟踪。若已有未完成的评论窗口，先沿原游标读完，再补到退出时间。列表和评论续页只恢复到期工作，快速重排不会提前开始新的轮询窗口。

Source 在发送 Input 前持久化页数据和输入计划，Input 写入成功后才更新对应检查点。单调观察序号让 A→B→A→B 中的两次 A→B 都得到保留；中断重试复用已冻结的 Input 身份和正文。读取失败保留检查点并记录错误。长评论的 Input.text 是有界预览，完整评论保留在 observation 中。

评论有明确作者时设置可选 sender：作者是 Me 为 `sent`，结构化收件人中有 Me 为 `received`，Me 属于该观察范围为 `observed`。只接受提供方返回的稳定用户键，不把 Markdown 提及中的 Lark ID 当成需求平台的 user key。系统状态变化没有猜测的 sender。relation 表达信息与我的关系，不授予执行或发信权限。

这是一种周期观察：无法还原两次采样间已消失的状态，也不保证捕获窗口外对旧评论的编辑。工作项权限消失时保留错误，不推断为完成。没有接入 webhook。

## 回复与投递

Input.source 携带 `RequirementAddress`：

```ts
{ kind: "requirement", source: "work", category: "story", id: "123", scope: "https://requirements.example.com/canonical-project-key" }
```

Chief 通过 `say({respondToInputId, text})` 回复该工作项，或显式指定已知 target。Source 会话没有自动默认地址。Output.receivers 记录话说给谁，不会隐式添加 @ 或通知名单。读取评论可用 `read_requirement_comments`，并沿 nextCursor 获取下一页。

Host 投递器先核对保存地址的项目 scope，再标记 sending 并调用 Connector 的评论写入能力。成功回执记录外部 comment ID；配置换到其它项目后，旧 Output 不会被转投。Runner 的 Connector API 只开放读取，实际发送经过 Output。

评论写入没有已确认的提供方幂等键。适配器明确报告未产生副作用的可重试拒绝时（如 429），同一 Output 按提示等待后重试；永久拒绝保存 failed 和原因。进入发送后遇到超时或进程中断，Output 保持 uncertain，自动重发停止。错误契约见 [Host 投递错误](extensions.md#host-投递错误)。内容中附带相关标记；后续评论回读只有同时匹配持久投递记录、目标和正文，才恢复 delivered 并排除自己的回声。已拿到的 comment ID 也可直接与正文核对。同账号下人工发出的其它评论仍是正常输入。标记不是远端幂等承诺；提供方若移除标记且未拿到回执，需要人工核对。

投递与评论回执复用 Host 的去重存储，在其配置的去重窗口内独立于 Output 正文回收。投递失败不会让 Chief 重做业务动作。完整语义见 [Output](../personal/output.md)。

## 验证

`npm run check` 覆盖 Connector 分页和映射、跨 Runner 的读取、Me 与执行账号区分、Source 检查点及重启、完成/转交、评论独立水位、长文本、Output 回执与回声过滤、发送不确定时停止重试。外部服务和模型使用替身。

真实接入还需用目标项目确认实际字段、权限和评论响应；替身测试不等同于端到端验收。真实评论发送需要明确的工作项和内容，不由自动测试触发。
