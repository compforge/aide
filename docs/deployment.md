# 部署与诊断

Aide 以单个服务实例管理自己的状态目录。配置模型、CLI 和工作目录后，可在本机运行或部署到自己的 Linux 服务器。

参数的来源和生效时机见[配置](configuration.md)。服务启动后可按[真实 Channel 验证](e2e.md)检查业务链路。单条请求的处理记录见 [Observation](observation.md)。

## 配置

可用环境变量：

| 变量 | 用途 |
| --- | --- |
| `AIDE_HOME` | 状态文件目录，默认 `~/.aide` |
| `AIDE_CWD` | CLI 执行工作目录，默认启动目录 |
| `AIDE_HOST` | 监听地址，默认 `0.0.0.0`；仅本机访问可设为 `127.0.0.1` |
| `AIDE_PORT` | 监听端口，默认 `7433` |
| `AIDE_WEB_URL` | 可选，Me 可访问的 HTTP(S) origin；用于私聊卡片的执行过程链接，不含路径、查询或凭证 |
| `AIDE_TIMEZONE` | 默认时区，默认服务器时区；可设 `Asia/Shanghai` |
| `AIDE_CONFIG` | 全局 Connector、Harness 与 Plugin 配置，默认 `$AIDE_HOME/config.yaml`；[字段与优先级](configuration.md) |
| `LOG_LEVEL` | 结构化日志级别，默认 `info` |
| `AIDE_HARNESS_NATIVE_TRACE` | 默认关闭。设为 `1` 后重启 Host，临时记录原生协议诊断 |

例如：`AIDE_CWD=/path/to/work AIDE_TIMEZONE=Asia/Shanghai npm start`。AI 能力由 Harness 提供，工具使用执行环境中已有的配置和凭证。Chief 可以直接查信息、回答问题，也可以按需操作 Work。

## 状态目录

AIDE_HOME 是应用状态根目录，默认 ~/.aide。当前主要数据按所有者保存：

| 位置 | 内容与恢复责任 |
| --- | --- |
| resources.sqlite 及 WAL | 业务 Resource、索引、引用与去重回执，由 Host 管理 |
| plugins/<pluginId>/ | 插件 package global 私有文件；其 instances/<instanceId>/ 为实例私有文件 |
| plugins/instances/ | Host 的插件实例元数据 |
| channels/ | Channel 收发与平台投递记录 |
| connectors/calls.jsonl | 外部调用意图与结果，未完成调用不自动重放 |
| harnesses/ | 按 Harness 显式同步的能力包缓存 |
| runtime.log | 插件与调度诊断 |
| harness-runtime.log | 有界执行诊断 |
| harness-native.jsonl | 显式开启时写入的原生协议诊断 |

