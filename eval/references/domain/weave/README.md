# Weave · Topic 调整

按 [Weave 契约](../../../../docs/personal/weave.md)核对当时读到的材料、原父级和目标父级。`decisions` 按成功回执中的 Topic 计数，一次工具可涉及多个 Topic。分开看 `keep` 与迁移、提升、分组、解散，保留原结构也可能是合理结果。

排查 `tree_nodes` 翻页时，只有同一 Session 先前返回的 `next` 与本次 `after` 一致且有效深度发生变化，才把游标拒绝归为 `cursorDepthChanged`。其余 `invalidCursor` 需检查查询范围、状态变化及是否重新开始遍历。
