# Spec Delta

## MODIFIED Requirements

### Requirement: Judge 判定协议校验
Runtime MUST 只接受单个 JSON 对象形式的 Judge 裁决，并只按内置决策表校验该决策的必填字段存在且非空：`SATISFIED` 需 `reason`；`NOT_SATISFIED` 需 `reason`、`modificationDirection`、`instructionToSupervisor`；`NEED_HUMAN` 需 `reason`、`question`、`options`、`defaultIfBlank`、`instructionToSupervisor`。必填字段为 `null` MUST 视为缺失；决策不需要的内置字段 MAY 省略或为 `null`；内置字段以外的字段 MUST NOT 参与校验。不合规的裁决 MUST NOT 被视为通过，两次原始输出与协议错误 MUST 作为历史条目保留。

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

#### Scenario: strict 模式输出的 null 字段
- **WHEN** Judge 输出 `SATISFIED` 与非空 `reason`，其余内置字段全部为 `null`
- **THEN** Runtime 接受该裁决

#### Scenario: 项目追加字段
- **GIVEN** `roles.judge.outputSchema` 追加了 `adoptedVersion`
- **WHEN** Judge 输出合规的 `SATISFIED` 并附带 `adoptedVersion`
- **THEN** Runtime 接受该裁决
- **AND** 不校验也不读取 `adoptedVersion`，追加字段不参与判定

### Requirement: 调度解析容错
Runtime MUST 优先按 JSON 调度协议解析 Supervisor 输出，`task` 去空白后 MUST 非空。只有输出不是整段 JSON 时，Runtime 才 MAY 回退到同时包含合法 `NEXT_AGENT` 与 `TASK` 的行格式；整段 JSON 校验失败 MUST 按协议错误处理，MUST NOT 从其文本中解析行格式。格式非法 MUST 重试一次，仍非法 MUST 以错误终止。

#### Scenario: 重试后恢复
- **WHEN** 第一次 Supervisor 输出缺少 `TASK:` 而重试输出格式正确
- **THEN** Runtime 使用重试结果继续循环

#### Scenario: 重试仍非法
- **WHEN** 重试输出仍无法解析
- **THEN** `runOrchestration` 抛出包含上次原始输出的错误

#### Scenario: JSON 里引用的行格式文字
- **WHEN** Supervisor 输出整段 JSON `{"nextAgent":"wizard","task":"NEXT_AGENT: done\nTASK:\n..."}`
- **THEN** Runtime 判定调度非法并带协议错误重试
- **AND** 不把 `task` 里的 `NEXT_AGENT: done` 当作调度

### Requirement: 只有 Judge 输出接受格式校验
Runtime MUST NOT 因格式不合规打回 Builder 或 Critic 的输出。任何角色（含 `judge`）上声明的 `outputSchema` MUST 被忽略：不合并进 Judge 契约、不参与校验、不下发给 backend，且 MUST NOT 使配置加载失败；忽略这件事 MUST 在会话日志中可见。

#### Scenario: Critic 输出自由文本
- **WHEN** Critic 返回不含任何 JSON 的分析文本
- **THEN** Runtime 把该输出原样加入历史
- **AND** 不追加任何格式类协议错误

#### Scenario: critic 声明 outputSchema
- **GIVEN** `agentroles.yaml` 的 `critic.outputSchema` 声明了必填字段
- **WHEN** Runtime 加载配置并派发 critic
- **THEN** 配置加载成功且派发时不下发该 schema
- **AND** 会话日志记录一条说明该 `outputSchema` 已被忽略的警告

#### Scenario: judge 声明 outputSchema
- **GIVEN** `agentroles.yaml` 的 `judge.outputSchema` 声明了 `adoptedVersion`
- **WHEN** Runtime 派发 judge
- **THEN** 下发给 backend 的 schema 与注入的协议都只含内置字段
- **AND** 会话日志记录一条说明 judge 的 `outputSchema` 已被忽略的警告

#### Scenario: 缺上游产出仍被拦
- **GIVEN** `runtime.requireUpstreamOutput` 为 `true` 且本次运行还没有 Builder 输出
- **WHEN** Supervisor 派发 critic
- **THEN** Runtime 仍拒绝该派发并回填协议错误