Harness 自己保存原生历史；Pi 及基于 Pi 的领域 Agent 默认使用 ~/.pi/agent/sessions/。Personal 在资源 status.agent 保存 harness / sessionId，恢复时经 Harness 重新打开原生会话。配置原生目录的方式见 [Pi](harness/pi.md) 与 [Chief 记忆](personal/chief.md#上下文与记忆)。

备份时先停止服务，再保存应用状态、配置和所需原生会话；也可用 SQLite 在线备份获取数据库一致快照。只备份资源数据库能保留业务状态，但不足以恢复 Harness 原生上下文。凭证由运行用户和相应 CLI 管理，按各自方式备份。

AIDE_CWD 选择执行目录，不移动或清空业务数据。原生会话恢复会核对目录与 scope，改变工作目录后应确认已有会话是否仍可恢复。需要清空数据时显式停服、备份并重建。

## 飞书群从按应用识别切换到按群识别

旧库中有按 appId 区分的飞书群时，在新版本首次启动前运行一次。停服前先排空 Channel 待接纳消息及未决 Output，停服后保留原库和 WAL。使用新版本目录中的 Bun，指定原数据目录、尚不存在的输出目录和机器人 appId。

```sh
node_modules/.bin/bun scripts/migrate-lark-groups.ts "$AIDE_HOME" "$NEW_HOME" "$BOT_APP_ID"
```

脚本只生成独立的 resources.sqlite 副本。群与线程按 chatId 和可选 threadId 归并，优先保留机器人对应的 UID。仅本次升级遇到同群禁言设置冲突时取 `muted=false`。单聊保持应用隔离。当前归属和场合引用指向保留对象，历史路由与执行回执保留原 UID。脚本检查索引、摘要、原文和投递记录。检查失败时保留原库并排查冲突。成功后在停服状态替换资源库，原库的 WAL、SHM 随原库移走，其他数据目录保持原位。回滚时配套恢复旧版本和原库。

## Linux 常驻部署

在服务器上的 checkout 安装依赖，确认 `node --version` 为 22.19+、Pi / Chief 模型和认证已配置，再运行：

```sh
npm ci
bash scripts/install-service.sh
loginctl enable-linger "$(id -un)"
```

安装脚本生成用户级 `aide.service`，固定当前 checkout 与 Bun 路径。Linger 让用户服务在 SSH 退出后仍然运行；如果机器禁止普通用户开启，可由管理员执行该命令。服务自动重启，日志进入 journal。

在 `~/.config/aide/env` 配置 `AIDE_CWD`、`AIDE_TIMEZONE` 等变量，然后 `systemctl --user restart aide`。建议把工作目录设为一个专门的目录，分别管理工作资料和服务源码。凭证沿用该 Linux 用户的 Pi / 业务 CLI 登录态。

systemd 不会读取登录 shell 的环境变量。如果模型或 CLI 需要代理，也要在该文件中配置 `HTTPS_PROXY`、`HTTP_PROXY` 和 `NO_PROXY`（按客户端需要同时设置小写变量）。命令行可用而服务调用超时时，先检查这项差异。

```sh
systemctl --user status aide
journalctl --user -u aide -f
curl -s http://127.0.0.1:7433/live
curl -s http://127.0.0.1:7433/health
```

`/live` 检查 Web 响应，`/health` 检查 Host 心跳、插件可用性和部署版本。服务更新后重新运行安装脚本；通过文件同步部署时可用 `AIDE_REVISION=<commit>` 标识源码版本。

默认监听所有 IPv4 接口，可在自己的电脑打开 `http://<服务器地址>:7433`。若设置 `AIDE_HOST=127.0.0.1`，可建立 SSH 转发后打开 <http://127.0.0.1:7433>：

```sh
ssh -N -L 7433:127.0.0.1:7433 user@your-server
```

关闭转发只会断开浏览器连接，服务器仍会执行安排。停止服务使用 `systemctl --user stop aide`。

## 执行诊断

HTTP 与 Personal 装配日志进入标准输出；应用根目录的 `runtime.log` 保存插件和调度日志，Runner 激活日志记录 pid。应用根目录的 `harness-runtime.log` 保存执行诊断。开启原生协议诊断时，`harness-native.jsonl` 以结构化 JSONL 格式异步写入并轮转。Pi 流式记录保留增量，完整消息仅在消息结束时记录，受日志大小限制。排障结束后取消环境变量并重启 Host。诊断日志与实时输出和会话恢复相互独立；原生会话引用位于资源的 `status.agent`，历史由 Harness 自己保存；Connector 调用事实位于 `connectors/calls.jsonl`。未使用 Harness 的新实例不会启动执行后端。检查问题时先记录版本、revision、topicId、Work id 与 invocationId，再核对外部操作是否已经发生。

Pi 和 Chief 可分别在 Aide 配置中声明模型并引用凭证环境变量，也可继承 Pi 原生配置。连接器设置见 [Connector 与 Source](connector/README.md)，Lark 机器人设置见 [Lark](channel/lark.md)。通过 `/health` 不能证明这些依赖可用。

## Web 与 Runner 的可用性

一个 systemd 服务启动 Host。Host 准备数据库和业务资源后，通过 Bun IPC 启动 [Web 子进程](channel/web.md#进程边界)，等待它绑定原有端口。首次绑定失败会使服务启动失败。运行中 Web 意外退出时，Host 从 500 ms 开始指数退避重启 Web，最长等待 30 秒。浏览器重连后读取新快照，Agent 执行继续。Host 关闭时停止拉起子进程并回收 Web，Web 失去父进程连接时也会退出。

- `GET /live` 仅由 Web 应答。排查卡顿时先检查此接口和 `Web process listening` 日志中的 `webPid`。
- `GET /health` 返回最近的 Host 健康快照和 revision。启用的 Plugin 不可用时返回 503 并列出 `unavailablePlugins`。Host 每秒发送心跳，超过 5 秒未收到时 Web 也返回 503，此时插件列表是最后已知状态。心跳恢复且所有插件就绪后返回 200。
- Web 可响应而 Host 暂时繁忙时，仍可查看持久记录。用 `Slow Web dialogue projection` 和 `Slow Web list query` 定位 Web 查询，用 `Host response timed out` 核对跨进程操作。

Runner 失败后先撤销旧 Binding 与执行能力，应用完成持久中断状态处理后才退避重启。Personal 保留已生成 Output，对未确认执行标记需要核对，不重放原来的 verb。日志 `Plugin Runner restart scheduled` / `restart failed` / `recovered` 记录实例与尝试次数。关闭或禁用实例会取消恢复。

## Controller 超时诊断

Controller 使用两种计时：默认 60 秒无进展超时由成功的 Host 操作续期；另有默认 10 分钟的累计活跃执行预算，防止持续资源调用无限循环。等待 Host verb 时两种计时都暂停，由 verb 自己负责截止时间。诊断中的 `timeoutReason` 区分 `idle` 和 `budget`。

Runner 的 Reconcile 日志自动携带 `executionId`；资源与 Printer IPC 使用同一标识关联。`Plugin Runner Controller execution timed out` 在终止进程前记录 Controller、资源身份、执行总耗时、当前 watchdog 计时、未完成的 Host 操作（最多 8 项）、最近完成的操作，以及各操作的次数和累计/最大耗时。

`Plugin Runner Host operation slow` 记录超过 1 秒的非 verb Host 操作、结果数量和耗时；verb 沿用已有起止日志。`Plugin Runner Host round trip slow` 在 Runner 记录超过 1 秒的非 verb RPC 往返时间，并附 Host 回复前的处理耗时与差额。差额包含请求/回复传输、序列化和调度，不能单独等同网络延迟。Host 操作日志耗时从收到请求到回复发出，不包含请求到达 Host 之前的传输等待；并行操作的累计耗时不能当作执行墙钟时间。若未完成操作为空，可结合最近完成操作、Source 阶段日志判断 Runner 内部处理、IPC 传输或事件循环阻塞的可能性，不能仅据此断言 CPU 卡死。

Host 每 250 毫秒采样一次事件循环。定时器比预期晚执行至少 1 秒时，`runtime.log` 记录 `Host event loop delayed` 和延迟值 `delayMs`。多条慢 RPC 同时结束时，可以核对这一时段的延迟和 `Resource collection pass completed`。GC 总时长包含批次间让出执行权的时间。

Repository Source 记录清单状态、交接批次与当前子观察器；PullRequest Source 记录策略检查、扫描、冻结批次、消费进度与游标提交。按同一个 `executionId` 查询即可区分外部调用、资源访问和批处理阶段。诊断不输出资源正文、patch、配置或不透明游标，不包含业务正文。
