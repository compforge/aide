# Chief · 接纳与办理

按 `origins` 区分业务与维护调用，分别比较输入规模和轮数。对 `chief.assess` 未确认样本，先核对 [Chief](../../../../docs/personal/chief.md) 接纳回执，再看是否需要创建 Work 或产生 Output。多条 Input 共用 Session 时按明确关联回查。

`splitSpecFailures` 按 Note ID 和版本汇总 `split_note` 的 `invalidSpec`。`repeatedVersions` 统计失败超过一次的来源版本。回查每次拆分参数、工具反馈及最终 Note。相同来源版本可能有多种方案，需区分原样重试、修正后仍失败和最终恢复。
