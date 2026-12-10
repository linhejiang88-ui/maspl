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

### Requirement: 阻塞信号进入历史而非门禁

`CLARIFICATION_BLOCKED`、`PERMISSION_BLOCKED`、`NEED_HUMAN` MUST 以对应分类的历史条目进入共享历史（`blocked` / `interrupted` / `agent_output`），原始文本 MUST 原样保留在条目中，由 Orchestrator 决定是否转人工；Runtime MUST NOT 因内部规划状态阻止运行结束。

#### Scenario: Exec 报告权限阻塞

- **WHEN** Exec 输出包含 `PERMISSION_BLOCKED`
- **THEN** Runtime 记录该输出并把控制权交回 Orchestrator
- **AND** Orchestrator 后续 `NEXT_AGENT: human` 的问题会带上被阻塞动作与可选项

#### Scenario: backend 抛权限错误

- **WHEN** backend adapter 因权限或沙箱限制抛出错误
- **THEN** Runtime 归一化为 `PERMISSION_BLOCKED` 文本并以 `kind: "blocked"` 写入历史，而不是中断整次运行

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

### Requirement: 合规的 Judge 裁决不做二次规则验证

Runtime MUST 只校验 Judge 输出的协议格式（见"Judge 非法裁决加强重试后升级 Human"）。对于格式合规的裁决，Runtime MUST 采信，MUST NOT 再按关键词或正则检查其理由与证据（例如离线、抽样、估算指标）。证据标准由 `agentroles.yaml` 里 Judge 的 prompt 约定。

#### Scenario: SATISFIED 的理由含离线或估算措辞

- **WHEN** Judge 输出格式合规的 `SATISFIED`，其 `reason` 含 `--no-api`、抽样或估算等措辞
- **THEN** Runtime 采信该裁决，不向历史追加任何 Runtime 反馈

### Requirement: 结束与预算耗尽

返回 `done` 时 Runtime MUST 写出最终 result；步数用尽时 MUST 让 Orchestrator 产出强制收尾总结后再写 result。

#### Scenario: 正常结束

- **WHEN** Orchestrator 返回 `NEXT_AGENT: done`
- **THEN** result 文本等于该 `TASK` 内容
- **AND** 写入 `<workspace>/result.md` 与会话日志

#### Scenario: 步数用尽

- **WHEN** 达到 `maxTurns` 仍未收到 `done`
- **THEN** Runtime 以强制收尾提示再次调用 Orchestrator 并写出其输出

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

### Requirement: 随包角色配置描述直接执行

随包发布的角色配置（仓库根目录 `agentroles.yaml`、示例配置）MUST NOT 出现 `PLAN_ONLY` / `EXECUTE_APPROVED_PLAN` 模式指令，MUST 描述"直接执行、完成前给出真实验证证据"。仓库根目录的 `agentroles.yaml` 是默认角色配置的唯一来源。

#### Scenario: 根目录默认模板

- **WHEN** 读取仓库根目录的 `agentroles.yaml`
- **THEN** 内容不含 `PLAN_ONLY` 字样
- **AND** orchestrator prompt 仍保留向人确认范围与风险的指引

#### Scenario: CLI 不再生成角色配置

- **WHEN** 用户运行 `node dist/cli.js init-roles`
- **THEN** CLI 报未知命令并以非零状态退出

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
