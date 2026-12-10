# Spec Delta

## MODIFIED Requirements

### Requirement: Agent 任务信封
Runtime 发给 builder / critic / judge 的任务 MUST 由目标、当前工作目录、workspace、Supervisor 的任务原文与已有 Agent 输出组成；只有 judge 任务额外注入裁决协议，且注入内容 MUST 只来自内置决策表，与下发给 backend 的 schema 是同一份。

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
- **GIVEN** `roles.judge.outputSchema` 声明了 `adoptedVersion`
- **WHEN** Runtime 派发 judge 任务
- **THEN** 注入的协议中不出现 `adoptedVersion`，项目字段不进入协议
- **AND** 下发给 backend 的结构化输出 schema 只包含内置决策表字段
