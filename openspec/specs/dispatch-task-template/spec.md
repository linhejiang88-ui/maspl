# dispatch-task-template Specification

## Purpose
定义 Runtime 组装给 Orchestrator 与各 Agent 的提示词内容边界，即"最小 task"形式：只提供决策所需事实与返回协议，不内嵌角色教程或模式说明。

## Requirements

### Requirement: 最小调度提示

Runtime 发给 Supervisor 的调度提示 MUST 只包含步数、用户目标、当前工作目录、MASPL workspace、最近一次已解析的 Judge 结论（仅当本次运行已产生合规裁决）、已有 Agent 输出与返回协议。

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

### Requirement: 调度提示规模上限

调度提示的固定模板部分 MUST 不超过 20 行（不含渲染出的目标、历史输出与最近一次 Judge 结论行），防止长指引重新积累。

#### Scenario: 空历史时的模板体积

- **WHEN** 以空历史组装调度提示
- **THEN** 该提示的行数不超过 20 行

#### Scenario: Judge 结论行不计入固定模板

- **GIVEN** 本次运行已有一次合规 Judge 裁决
- **WHEN** 以空历史组装调度提示
- **THEN** 去掉目标、历史与该结论行后的固定模板部分仍不超过 20 行

### Requirement: Agent 任务信封

Runtime 发给 builder / critic / judge 的任务 MUST 由目标、当前工作目录、workspace、Supervisor 的任务原文与已有 Agent 输出组成；只有 judge 任务额外注入裁决协议，且注入内容 MUST 来自内置决策表与 `roles.judge.outputSchema` 合并后的同一份 schema。

#### Scenario: Exec 任务原文透传

- **WHEN** Supervisor 派发 `task: 把 README 的运行示例改成 npm`
- **THEN** Builder 收到的提示包含该任务原文且未被追加模式说明

#### Scenario: Critic 任务不含格式协议

- **WHEN** Runtime 派发 critic 任务
- **THEN** 提示不包含 JSON Schema 或必填字段清单
- **AND** Critic 的行为要求只来自 `roles.critic.prompt`

#### Scenario: Judge 返回协议注入

- **WHEN** Runtime 派发 judge 任务
- **THEN** 提示包含 `SATISFIED` / `NOT_SATISFIED` / `NEED_HUMAN` 及其字段要求

#### Scenario: 合并后的协议含项目字段

- **GIVEN** `roles.judge.outputSchema` 追加了 `adoptedVersion`
- **WHEN** Runtime 派发 judge 任务
- **THEN** 注入的协议中出现 `adoptedVersion`
- **AND** 下发给 backend 的结构化输出 schema 与注入协议来自同一份合并结果

### Requirement: 移除按模式追加的长段落

Runtime MUST NOT 再按任务模式向 exec 追加 PLAN_ONLY 协议段落，也 MUST NOT 向 review 追加自由风格指引段落；此类要求归角色 prompt 所有。

#### Scenario: Review 任务只有一份行为指引

- **WHEN** Runtime 派发 review 任务
- **THEN** 提示中关于 Review 行为风格的说明只来自 `roles.review.prompt`
- **AND** 任务信封不重复追加 Review 指引

### Requirement: 历史输出渲染

Runtime MUST 按顺序渲染历史条目，每条包含序号、角色名、当次任务与输出；无输出 MUST 显示为占位文本而非省略。

#### Scenario: 空历史

- **WHEN** 尚无任何 Agent 输出
- **THEN** 历史段落渲染为 `(none)`

#### Scenario: 输出缺失

- **WHEN** 某条 Agent 输出为 `undefined`
- **THEN** 该条目的 Output 段渲染为 `(no output)`

### Requirement: 非法 dispatch 重试提示最小化

重试提示 MUST 只包含上一次的非法输出与要求格式，MUST NOT 重复完整调度上下文。

#### Scenario: 重试提示内容

- **WHEN** Orchestrator 的 dispatch 无法解析
- **THEN** 重试提示包含 `Previous output:` 与该非法输出
- **AND** 不包含目标与历史输出段落

### Requirement: 非法 Judge 裁决重试提示最小化

Judge 的重试提示 MUST 只包含上一次的非法输出、协议错误与裁决协议，MUST NOT 重复目标、历史输出或角色 prompt。

#### Scenario: Judge 重试提示内容

- **WHEN** Judge 输出无法解析为合规裁决
- **THEN** 重试提示包含上次输出与该协议错误
- **AND** 不包含目标与历史输出段落

### Requirement: 协议升级问题的格式

Runtime 因 Judge 连续两次不合规而向 Human 提问时，问题文本 MUST 含编号选项与 `Default if blank`，使 `autoPassHuman` 能在无人值守时自动作答。

#### Scenario: 升级问题可自动作答

- **GIVEN** `autoPassHuman` 为 `true`
- **WHEN** Runtime 组装该升级问题
- **THEN** 问题文本含至少两个编号选项与 `Default if blank`
- **AND** 自动作答的结果以 `AUTO-PASS` 开头
