# Spec Delta

## MODIFIED Requirements

### Requirement: 历史输出渲染

Runtime MUST 按顺序渲染历史条目，每条 MUST 包含序号、角色名、当次任务与输出；无输出 MUST 显示为占位文本而非省略。`manifest` 模式的索引行 MUST 额外包含 `kind` 与 `status`；`full` 模式不显示它们，以保持文本逐字不变。

渲染 MUST 支持两种模式，由 `runtime.contextMode` 选择：

- `full`（缺省）：每条渲染完整输出，文本与引入本模式之前逐字一致。
- `manifest`：最近 K 条（`runtime.manifestRecentK`，缺省 3）与未闭合条目渲染完整输出；其余条目 MUST 只渲染一行索引，包含序号、角色名、`kind`、`status`、单行摘要与该条目产出文件的绝对路径。

`manifest` 模式的历史段落 MUST 以一句约束开头，说明全文只覆盖最近条目与未闭合条目、索引条目需要读取文件、且 MUST NOT 依据摘要推测未读内容。强制收尾提示 MUST 固定使用 `full` 模式，不受 `contextMode` 影响。

#### Scenario: 空历史

- **WHEN** 尚无任何 Agent 输出
- **THEN** 历史段落渲染为 `(none)`
- **AND** 两种模式下的渲染结果一致

#### Scenario: 输出缺失

- **WHEN** 某条 Agent 输出为 `undefined`
- **THEN** 该条目的 Output 段渲染为 `(no output)`

#### Scenario: full 模式逐字不变

- **GIVEN** `contextMode` 为 `full`
- **WHEN** Runtime 组装任意一步的调度提示或 Agent 任务
- **THEN** 历史段落与引入本模式之前的输出完全一致

#### Scenario: manifest 模式索引条目

- **GIVEN** `contextMode` 为 `manifest` 且 `manifestRecentK` 为 3，历史有 5 条已完成条目
- **WHEN** Runtime 组装下一步的上下文
- **THEN** 最近 3 条渲染完整输出
- **AND** 更早的 2 条各渲染一行，含摘要与产出文件绝对路径
- **AND** 段落开头含读取约束说明

#### Scenario: manifest 模式未闭合条目始终展开

- **GIVEN** `contextMode` 为 `manifest`，第 2 条是 `blocked` 且其后没有同角色 `completed` 产出
- **WHEN** Runtime 组装第 9 步的上下文
- **THEN** 第 2 条仍渲染完整输出，不因超出最近 K 条而收进索引

#### Scenario: 强制收尾固定 full

- **GIVEN** `contextMode` 为 `manifest` 且预算耗尽
- **WHEN** Runtime 组装强制收尾提示
- **THEN** 历史段落使用 `full` 模式渲染

### Requirement: 最小调度提示

Runtime 发给 Supervisor 的调度提示 MUST 只包含步数、用户目标、当前工作目录、MASPL workspace、最近一次已解析的 Judge 结论（仅当本次运行已产生合规裁决）、已有 Agent 输出（按 `contextMode` 渲染）与返回协议。

#### Scenario: 第一步调度提示

- **WHEN** Runtime 组装 step 1 的调度提示
- **THEN** 文本包含 `Goal:`、`Current working directory:`、`MASPL workspace:`、`Agent outputs so far:`
- **AND** 文本包含 `nextAgent` 的取值 builder / critic / judge / human / done

#### Scenario: 不再内嵌规划指引

- **WHEN** Runtime 组装任意一步的调度提示
- **THEN** 文本不含 `Planning gate` 与 `Blocking gates` 段落
- **AND** 不含关于 PLAN_ONLY、执行批准、Critic 权限的示例性说明

#### Scenario: 已有裁决时结论前置

- **GIVEN** 本次运行已有一次合规的 `NOT_SATISFIED` 裁决
- **WHEN** Runtime 组装下一步的调度提示
- **THEN** 文本在 `Agent outputs so far:` 之前给出该 decision 及其 `modificationDirection` 与 `instructionToSupervisor`

#### Scenario: 尚无裁决时不占行

- **WHEN** 本次运行还没有任何合规 Judge 裁决
- **THEN** 调度提示不包含 Judge 结论行
