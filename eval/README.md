# Aide Agent 轨迹分析

在有 Aide 运行数据或离线副本的机器上，从仓库根目录运行。使用项目锁定的 Bun 和现有依赖。命令只读 SQLite 和 Pi JSONL，不启动 Agent。默认看过去 24 小时，支持 Route、Chief、Weave、Task、Routine 和历史 Gate。

```sh
node_modules/.bin/bun eval/main.ts
node_modules/.bin/bun eval/main.ts --role weave --hours 6
node_modules/.bin/bun eval/main.ts --home /data/aide --sessions /data/pi/sessions \
  --until 2026-01-02T00:00:00Z --hours 24 --json
```

`--home` 默认取 `AIDE_HOME` 或 `~/.aide`，需要 `usage.sqlite`。可选的 `resources.sqlite` 提供当前保留的 Input 回执。复制运行中的 SQLite 时使用 SQLite backup API。`--sessions` 指向直接存放 Pi 文件的目录，默认 `~/.pi/agent/sessions`。按 Pi 文件名末尾的 Session ID 选文件，逐行读取，校验 header、角色和模型 entry 时间。

时间窗口包含起点、排除终点。模型按记录时间选取，工具按发起它的模型归属，结果统计截至窗口结束。在线读取时各存储独立取样，后续回收、更新或迟到记录会改变可见样本。复查和版本对比应固定副本、时间、部署版本、模型、角色与触发来源。报告含定位标识，保存在本地忽略的 `eval/runs/` 或其他私有目录。不要提交真实记录。

## 读报告

结合 [Observation](../docs/observation.md) 复查成功、失败及缺失证据。JSON 保留完整统计和样例，文本给出按角色的摘要。

| 维度 | 看什么 | 如何判读 |
| --- | --- | --- |
| Good | `stages`、`decisions`、`tools` | 回执按窗口内启动且有 Agent Session 的 Input 阶段计数，排除规则路由。Batch 投影到每个成员。窗口结束仍未确认的记录单列。工具按已知成功、失败和未知结果分列。业务正确性需要核对目标、最终归属和交付。 |
| Fast | `durationMs` | 角色取 Pi 实测单次模型耗时，阶段取开始到完成回执的耗时。P50、P95 附样本量。并发调用不能直接相加，用户等待时间还需要消息送达证据。 |
| Cheap | `usage`、`models`、`origins`、`rounds` | 沿用 Usage 口径，单个 Session 中每个 entry 只计一次。总量含缓存读写及辅助用量，不能据此直接计算费用。一条提出工具调用的模型响应计一轮。 |
| 覆盖 | `matched`、`gaps`、`malformed` | 用模型响应数作分母。原生证据缺失时保留 Usage。多份文件、角色冲突、损坏行及无法唯一关联的结果需要复查。零条样本表示该窗口无可用证据。 |

## 从现象回到轨迹

1. Route 看 `route.route` 与 `route_input`。检查候选范围、选择理由和后续改派。`stopAfterRoute` 统计父 entry 直接为成功路由结果、且无工具调用的 stop 响应。先检查回复内容和后续 Input，再评估能否减少收尾调用。
2. Chief 看 `chief.assess`，按业务与各项维护来源比较调用和输入规模。独立核对 Work 和 Output。对 `split_note` 的 `invalidSpec` 按 Note ID 与版本分组，`splitSpecFailures` 标出反复失败的来源版本。一次版本可对应不同拆分方案。
3. Weave 分开看 `keep` 和迁移、提升、分组、解散。决策数以回执里的 Topic 为单位，一次工具可涉及多个 Topic。对照读到的材料、原父级与新父级判断合理性。仅当同一 Session 先前返回的 `next` 与本次 `after` 一致且有效深度变化，才将游标拒绝细分为 `cursorDepthChanged`。
4. Task、Routine 看 `report_work`、关联的 handle 回执和实际交付。静默办理、等待和追问各有适用条件。

用 `examples` 或 `expensive` 的 Session ID 与模型 entry ID 在原生记录中定位，沿工具调用 ID 和结果 entry 回查。失败类型根据稳定报错分类，`other` 需查原始结果。用 `unconfirmedExamples` 中的 Input UID 查 JobView，核实接纳、完成与送达。比较异常样本与同类成功样本，按同一口径复测改动，同时记录质量、耗时、用量和覆盖率。缺少独立正确性证据时保留未知。
