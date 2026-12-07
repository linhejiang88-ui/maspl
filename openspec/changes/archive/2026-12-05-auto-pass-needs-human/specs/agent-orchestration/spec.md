# Spec Delta

## MODIFIED Requirements

### Requirement: 人工交互只由 Orchestrator 触发

Runtime MUST 只在 `NEXT_AGENT: human` 时使用人工输入通道，MUST NOT 自行插入执行批准类问题；当 `autoPassHuman` 打开时，该通道 MUST 以默认假设自动作答，MUST NOT 中断运行等待真人。

#### Scenario: Judge 通过后不再自动索要执行批准

- **GIVEN** Judge 返回 `SATISFIED` 且带有非空 `Reason`
- **WHEN** Orchestrator 随后返回 `NEXT_AGENT: done`
- **THEN** Runtime 直接结束运行并写出 result
- **AND** 不调用 askHuman

#### Scenario: Orchestrator 主动提问

- **GIVEN** `autoPassHuman` 为 `false`
- **WHEN** Orchestrator 返回 `NEXT_AGENT: human`
- **THEN** Runtime 把 `TASK` 原文交给交互 askHuman
- **AND** 把人的回答作为一条 Human 输出加入历史

## ADDED Requirements

### Requirement: NEED_HUMAN 自动通过

`autoPassHuman` 打开时 Runtime MUST NOT 弹出人工输入提示，并 MUST 在 Agent 历史与 session log 中标记该回答由 Runtime 自动给出。默认假设 MUST 按 `Default if blank`、第一个编号选项、固定"按当前计划继续"假设的顺序选取。

#### Scenario: 带 Default if blank 的 NEED_HUMAN

- **GIVEN** 本次运行以 `--auto-pass-human` 启动
- **WHEN** Orchestrator 返回 `NEXT_AGENT: human` 且 `TASK` 含 `Default if blank: Require the real API full eval.`
- **THEN** Runtime 以 `AUTO-PASS: Require the real API full eval.` 作为 Human 输出继续下一轮调度
- **AND** 不调用任何交互式终端提示

#### Scenario: 缺少 Default if blank

- **WHEN** human 问题只有编号选项而没有默认假设
- **THEN** Runtime 用第一个选项自动作答
- **AND** 回答仍以 `AUTO-PASS` 开头，session log 的 Human trace 带 `autoPass` 标记

#### Scenario: 自动通过不放松 Judge 协议

- **WHEN** Judge 输出 `NEED_HUMAN` 但缺少 `Options` 或 `Default if blank`
- **THEN** Runtime 仍记录协议不合规的 Runtime 反馈
- **AND** 不因自动通过把该判定当作通过

### Requirement: 自动通过开关的来源与优先级

`autoPassHuman` MUST 可由 `--auto-pass-human` 与 `agentroles.yaml` 的 `runtime.autoPassHuman` 设置，CLI MUST 覆盖配置文件，缺省值 MUST 为 `false`。

#### Scenario: 命令行覆盖配置

- **GIVEN** `agentroles.yaml` 中 `runtime.autoPassHuman: false`
- **WHEN** 运行 `maspl run --auto-pass-human`
- **THEN** 本次运行自动通过人工问题
- **AND** Runtime 事件记录 `autoPassHuman: true`

#### Scenario: 默认保持中断式人工确认

- **GIVEN** 配置与命令行都没有给出 `autoPassHuman`
- **WHEN** Orchestrator 返回 `NEXT_AGENT: human`
- **THEN** Runtime 打开交互提示等待真人回答
