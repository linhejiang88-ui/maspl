# Spec Delta

## ADDED Requirements

### Requirement: 历史条目带分类与状态

Runtime MUST 为每条写入共享历史的条目记录 `kind` 与 `status`。`kind` MUST 取以下之一：`agent_output`（builder / critic / judge 的正常产出）、`judge_retry`（Judge 协议不合规后的重试输出）、`human_answer`（Supervisor 派发 human 的回答，或 Judge 升级人工的回答）、`runtime_block`（上游缺失拦截、Judge 协议失败反馈）、`blocked`（权限或沙箱阻塞）、`interrupted`（轮数上限中断）。`status` MUST 取 `completed` 或 `failed`。

所有历史写入 MUST 经同一处记录函数完成，MUST NOT 由各调用点自行构造条目。中断与权限阻塞 MUST 分别记为 `interrupted` 与 `blocked`，MUST NOT 都记为同一个值。会话日志的 handoff 状态 MUST 由该条目派生，MUST NOT 另存一份独立的局部状态。

#### Scenario: 权限阻塞的 Builder

- **WHEN** Builder 因沙箱拒绝写入抛错
- **THEN** 写入历史的条目 `kind` 为 `blocked`、`status` 为 `failed`
- **AND** 会话日志中该 handoff 的 result 与条目状态一致

#### Scenario: 轮数上限中断

- **WHEN** Builder 抛出 `AgentInterruptedError`
- **THEN** 写入历史的条目 `kind` 为 `interrupted`、`status` 为 `failed`
- **AND** 该条目与 `blocked` 条目在账本中可区分，无需读取 output 文本

#### Scenario: Judge 重试保留两次输出

- **WHEN** Judge 首次输出不合规并重试
- **THEN** 历史中有两条条目，`kind` 分别为 `agent_output` 与 `judge_retry`
- **AND** 首次输出不被覆盖

### Requirement: 未闭合条目判定

Runtime MUST 以确定性规则判定哪些历史条目在渲染时展开全文，MUST NOT 调用模型生成摘要。展开集合 MUST 由三部分组成：最近 K 条条目、最新一条合规 Judge 裁决对应的条目、以及其后没有同角色 `completed` 产出的 `blocked` / `interrupted` 条目。

#### Scenario: 阻塞后未重派

- **GIVEN** Builder 被权限阻塞且此后没有成功的 Builder 产出
- **WHEN** Runtime 组装下一步的上下文
- **THEN** 该阻塞条目展开全文
- **AND** 阻塞原因对 Supervisor 可见

#### Scenario: 阻塞后重派成功

- **GIVEN** Builder 先被权限阻塞，随后同一角色成功产出
- **WHEN** Runtime 组装下一步的上下文
- **THEN** 旧的阻塞条目不再展开全文
- **AND** 只在清单中保留一行索引

### Requirement: 上游产出的有效性判定

`runtime.requireUpstreamOutput` 为 `true` 时，Runtime MUST 只把 `status === "completed"` 的条目视为有效上游产出。被阻塞或被中断的 Builder 产出 MUST NOT 使 Critic 或 Judge 的派发通过前置校验。

#### Scenario: 被阻塞的 Builder 不算上游

- **GIVEN** `requireUpstreamOutput` 为 `true` 且本次运行只有一条被阻塞的 Builder 条目
- **WHEN** Supervisor 派发 critic
- **THEN** Runtime 拒绝该派发并回填缺失上游的反馈
- **AND** 不调用 Critic

#### Scenario: 完成的 Builder 算上游

- **GIVEN** `requireUpstreamOutput` 为 `true` 且本次运行有一条 `status` 为 `completed` 的 Builder 条目
- **WHEN** Supervisor 派发 critic
- **THEN** Runtime 正常派发

## MODIFIED Requirements

### Requirement: 阻塞信号进入历史而非门禁

`CLARIFICATION_BLOCKED`、`PERMISSION_BLOCKED`、`NEED_HUMAN` MUST 以对应分类的历史条目进入共享历史（`blocked` / `interrupted` / `agent_output`），原始文本 MUST 原样保留在条目中，由 Orchestrator 决定是否转人工；Runtime MUST NOT 因内部规划状态阻止运行结束。

#### Scenario: Exec 报告权限阻塞

- **WHEN** Exec 输出包含 `PERMISSION_BLOCKED`
- **THEN** Runtime 记录该输出并把控制权交回 Orchestrator
- **AND** Orchestrator 后续 `NEXT_AGENT: human` 的问题会带上被阻塞动作与可选项

#### Scenario: backend 抛权限错误

- **WHEN** backend adapter 因权限或沙箱限制抛出错误
- **THEN** Runtime 归一化为 `PERMISSION_BLOCKED` 文本并以 `kind: "blocked"` 写入历史，而不是中断整次运行
