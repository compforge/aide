# Diagnosis · 从统计回到决策

1. 从 JSON 的 `examples` 或 `expensive` 选择样本。按 `session` 和 `modelEntry` 找到 Pi 响应，沿父记录、工具调用 ID 和 `resultEntry` 核对入参、结果及下一步。失败类别为 `other` 时查看原始报错。
2. 对 `unconfirmedExamples`，按 `inputUid` 回查 JobView。核实窗口结束后的回执、接手方和送达情况，区分观察截止、执行中断与业务失败。
3. 对照同角色、同触发来源的成功样本。找出首次偏差、模型当时能看到的信息和后续纠正机会。记录最终是否恢复，以及哪些解释仍缺证据。

例如，看到连续的游标拒绝时，按 [Weave](domain/weave/README.md) 回查发放游标和消费游标的两次请求，再判断是否需要调整翻页行为。
