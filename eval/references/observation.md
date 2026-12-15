# Observation · 确认样本和缺口

以 [Aide 的观测契约](../../docs/observation.md) 为准。先记录窗口、角色、运行版本与副本来源。各存储独立取样，回收、更新或迟到记录会改变在线读取的结果。

| 来源 | 计数与关联 | 缺口 |
| --- | --- | --- |
| Usage | 模型响应按记录时间进入左闭右开窗口。同一 Session 中按 entry 计量，辅助用量单列。 | `usage.covered / usage.calls` 表示有用量记录的模型响应占比。 |
| Pi JSONL | 按文件名末尾的 Session ID 找文件，校验 header、角色、entry ID 与时间。工具按发起它的响应归窗，同一分支上按调用 ID 和工具名匹配截止时间前的结果。 | `matched / usage.calls` 表示原生响应覆盖率。缺失原生记录仍保留 Usage。查看 `gaps` 与 `malformed`，无确认结果的工具计入 `unknown`。 |
| Input 回执 | `stages` 按窗口内启动且带 Agent Session 的 route、assess 和 handle 阶段计数。排除规则路由。Batch 按成员分别计数，共享 Session 的费用只计一次。 | 无资源库时为 `null`。窗口结束时未确认的阶段列为 `unconfirmed`，包括可能稍后完成的工作。 |

模型调用、工具调用和 Input 阶段的分母各自独立。若窗口内没有模型响应，原生覆盖率无从计算。
