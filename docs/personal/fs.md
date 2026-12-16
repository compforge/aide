# Aide FS 中的 Personal 目录

[Topic tree](topic.md) 组织业务上下文。Aide FS 让人和 Agent 能从不同入口回到同一份材料。路径用来发现对象，资源引用中的 UID 用来识别实例。改名或换父会改变路径，已经保存的引用仍指向原实例。

## 从问题找到证据

先列出 `/topics` 的直属领域，再展开与问题有关的分支。读领域的 `README.md` 了解共识，再到子题的 `notes/` 查证适用条件。想知道有人是否已经在跟进时，有权限的 Chief 还可以查阅 `works/ongoings/` 或用 `list_work` 查看整个办理范围。

下面展示完整目录中与这个例子有关的入口。每个角色只看到其中一部分。

```text
/
├── topics/                         Gate
│   └── 社区图书馆/
│       ├── README.md               领域的组合摘要
│       ├── notes/                  领域直属 Note
│       └── 读者交流群/
│           ├── notes/
│           ├── inputs/             指向 Input 主路径的链接
│           └── works/
│               ├── tasks/
│               ├── routines/
│               └── ongoings/
├── persons/
├── addresses/
├── inputs/
└── outputs/
```

- 子 Topic 直接挂在父 Topic 下。每个 Topic 的材料目录只列当前节点直属的材料。查整棵子树用 `tree` 或 `find`。领域 Chief 的当前目录是自己的 Topic，本轮 Input 可携带材料所在的相对路径。
- Topic、Person、Address、Task 和 Routine 有活跃摘要时，目录下出现只读的 `README.md`。它按顺序组合 [Summary Note](note.md#作为-summary-的-note)，附版本和来源引用。多篇摘要保留各篇的正文区间。内部的 `notes/` 可列出普通 Note 与组成摘要的 Note。修改摘要仍须经过对应的业务工具。
- Note 以当前认识对象为主归属。与 Person、Address 的关联可以显示为软链接。沿链接读到的 Note 仍有原来的 UID、版本和主父节点。关联本身不扩大可见范围。
- Input 的主路径是 `/inputs/<name>`。`status.topic` 决定它在哪个 Topic 的 `inputs/` 下出现。换归属只改变链接，首次归属和历史处理回执保留。
- Output 在 `/outputs` 下有主入口，在所属 Topic 下有同名链接。显示名使用 UTC 创建时间和最多 48 个 Unicode 码点的正文预览。流式回复创建时若没有正文，使用“回复 + Topic ID”。后续追加正文不改名。

## 不同角色看到什么

| 视图 | 可以从目录取得的上下文 |
| --- | --- |
| Gate | 跨领域查看主题、人物、场合、工作和消息，用于查询与交办 |
| 领域 Chief | 本域子树及相关材料，共享的人物与场合。通过关联链接也只能读取本视图允许的 Note |
| Route | 从 `/topics` 比较业务主题、摘要、近期活动和可路由标志，按需查看子题 |
| Weave | 从 `/topics` 比较主题、当前挂靠、近期负载和摘要，按需打开具体 Topic 的 Note。可查看 Default 和托管子题 |
| 外部只读客户端 | `/topics`、`/persons`、`/outputs`。可查看 Topic 和 Person 摘要、相应的活跃普通 Note 和 Output 正文 |

Route、Weave 和领域 Chief 可以从 `/topics` 开始遍历，不能由此读取 Gate 的私有正文。各角色的目录范围见 [NodeDirectory](../../plugins/personal/node/directory.ts)，外部投影见 [externalDirectory](../../plugins/personal/node/external.ts)。CLI 连接、认证与示例见 [Web 只读 FS](../channel/web.md#只读-fs)。

## 名称与身份

每种接入 FS 的 Personal 资源由自己的 [Node](../../plugins/personal/node/model.ts) 设置 `FSNode.name`。Topic 用主题名，Person 与 Address 用展示名，Task、Routine 和 Ongoing 用标题，Note 用名称，旧 Note 缺名时取首个非空行。Input 以输入 ID 定位，Output 的名称取自创建时固定的预览。短路径、链接和搜索共用节点名。

拟定 Topic 或 Note 名时，用能在同级条目中辨认的简短主题词。摘要首句交代主题或人物与 Me 的关系，长文按关注点分节。关键判断就近注明可核实的出处和时间，区分转述、推断和已核实的结果。人物摘要描述有上下文的协作方式，给助理的操作指令由相应角色维护。

同一父 Topic 下的活动子 Topic 按显示名精确匹配。创建、改名和换父时在写入事务内校验唯一性。显式命名冲突时由调用方换名，自动来源从“标题 (2)”起顺延。不同父目录允许同名。历史同名项可以保持原名更新状态。[名称校验](../../plugins/personal/topic/names.ts)

Agent 从目录工具取得可直接使用的 `path`，保留其中的转义和短名称后缀。长名称和同级重名使用与 CLI 相同的[短路径规则](../plugin/resource.md#resource-fs)。移动或改名后重新查找路径。`stat` 查看目录项，跟随链接后查看目标。读取资源时，当前主父节点可见才会返回对应的 `move`。查看链接自身或虚拟文件只能得到该入口的关系。

## 目录项时间

`ls` 和 `stat` 的 `updatedAt` 由各类节点选择。Topic 用最近一次输入时间 `status.lastInputAt`，Note、Person 和 Ongoing 用各自的 `status.updatedAt`。缺少专用时间的资源使用创建时间，包括 Input 和 Output。链接与主路径共享同一时间。

`README.md` 使用当前组成摘要的各篇 Note 中最新的修订时间。读 Topic 目录项可以判断最近何时收到输入，读它的 `README.md` 可以判断摘要何时修订。合成目录如 `notes/` 没有独立时间。

## Agent 目录工具

`ls_nodes` 列出直属条目。`tree_nodes` 按深度优先展开分支，起点算第 0 层。`find_nodes` 按名称和 `entryType`（directory、file、symlink）筛选，`rg_nodes` 搜索文件正文。两者可传 `glob` 数组，规则见 [Resource FS](../plugin/resource.md#resource-fs)。搜索直属子题摘要时传 `glob: ["*/README.md"]` 和 `depth: 2`，命中路径的父目录是子题入口。目录工具在一次调用中保持原查询并自动翻页，跳过无命中的中间页。底层 FS 和 CLI 的 JSON 接口仍支持游标。

`limit` 限制返回的可见条目数，默认 100，最多 200。列举和树形浏览以 200 项为扫描预算。名称与正文搜索跨页累计达到 65,536 项后停止翻页。扫描量 `scanned` 包括被过滤的条目。返回的条目各自序列化后合计最多 32,000 个字符。`truncated: true` 表示结果不完整，按 `hint` 缩小路径或查询范围。此时即使没有命中也不能据此判断资源不存在。

## 读取和变更

1. 用 `ls`、`tree` 或 `find` 发现路径，或用 `rg` 搜索当前视图提供的文本。对只能列举的目录使用 `ls_nodes`。
2. 用 `read_node` 读取资源。长正文按 `nextOffset` 续读并携带 `expectedVersion`。资源正文首页可附[近期评论](comment.md#评论随正文返回)，虚拟摘要文件只呈现摘要。
3. 变更前核对目标和版本。例如 Weave 用参与归组的每个 Topic 的 `ref.uid` 和 `contentVersion` 提交 `group_topics`。路径、目录项和摘要预览只能帮助定位。实际写入仍由当前执行的工具校验权限与依赖。

通用路径解析、分页和版本语义见 [Resource FS](../plugin/resource.md#resource-fs)。验证用例见 [Personal 目录与可见性](../../tests/personal-node.test.ts)、[通用 FS](../../tests/resource-fs.test.ts) 和 [Weave 读取与归组](../../tests/weave.test.ts)。
