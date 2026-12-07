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

Runtime MUST 只在 Supervisor 派发 `human`（`nextAgent: "human"`）或 Judge 裁决连续两次不合规时使用人工输入通道，MUST NOT 自行插入执行批准类问题；当 `autoPassHuman` 打开时，该通道 MUST 以默认假设自动作答，MUST NOT 中断运行等待真人。

#### Scenario: Judge 通过后不再自动索要执行批准

- **GIVEN** Judge 返回 `SATISFIED` 且带有非空 `reason`
- **WHEN** Supervisor 随后返回 `nextAgent: "done"`
- **THEN** Runtime 直接结束运行并写出 result
- **AND** 不调用 askHuman

#### Scenario: Orchestrator 主动提问

- **GIVEN** `autoPassHuman` 为 `false`
- **WHEN** Supervisor 返回 `nextAgent: "human"`
- **THEN** Runtime 把 `task` 原文交给交互 askHuman
- **AND** 把人的回答作为一条 Human 输出加入历史

#### Scenario: Judge 协议升级提问

- **GIVEN** `autoPassHuman` 为 `false`
- **WHEN** Judge 连续两次输出都不满足裁决协议
- **THEN** Runtime 用一个问题调用 askHuman，问题含编号选项与 `Default if blank`
- **AND** 把人的选择作为一条 Human 输出加入历史后继续调度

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

### Requirement: Judge 判定协议校验

Runtime MUST 只接受单个 JSON 对象形式的 Judge 裁决，并按决策表校验该决策的必填字段存在且非空：`SATISFIED` 需 `reason`；`NOT_SATISFIED` 需 `reason`、`modificationDirection`、`instructionToSupervisor`；`NEED_HUMAN` 需 `reason`、`question`、`options`、`defaultIfBlank`、`instructionToSupervisor`。不合规的裁决 MUST NOT 被视为通过，两次原始输出与协议错误 MUST 作为历史条目保留。

#### Scenario: 缺少 Reason 的 SATISFIED

- **WHEN** Judge 输出 `{"decision":"SATISFIED"}`
- **THEN** Runtime 判定不合规并记录指明缺失字段的协议错误
- **AND** 不把该输出当作通过

#### Scenario: 行格式裁决不再被接受

- **WHEN** Judge 输出首行 `SATISFIED` 加一行 `Reason: ...` 而不是 JSON 对象
- **THEN** Runtime 判定不合规
- **AND** 按非法输出进入加强重试

#### Scenario: 完整的 NEED_HUMAN

- **WHEN** Judge 输出 `decision` 为 `NEED_HUMAN` 且含 `reason`、`question`、`options`、`defaultIfBlank`、`instructionToSupervisor`
- **THEN** Runtime 接受该裁决
- **AND** 原样保留该输出供 Supervisor 转成人工问题

#### Scenario: 项目追加字段

- **GIVEN** `roles.judge.outputSchema` 追加了 `adoptedVersion`
- **WHEN** Judge 输出 `SATISFIED` 且带非空 `reason` 与 `adoptedVersion`
- **THEN** Runtime 接受该裁决
- **AND** 追加字段与内置必填字段由同一份合并后的 schema 校验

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

Runtime MUST 拒绝把离线、抽样或估算指标当作验收证据，且该校验 MUST 只在 Judge 输出被解析为 `SATISFIED` 时触发；Builder 与 Critic 的自由文本（含抽样错例归因）以及 `NOT_SATISFIED` / `NEED_HUMAN` 裁决 MUST NOT 触发该校验。

#### Scenario: 离线指标当作达标

- **WHEN** Judge 输出 `SATISFIED`，其理由用 `--no-api`、抽样或估算结果支持 `overall_metric >= 0.9` 这类阈值
- **THEN** Runtime 记录一条 `VALIDATION_BLOCKED` 反馈

#### Scenario: NOT_SATISFIED 提到同样的离线指标

- **WHEN** Judge 输出 `NOT_SATISFIED`，`reason` 指出目前只有离线或抽样指标
- **THEN** Runtime 不追加 `VALIDATION_BLOCKED`

#### Scenario: Critic 做抽样错例归因

