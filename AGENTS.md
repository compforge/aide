# AGENTS.md

## 项目定位与边界

Aide 是一个小型、自托管的个人助理。它在处理 Input、推进工作和按需生成 Output 的过程中，持续积累对人（Person）、事（Topic 与 Work）和沟通场合（Address）的认识。事实与方法保存在 Note 里，值得下次默认了解的认识提炼为 Summary Note。衡量这份积累的价值，要看它能否帮助人和 Aide 在新情境下作出更好的判断。

**Topic tree 是在这个过程中逐渐形成的共享上下文。** 人沿树查找材料、提出要求和纠正理解。各角色的 Reconciler 根据树上的归属、状态和回执安排工作，Agent 在各自的 World 中查阅证据、作出判断。处理结果反过来充实节点上的认识，必要时也会改变树的结构。设计新能力时，先想清楚下一位接手者会从哪里找到所需的事实。

项目同时积累可复用的 TypeScript controller-runtime 底座。Personal 是首个应用和验证场景。按绿地视角设计，聚焦单实例个人助理，不建设账号权限中心或多实例平台。业务判断归 Personal。修改通用机制前先说明具体需求、已有能力和缺口。

## 核心设计原则

- **让确定性规则和语义判断各司其职。** Reconciler 读取持久状态，先处理明确规则。需要判断时才把触发原因、目标和授权范围交给 Agent。工具在事务内核验身份、执行归属、版本和当前依赖。例如容量压力可以安排复核，是否归组还要看业务关联。
- **靠资源和回执交接。** Route、Chief、Task、Routine、Weave 的 prompt、steer 和 followUp 由各自的 Reconcile 发起。其他角色通过资源变化协作。原生会话由 Harness 管理，日志和实时投影用于诊断。恢复时以资源中的业务事实为准。
- **分别确认每个结果。** Input 的路由、投递与办理，Work 的目标达成，Output 的实际送达各有回执。工具调用成功只证明它承诺的动作。重试前核实已有副作用，未确认的结果保留不确定性。
- **共享认识有边界。** Aide 以独立助理的身份服务 Me。区分材料原作者、助理推断、用户采纳和实际授权。读到资料、了解偏好或收到评论都不授予对外披露或代为承诺的权限。私下答复 Me 可以直接进行，对外正文须引用可分类的 Note 并经过披露与投递检查。[助理身份与授权](docs/personal/README.md#助理身份与授权) · [披露边界](docs/personal/disclosure.md)

## 系统分工

| 模块 | 负责什么 | 修改时守住的边界 |
| --- | --- | --- |
| Host | SQLite 资源存储、事务、外部连接与执行现场 | 执行通用契约，领域定义、业务完成条件和恢复策略由插件提供 |
| Runner | 运行插件 Controller，处理 Watch、队列与 Reconcile | 通过 ResourceClient、Connector API 和 Verb 调用宿主能力，不能持有 Store、凭证客户端或 Harness SDK |
| Personal | 助理的业务对象、处理角色、工具和策略 | Agent 是角色内部能力，原生会话与工具工厂由 Host 加载，Runner 入口不得运行时导入它们 |
| Channel 与 Connector | 对话接入、回复坐标、外部操作与连接生命周期 | 业务 Source 决定观察范围和频率，先保存 Input 再推进水位。业务层决定是否沟通、向谁沟通 |
| Harness | Agent 执行、工具调用、取消与原生会话恢复 | 通过通用接口和 Verb 提供能力，业务 CRD 由插件协调 |
| Web | 独立进程提供页面、HTTP 和 SSE | 通过本机只读连接查询已提交的状态，写操作交给 Host 核验 |

Host 和 Runner 不互相导入实现。跨进程消息放在 `src/protocol/`，公共插件契约放在 `packages/plugin/`。业务层与底座通过这些契约协作。

## 核心业务模型

从一条 Input 追踪改动的影响，先弄清三件事。

1. **材料在哪里，谁负责处理？** Channel 或 Source 提交 Input。Route 优先使用稳定的 `topicKey` 等定位信息，其余按路由规则选择。Gate 是唯一根节点，它和直属的 domain Topic 各有一个 Chief。域内深层 Topic 可以保存自己的材料，由所属领域的 Chief 处理。Default 既接收缺少合适领域的输入，也可托管独立的低频子题。用 [boundary.ts](plugins/personal/topic/boundary.ts) 判断节点身份，用 [scope.ts](plugins/personal/topic/scope.ts) 确定办理范围。
2. **这次要办到什么程度？** Secretary 为 Chief 选择待办，按需把 Deferred Input 组成 Batch。Chief 可以当轮办妥，也可以通过 `upsert_work` 声明后续责任。Task 执行一次性目标，Routine 承担循环职责，Ongoing 记录仍需跟进的事项。需要沟通时产生 Output。读过即止、只更新认识也都是有效结果。
3. **下次还能用到什么？** Chief 通过 Curate 回看近期 Input 与会话，整理事实、方法和待办责任。Organize 在域内调整材料和子题归属。Summary 维护 Topic、Person、Address 的长期认识。Weave 比较各题的关注对象和证据，调整跨域挂靠与 Chief 分工。这些动作独立调谐，详见 [Topic tree](docs/personal/topic.md) 和 [Personal 主流程](docs/personal/README.md#从-input-到认识与成果)。

区分来源身份、当前归属和处理回执。Input 通过 `status.topic` 定位，Topic、Note 和 Work 通过 `status.move.parentRef` 记录当前父节点。跨域移动子树会改变后续接手的 Chief，已有材料及其办理记录仍可追溯。地址、人物身份和 Topic 的业务归属分别判断。

## 代码地图

```text
aide/
├── src/                       # 通用运行时与应用入口
│   ├── main.ts                # 进程启动、配置与命令行参数
│   ├── app.ts                 # 装配 ApplicationRuntime、Personal、Channel 和 Harness
│   ├── host/                  # 资源存储、事务、外部连接与执行现场
│   │   └── harness/           # Agent 执行、取消与会话恢复
│   ├── runner/                # 加载插件，运行 Controller 和 Watch
│   ├── plugin/                # Host 与 Runner 共享的插件能力
│   ├── reconcile/             # 协调队列、定时与容量控制
│   ├── protocol/              # 进程间通信协议
│   ├── channel/               # 对话接入、回复与投递
│   ├── api/                   # Web 子进程、HTTP 与 SSE
│   └── web/                   # 按页面组织的前端
├── plugins/personal/          # 个人助理的业务模型与协作规则
│   ├── plugin.ts              # 在 Runner 注册角色与协调器
│   ├── definitions.ts         # 组装资源定义
│   ├── aide.ts                # 装配 Host 侧业务服务
│   ├── source/                # 持续观察外部变化
│   ├── input/                 # 输入事实、分派与办理回执
│   ├── route/                 # 确定 Input 的 Topic
│   ├── batch/                 # Deferred Input 批次
│   ├── secretary/             # 选单、合批与维护调度
│   ├── chief/                 # 接纳与办理、角色提示词与工具
│   ├── topic/                 # 主题树、责任范围与生命周期
│   ├── node/                  # Personal FS 视图、挂靠与评论
│   ├── weave/                 # 跨域关系复核与子树调整
│   ├── note/                  # 事实、方法与 Summary
│   ├── person/                # 人物身份与认识
│   ├── address/               # 沟通场合、参与者与禁言策略
│   ├── work/                  # 共享工作模型、查询与交接
│   ├── task/                  # 一次性目标
│   ├── routine/               # 循环职责
│   ├── ongoing/               # 持续跟进的事项
│   ├── output/                # 沟通意图、披露检查与送达回执
│   ├── execution/             # 跨角色共享的调用与执行收尾
│   └── observation/           # 业务执行证据与用量
├── agents/pi/                 # Pi 适配、原生会话与工具
├── connectors/                # 外部系统连接与操作
├── packages/                  # 公共包
│   ├── common/                # 共享错误契约
│   ├── connector/             # Connector 接口
│   └── plugin/                # Plugin、Resource 与 Controller 接口
├── cli/                       # 独立的 Go 客户端 aidecli
├── tests/                     # 契约测试与集成场景
└── scripts/                   # 回放与运维脚本
```

## 开发约定

- 按业务职责组织模块。CRD 模型、写入约束和生命周期放在资源所属模块。Chief、Secretary 等独立角色各有目录，即使状态由 Topic 承载。Task、Routine 等兼具角色与资源的模块保持合一。角色内部的 Agent 放在 `agent/`，跨角色共享的执行机制放在 `execution/`。
- 修改资源更新、并发、条件写入或协调机制前，先核对 [Resource 更新契约](docs/plugin/resource.md#更新操作与并发) 和 Kubernetes / controller-runtime 的相应语义。通用缺口优先在底座解决，避免上层逐点重试或自建版本体系。资源按插件实例和 namespace 隔离，引用固定 UID。
- 同一 Controller 对同一资源串行处理。主资源纯 status 更新不会自动唤醒自身，依赖其他资源时显式声明 Watch。涉及容量和释放时，由资源所有者声明条件，Host 在实际淘汰事务内重查依赖。[资源容量与释放](docs/plugin/resource.md#resource-容量与释放)
- 各模块在自己的 `config.ts` 声明配置，启动时统一解析。显式值优先于默认值，空数组不回退。连接和凭证留在 Host。复用既有客户端、错误契约和观测入口，日志保留可定位的执行与资源标识。
- Web 按页面聚合 HTML、TypeScript、样式和交互模块。共用浏览器能力放在 `src/web/shared/`，展示类型通过 `type-only import` 使用。消息进展来自实际 Stream，保持披露和投递边界。
- 设计文档说明当前模型与取舍。每项详细契约保留一个主说明位置，其他入口用链接引用。重要约束在源码中通过 `@link` 关联设计依据，`@case` 指向验证场景。改变行为时同步检查文档和测试。
- 根目录 `VERSION` 是产品版本，每次提交递增一次，默认 patch。

## 定向验证

根目录 `make lint` 按 tsconfig 检查整个 TypeScript 项目。`make test` 接收空格分隔的 `TEST_FILES`，路径相对于仓库根目录。未传或为空时执行全套测试。devloop 自动选择受影响的 Component 和测试文件。例如，验证主题归属与跨域调整可运行以下命令。

```sh
make test TEST_FILES="tests/topic-ownership.test.ts tests/weave.test.ts"
```

`packages/plugin` 使用自己的 tsconfig，测试委托根目录的 Plugin、Runner 和 Resource 契约集成套件。没有配置 formatter，无需添加空的 `make fix`。脚本化回放能检验工具和交接，真实模型判断与外部送达按 [E2E](docs/e2e.md) 分别验证。

## 按需阅读

| 想解决的问题 | 从这里开始 |
| --- | --- |
| 新 Input 去了哪里，谁接手 | [Route](docs/personal/route.md) → [Input](docs/personal/input.md#挂载分派与执行) → [Secretary](docs/personal/secretary.md) → [Chief](docs/personal/chief.md) |
| 调整主题、知识与角色视图 | [Topic](docs/personal/topic.md) · [Weave](docs/personal/weave.md) · [Note](docs/personal/note.md) · [Personal FS](docs/personal/fs.md) · [World](docs/personal/world.md) |
| 跟进工作或排查消息未送达 | [Work](docs/personal/work.md) · [Output](docs/personal/output.md) · [Observation](docs/observation.md) |
| 扩展运行时与外部接入 | [Plugin](docs/plugin/README.md) · [Harness](docs/harness/README.md) · [Connector 与 Source](docs/connector/README.md) · [Channel](docs/channel/README.md) |
| 配置、运行与诊断 | [文档导航](docs/README.md) · [配置](docs/configuration.md) · [部署与诊断](docs/deployment.md) |
