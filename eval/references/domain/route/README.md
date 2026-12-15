# Route · Input 去向

对照 [Route 契约](../../../../docs/personal/route.md)，先分清规则命中与 Agent 选择。`route.route` 只覆盖带 Session 的回执，不宜拿全部 Input 作分母。

1. 从 `route_input` 的调用和结果查看当时可见的候选范围、选择理由及实际落点。追踪后续改派，核对是否出现新信息。
2. `stopAfterRoute` 统计直接跟在成功路由结果后的无工具 stop 响应。沿父 entry 核对收尾内容与下一条 Input，确认是否承担了必要工作。
3. 比较同类输入的归属、改派和收尾开销。工具成功不能证明选对 Topic。
