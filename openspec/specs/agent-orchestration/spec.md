# agent-orchestration Specification

## Purpose
定义 MASPL Runtime 四角色调度循环的可观察行为：如何解析 Orchestrator 的调度、何时向人提问、如何校验 Judge 判定、以及一次运行如何结束。

## Requirements

### Requirement: 调度不含规划门禁

Runtime MUST 按 Orchestrator 返回的 `NEXT_AGENT` 与 `TASK` 原样派发任务，MUST NOT 从任务文本推断或强制任何规划模式。

#### Scenario: Exec 直接执行实现任务

- **GIVEN** 本次运行还没有任何计划产物
- **WHEN** Orchestrator 返回 `NEXT_AGENT: exec` 且 `TASK` 为具体实现指令
- **THEN** Runtime 立即调用 Exec
- **AND** 不要求先经过 plan 审查或人工执行批准

#### Scenario: 历史模式关键字不再有特殊含义

- **WHEN** Orchestrator 返回的 `TASK` 以 `PLAN_ONLY` 或 `EXECUTE_APPROVED_PLAN` 字样开头
- **THEN** Runtime 仍把它当作普通任务文本转发给目标 Agent
- **AND** 不产生任何 "Runtime blocked" 门禁消息

### Requirement: 人工交互只由 Orchestrator 触发

Runtime MUST 只在 `NEXT_AGENT: human` 时调用 askHuman，MUST NOT 自行插入执行批准类问题。

#### Scenario: Judge 通过后不再自动索要执行批准

- **GIVEN** Judge 返回 `SATISFIED` 且带有非空 `Reason`
- **WHEN** Orchestrator 随后返回 `NEXT_AGENT: done`
- **THEN** Runtime 直接结束运行并写出 result
- **AND** 不调用 askHuman

#### Scenario: Orchestrator 主动提问

- **WHEN** Orchestrator 返回 `NEXT_AGENT: human`
- **THEN** Runtime 把 `TASK` 原文交给 askHuman
- **AND** 把人的回答作为一条 Human 输出加入历史

### Requirement: Judge 判定协议校验

Runtime MUST 校验 Judge 首行决策及其必填字段；不合规的判定 MUST NOT 被视为通过，并 MUST 作为一条 Runtime 反馈进入历史。

#### Scenario: 缺少 Reason 的 SATISFIED

- **WHEN** Judge 输出只有单词 `SATISFIED`
- **THEN** Runtime 记录一条指明缺失字段的 Runtime 消息
- **AND** 把控制权交回 Orchestrator 以便重新调度 Judge

#### Scenario: 完整的 NEED_HUMAN

- **WHEN** Judge 输出 `NEED_HUMAN` 且包含 `Reason`、`Question`、`Options`、`Default if blank`
- **THEN** Runtime 原样保留该输出供 Orchestrator 转成人工问题

### Requirement: 阻塞信号进入历史而非门禁

`CLARIFICATION_BLOCKED`、`PERMISSION_BLOCKED`、`NEED_HUMAN` MUST 作为普通 Agent 输出进入历史，由 Orchestrator 决定是否转人工；Runtime MUST NOT 因内部规划状态阻止运行结束。

#### Scenario: Exec 报告权限阻塞

- **WHEN** Exec 输出包含 `PERMISSION_BLOCKED`
- **THEN** Runtime 记录该输出并把控制权交回 Orchestrator
- **AND** Orchestrator 后续 `NEXT_AGENT: human` 的问题会带上被阻塞动作与可选项

#### Scenario: backend 抛权限错误

- **WHEN** backend adapter 因权限或沙箱限制抛出错误
- **THEN** Runtime 归一化为 `PERMISSION_BLOCKED` 文本输出而不是中断整次运行

### Requirement: 调度解析容错

Runtime MUST 只在 dispatch 同时包含合法 `NEXT_AGENT` 与 `TASK` 时接受结果；格式非法 MUST 重试一次，仍非法 MUST 以错误终止。

#### Scenario: 重试后恢复

- **WHEN** 第一次 Orchestrator 输出缺少 `TASK:` 而重试输出格式正确
- **THEN** Runtime 使用重试结果继续循环

#### Scenario: 重试仍非法

- **WHEN** 重试输出仍无法解析
- **THEN** `runOrchestration` 抛出包含上次原始输出的错误

### Requirement: 验收证据校验与规划模式解耦

Runtime MUST 继续拒绝把离线、抽样或估算指标当作验收证据，且该校验 MUST NOT 依赖任务是否处于某种规划模式。

#### Scenario: 离线指标当作达标

- **WHEN** Review 或 Judge 用 `--no-api`、抽样或估算结果支持 `overall_metric >= 0.9` 这类阈值
- **THEN** Runtime 记录一条 `VALIDATION_BLOCKED` 反馈

#### Scenario: 明确要求真实运行

- **WHEN** Agent 输出指出必须运行真实 API 全量 eval 才能验收
- **THEN** Runtime 不追加 `VALIDATION_BLOCKED`

### Requirement: 结束与预算耗尽

返回 `done` 时 Runtime MUST 写出最终 result；步数用尽时 MUST 让 Orchestrator 产出强制收尾总结后再写 result。

#### Scenario: 正常结束

- **WHEN** Orchestrator 返回 `NEXT_AGENT: done`
- **THEN** result 文本等于该 `TASK` 内容
- **AND** 写入 `<workspace>/result.md` 与会话日志

#### Scenario: 步数用尽

- **WHEN** 达到 `maxTurns` 仍未收到 `done`
- **THEN** Runtime 以强制收尾提示再次调用 Orchestrator 并写出其输出

### Requirement: 默认角色配置描述直接执行

随包发布的角色配置（`init-roles` 产物、`agentroles.yaml`、示例配置）MUST NOT 出现 `PLAN_ONLY` / `EXECUTE_APPROVED_PLAN` 模式指令，MUST 描述"直接执行、完成前给出真实验证证据"。

#### Scenario: init-roles 输出

- **WHEN** 用户运行 `node dist/cli.js init-roles`
- **THEN** 生成的 `agentroles.yaml` 不含 `PLAN_ONLY` 字样
- **AND** orchestrator prompt 仍保留向人确认范围与风险的指引