- **WHEN** Critic 的自由文本报告全量 eval 数字并附带抽样错例归因
- **THEN** Runtime 不追加 `VALIDATION_BLOCKED`

#### Scenario: 明确要求真实运行

- **WHEN** Judge 输出 `SATISFIED`，其证据是真实 API 全量 eval 产生的指标文件或命令输出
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

### Requirement: Judge 非法裁决加强重试后升级 Human

Judge 输出不合规时 Runtime MUST 在同一 judge 会话内以最小重试提示再请求一次；仍不合规 MUST 通过人工通道把 result summary 交给 Human，由 Human 在 `SATISFIED`、`NOT_SATISFIED`、`NEED_HUMAN` 中选择裁决，MUST NOT 静默当作通过，也 MUST NOT 直接终止整次运行。Human 选定的裁决 MUST 作为最新 Judge 裁决交给 Supervisor 并标注来源为 Human。`autoPassHuman` 打开时该问题 MUST 以 `Default if blank`（`NOT_SATISFIED`）自动作答，且自动作答的结果 MUST NOT 被当作 `SATISFIED`。

#### Scenario: 重试后合规

- **WHEN** Judge 第一次输出不是 JSON，第二次输出合规的 `NOT_SATISFIED`
- **THEN** Runtime 采用第二次的裁决继续调度
- **AND** 重试提示只含上次非法输出、协议错误与裁决协议，不重复目标与历史

#### Scenario: 两次都不合规

- **WHEN** Judge 连续两次输出都不满足裁决协议
- **THEN** Runtime 通过 askHuman 提问，问题含 result summary，选项为 `SATISFIED`、`NOT_SATISFIED`、`NEED_HUMAN`，并给出 `Default if blank: 2. NOT_SATISFIED`
- **AND** 两条非法输出与协议错误都进入历史

#### Scenario: 自动通过不放松协议

- **GIVEN** `autoPassHuman` 为 `true`
- **WHEN** Judge 连续两次输出不合规
- **THEN** Runtime 以 `Default if blank` 自动作答并继续调度
- **AND** 会话日志标记该回答由 Runtime 自动给出，且不把它记为 `SATISFIED`

### Requirement: 只有 Judge 输出接受格式校验

Runtime MUST NOT 因格式不合规打回 Builder 或 Critic 的输出；`roles.builder.outputSchema` 与 `roles.critic.outputSchema` MUST 被忽略且 MUST NOT 使配置加载失败，忽略这件事 MUST 在会话日志中可见。

#### Scenario: Critic 输出自由文本

- **WHEN** Critic 返回不含任何 JSON 的分析文本
- **THEN** Runtime 把该输出原样加入历史
- **AND** 不追加任何格式类协议错误

#### Scenario: critic 声明 outputSchema

- **GIVEN** `agentroles.yaml` 的 `critic.outputSchema` 声明了必填字段
- **WHEN** Runtime 加载配置并派发 critic
- **THEN** 配置加载成功且派发时不下发该 schema
- **AND** 会话日志记录一条说明该 `outputSchema` 已被忽略的警告

#### Scenario: 缺上游产出仍被拦

- **GIVEN** `runtime.requireUpstreamOutput` 为 `true` 且本次运行还没有 Builder 输出
- **WHEN** Supervisor 派发 critic
- **THEN** Runtime 仍拒绝该派发并回填协议错误

### Requirement: Judge 结论可观察但不门禁结束

Runtime MUST 把解析出的 Judge 决策与必填字段记入会话日志，并 MUST NOT 因最近一次决策为 `NOT_SATISFIED` 而阻止 Supervisor 结束运行。

#### Scenario: 会话日志记录决策

- **WHEN** Judge 返回合规的 `NOT_SATISFIED`
- **THEN** 该条 trace 带上解析出的 decision
- **AND** 原始输出文本同时保留

#### Scenario: NOT_SATISFIED 后仍允许收尾

- **GIVEN** 最近一次 Judge 决策是 `NOT_SATISFIED`
- **WHEN** Supervisor 返回 `nextAgent: "done"`
- **THEN** Runtime 写出 result 并结束运行
- **AND** 不追加任何门禁类反馈
