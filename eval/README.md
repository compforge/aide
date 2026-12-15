# Aide Agent 轨迹分析

从一次 Input 的去向、一次工具失败或某个角色的用量变化出发，回查模型与工具记录。通用分析方法沿用 `quality:trajectory`。这里维护 Aide 的只读脚本、证据口径和角色判据。

## 运行

在 `eval/` 下执行。使用仓库根目录安装的 Bun 和依赖。默认分析过去 24 小时，输出文本摘要。`--json` 输出完整统计和样例定位信息。[分析脚本](scripts/analyze.ts)只读本地 SQLite 和 Pi JSONL，不启动 Agent。

```sh
make -C scripts help
make -C scripts analyze
make -C scripts analyze ARGS="--role weave --hours 6"
make -C scripts test
```

`--home` 指向包含 `usage.sqlite` 的目录，默认取 `AIDE_HOME` 或 `~/.aide`。可选的 `resources.sqlite` 提供保留的 Input 回执。`--sessions` 指向直接存放 Pi JSONL 的目录，默认取 `~/.pi/agent/sessions`。Makefile 从仓库根目录启动脚本，传入路径建议使用绝对路径。

要复查固定窗口，可保存离线副本并把报告重定向到本地。以下示例假设副本已放入 `trajectories/snapshot/`，其中 `aide/` 存放数据库，`sessions/` 存放 Pi 文件。复制运行中的 SQLite 时使用 SQLite backup API。

```sh
mkdir -p trajectories/reports
make -s -C scripts analyze ARGS="--home $PWD/trajectories/snapshot/aide --sessions $PWD/trajectories/snapshot/sessions --until 2026-01-02T00:00:00Z --hours 24 --json" > trajectories/reports/day.json
```

轨迹与报告可能含有敏感内容和定位标识。`trajectories/` 和早期的 `runs/` 均由 Git 忽略，请勿提交真实记录。

## 根据问题选择入口

| 问题 | 阅读 |
| --- | --- |
| 样本包含哪些调用、回执和缺口？ | [Observation](references/observation.md) |
| 工作是否完成，耗时和用量如何？ | [Evaluation](references/evaluation.md) |
| 异常最早出现在哪一步，后续有没有恢复？ | [Diagnosis](references/diagnosis.md) |
| 哪个改动最值得验证？ | [Intervention](references/intervention.md) |
| 改动有效吗，是否引入回归？ | [Verification](references/verification.md) |

按角色查看 [Route](references/domain/route/README.md)、[Chief](references/domain/chief/README.md)、[Weave](references/domain/weave/README.md) 和 [Task / Routine](references/domain/work/README.md)。历史 Gate 可通过 `--role gate` 选取。脚本提供观测数据，业务判定和归因需人工复核。[回归用例](cases/README.md)使用合成数据。
