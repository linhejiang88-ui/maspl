# Spec Delta

## MODIFIED Requirements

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

## ADDED Requirements

### Requirement: Judge 非法裁决加强重试后升级 Human

Judge 输出不合规时 Runtime MUST 在同一 judge 会话内以最小重试提示再请求一次；仍不合规 MUST 通过人工通道请 Human 选择下一步，MUST NOT 静默当作通过，也 MUST NOT 直接终止整次运行。`autoPassHuman` 打开时该问题 MUST 以 `Default if blank` 自动作答。

#### Scenario: 重试后合规

- **WHEN** Judge 第一次输出不是 JSON，第二次输出合规的 `NOT_SATISFIED`
- **THEN** Runtime 采用第二次的裁决继续调度
- **AND** 重试提示只含上次非法输出、协议错误与裁决协议，不重复目标与历史

#### Scenario: 两次都不合规

- **WHEN** Judge 连续两次输出都不满足裁决协议
- **THEN** Runtime 通过 askHuman 提问，选项含"再派一次 Judge"、"让 Supervisor 依现有产出继续"、"以当前状态收尾"，并给出 `Default if blank`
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
