# Aide 文档

Aide 是自托管的个人助理。它在处理 Input、推进工作和按需生成 Output 的过程中，逐渐了解人、事情和沟通场合。人和各角色借助同一棵 [Topic tree](personal/topic.md) 查找已有认识、分配工作，再用处理结果和反馈完善这份共享上下文。

## 系统如何分工

一个 Aide 实例由 Host 管理。Host 持有资源写入权、外部连接和 Agent 执行现场，[Runner](plugin/README.md#host-与-runner) 运行插件协调逻辑，[Web](channel/web.md#进程边界) 用独立进程提供 HTTP 和 SSE。用户查看已提交的信息时直接读取本机数据库，操作对象时由 Host 核验并提交变更。后台执行与页面查询由此各自使用独立的事件循环。

| 模块 | 职责 | 关键边界 |
| --- | --- | --- |
| [Personal](personal/README.md) | 定义个人助手的业务对象、处理角色和协作规则 | [World](personal/world.md) 限定各 Agent 当前可读取的知识和可使用的工具 |
| [Channel](channel/README.md) | 接收对话、提供回复坐标、展示进度和投递消息 | 业务层决定是否沟通、发送目标和[披露范围](personal/disclosure.md) |
| [Connector 与 Source](connector/README.md) | Connector 提供外部操作，业务 Source 定义持续观察的范围和频率 | Host 管理连接与凭证，插件保存观察进度和交接状态 |
| [Plugin](plugin/README.md) 与 [Resource](plugin/resource.md) | Host 保存资源，Runner 运行插件的 Controller | 资源变化触发协调，Controller 根据持久化的目标、进展和回执决定下一步 |
| [Harness](harness/README.md) | 运行 Agent、调用工具、恢复原生会话 | [Pi](harness/pi.md) 等实现提供执行能力，业务完成条件由插件定义 |

## 业务模型

[Personal](personal/README.md) 是内置个人助手插件。它围绕人、场合和事情积累认识，按事情划分处理责任。

| 对象 | 含义 | 关系与范围 |
| --- | --- | --- |
| [Input](personal/input.md) | 输入事实 | 保留来源和内容，分别记录归属、投递与办理回执 |
| [Person](personal/person.md) · [Address](personal/address.md) | 人物和沟通场合 | 人和场合可以参与多个领域，各自积累跨领域的认识 |
| [Topic](personal/topic.md) | 事项范围和处理责任 | 树上每个节点可保存材料，根 Gate 和直属领域各有独立的 Chief |
| [Note](personal/note.md) | 已知事实、方法和长期认识 | 普通 Note 按需查证，Summary Note 提供所属对象的默认背景 |
| [Work](personal/work.md) | 持续责任 | Task 推进一次性目标，Routine 承担反复履行的职责，Ongoing 持续跟进同一事项 |
| [Output](personal/output.md) | 沟通意图 | 关联来源和目标，记录披露检查与实际投递结果 |

## 处理流程

1. **接收与归属。** Channel 接收对话，Source 通过 Connector 观察外部变化。两类入口都可以提交 Input。[Route](personal/route.md) 确定挂载点，需要 Chief 办理的 Input 沿 Topic tree 查找负责接单的节点。
2. **调度与办理。** [Secretary](personal/secretary.md) 为可接单的 Chief 选择待办。[Chief](personal/chief.md) 结合当前职责、已有认识和工作进展判断下一步。一次办理可以更新 Note、推进 Work、产生 Output，也可以读过即止。
3. **持续推进。** 新 Input、定时唤醒和资源变化都可以让工作继续。Input 办理完成、Work 达成目标和 Output 送达分别记录，不能相互推断。

**后台维护。** [Curate、Organize 和 Summary](personal/README.md#认识与沉淀) 分别复核材料内容、归属和长期认识。[Weave](personal/weave.md) 调整跨域关系。后续办理按当前树结构确定负责人。

## 从哪里开始

| 目的 | 阅读路径 |
| --- | --- |
| 启动和接入 | [配置](configuration.md) → [部署与诊断](deployment.md) → [Web](channel/web.md) 或 [Lark](channel/lark.md) |
| 跟踪一条请求 | [接收与归位](personal/input.md#挂载分派与执行) → [待办选择](personal/secretary.md) → [办理与沟通](personal/README.md#办理与沟通) |
| 理解长期记忆 | [人、场合和事](personal/README.md#人场合和事) → [认识与沉淀](personal/README.md#认识与沉淀) → [摘要复核](personal/secretary.md#摘要复核) |
| 看懂主题和处理责任 | [Topic tree](personal/topic.md) → [归属调整与责任交接](personal/topic.md#归属调整与责任交接) → [跨域组织](personal/weave.md) |
| 查找已有认识和材料 | [Personal FS](personal/fs.md) → [角色视图](personal/world.md) → [CLI 查询](channel/web.md#只读-fs) |
| 排查一次未完成的交办 | [Observation](observation.md) → [业务回执](personal/input.md#路由投递与办理) → [投递与恢复](personal/output.md#投递与恢复) → [错误契约](errors.md) |
| 验证使用效果 | [真实 Channel 验证](e2e.md) · [Lark 历史消息回放](e2e-lark-replay.md) |
| 扩展 Aide | [插件运行机制](plugin/README.md) · [Connector 扩展](connector/extensions.md) · [执行契约](harness/README.md#执行契约) |

## 内容归属

各目录的 README 说明模块如何分工，专题文档展开各自的设计取舍和行为契约。通用状态模型见 [Resource](plugin/resource.md)，业务对象间的协作见 [Personal](personal/README.md#资源状态与组件协作)。字段与局部分支以类型、实现和测试为准。源码地图与开发约定见 [AGENTS.md](../AGENTS.md)，代码中的 `@link` 指向设计依据。
