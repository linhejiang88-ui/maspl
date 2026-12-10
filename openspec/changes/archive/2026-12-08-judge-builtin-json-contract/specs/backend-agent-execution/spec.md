# Spec Delta

## ADDED Requirements

### Requirement: Codex 结构化输出满足 strict 模式
Codex backend 下发 `outputSchema` 前 MUST 把它转成 OpenAI Structured Outputs strict 模式接受的形式：根节点 MUST 为 object；每个 object MUST 把全部属性列入 `required` 并设 `additionalProperties: false`；原本可选的属性 MUST 改为可为 `null`。根节点不是 object 时 MUST 抛出可读错误。转换 MUST NOT 修改 Runtime 用于校验的原 schema。

#### Scenario: 可选字段变为可空
- **GIVEN** Runtime 为 judge 下发的 schema 中 `modificationDirection` 是可选属性
- **WHEN** Codex backend 发起该轮 turn
- **THEN** 传给 SDK 的 `outputSchema` 中 `modificationDirection` 列在 `required` 里且类型为 `["string","null"]`
- **AND** 该 object 的 `additionalProperties` 为 `false`

#### Scenario: 已满足 strict 的 schema
- **WHEN** Codex backend 下发调度 schema
- **THEN** 除去 `$schema` 外内容不变
