# Aide FS 中的 Personal 目录

[Topic tree](topic.md) 组织业务上下文。Aide FS 让人和 Agent 能从不同入口回到同一份材料。路径用来发现对象，资源引用中的 UID 用来识别实例。改名或换父会改变路径，已经保存的引用仍指向原实例。

## 从问题找到证据

接手“云上工作台”的访问问题时，可以先从 `/topics` 展开两层，找到产品和支持群。读产品的 `README.md` 了解共识，再到支持群的 `notes/` 查证适用条件。想知道有人是否已经在跟进时，有权限的 Chief 还可以查阅 `works/ongoings/` 或用 `list_work` 查看整个办理范围。

下面展示完整目录中与这个例子有关的入口。每个角色只看到其中一部分。

```text
/
├── topics/                         Gate
│   └── 云上工作台/
│       ├── README.md               工作台的组合摘要
│       ├── notes/                  工作台直属 Note
│       └── 工作台支持群/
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

同一父 Topic 下的活动子 Topic 按显示名精确匹配。创建、改名和换父时在写入事务内校验唯一性。显式命名冲突时由调用方换名，自动来源从“标题 (2)”起顺延。不同父目录允许同名。历史同名项可以保持原名更新状态。[名称校验](../../plugins/personal/topic/names.ts)

拼接路径时使用目录返回的 `segment`，以处理重名、保留入口和转义字符。`stat` 查看目录项，跟随链接后查看目标。读取资源时，当前主父节点可见才会返回对应的 `move`。查看链接自身或虚拟文件只能得到该入口的关系。

## 读取和变更

1. 用 `ls`、`tree` 或 `find` 发现路径，或用 `rg` 搜索当前视图提供的文本。列表有 `next` 时继续翻页，即使这页没有命中。
2. 用 `read_node` 读取资源。长正文按 `nextOffset` 续读并携带 `expectedVersion`。资源正文首页可附[近期评论](comment.md#评论随正文返回)，虚拟摘要文件只呈现摘要。
3. 变更前核对目标和版本。例如 Weave 用参与归组的每个 Topic 的 `ref.uid` 和 `contentVersion` 提交 `group_topics`。路径、目录项和摘要预览只能帮助定位。实际写入仍由当前执行的工具校验权限与依赖。

通用路径解析、分页和版本语义见 [Resource FS](../plugin/resource.md#resource-fs)。验证用例见 [Personal 目录与可见性](../../tests/personal-node.test.ts)、[通用 FS](../../tests/resource-fs.test.ts) 和 [Weave 读取与归组](../../tests/weave.test.ts)。
