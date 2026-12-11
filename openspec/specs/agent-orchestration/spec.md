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

Runtime MUST 只在 Supervisor 派发 `human`（`nextAgent: "human"`）或 Judge 裁决连续两次不合规时**自主发起**人工提问，MUST NOT 自行插入执行批准类问题；当 `autoPassHuman` 打开时，该通道 MUST 以默认假设自动作答，MUST NOT 中断运行等待真人。

本约束限定的是"Runtime 主动提问"，MUST NOT 被扩展到**人主动发起**的输入：用户经命令循环下达的纠偏指示、以及启动时对"恢复还是新开"的选择，都不是 Runtime 发起的问题，不受本条限制。二者仍 MUST 走同一条上下文通道（见 interactive-shell），且 MUST NOT 被当成规划门禁。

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

#### Scenario: 用户主动纠偏不算 Runtime 提问

- **GIVEN** 运行停在第 12 步
- **WHEN** 用户下达一条纠偏指示
- **THEN** 该指示作为人工回答条目进入账本
- **AND** 不被判定为违反"人工交互只由 Orchestrator 触发"

#### Scenario: 启动时的恢复选择不算 Runtime 提问

- **GIVEN** 同一 task 下存在非终结 run
- **WHEN** 启动时向用户询问"恢复还是新开"
- **THEN** 该询问属于启动参数确认，不是执行中的审批门禁
- **AND** 不改变编排对调度的处置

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

Runtime MUST 优先按 JSON 调度协议解析 Supervisor 输出，`task` 去空白后 MUST 非空。只有输出不是整段 JSON 时，Runtime 才 MAY 回退到同时包含合法 `NEXT_AGENT` 与 `TASK` 的行格式；整段 JSON 校验失败 MUST 按协议错误处理，MUST NOT 从其文本中解析行格式。格式非法 MUST 重试一次。

重试仍非法时 Runtime MUST NOT 抛出终止整次运行：MUST 把协议错误写入状态账本的停止原因，人在场时在步边界交还控制权，无人值守时把该协议错误作为一条 Runtime 阻塞类历史条目交回 Orchestrator 继续下一轮。原始非法输出 MUST 保留在账本中。

#### Scenario: 重试后恢复

- **WHEN** 第一次 Supervisor 输出缺少 `TASK:` 而重试输出格式正确
- **THEN** Runtime 使用重试结果继续循环

#### Scenario: 重试仍非法

- **GIVEN** 人在场
- **WHEN** 重试输出仍无法解析
- **THEN** 运行停在当前步，停止原因为调度协议失败，上次原始输出与协议错误都可查看
- **AND** 进程不退出、账本不丢失、`runOrchestration` 不再抛出该错误

#### Scenario: 无人值守时重试仍非法

- **GIVEN** 开启无人值守
- **WHEN** 重试输出仍无法解析
- **THEN** 该协议错误以 Runtime 阻塞类条目进入历史
- **AND** 下一步的调度 prompt 中包含这条反馈，循环继续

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

返回 `done` 时 Runtime MUST 写出最终 result。

预算耗尽 MUST NOT 被 Runtime 自行当作"该收尾了"：它是一次还可以继续的停止。是否立刻收尾由运行模式与用户下令决定（见 interactive-shell）。一旦决定收尾（无人值守的预算耗尽、用户下令停止），Runtime MUST 先让 Orchestrator 产出强制收尾总结再写 result。

退出原因 MUST 写入状态账本，取值至少覆盖：正常完成、预算耗尽、收到停止命令、信号中断、致命错误、后端不可用。停止原因与退出原因是两件事且互斥：前者描述"进程还活着、停在这里、可下令继续"，后者描述"进程已结束"。运行是否终结 MUST 由退出原因派生——只有正常完成与人下令停止算终结，其余原因都仍可续跑。

预算 MUST 以账本中的已用步数为准，跨进程恢复时继续累计，MUST NOT 因恢复而重置。

预算耗尽后的强制收尾是**最不允许失败的一步**：此时前若干步的工作已经完成，收尾调用一旦抛出而无人兜底，整次运行将没有 result，已完成的部分对外完全不可见。收尾调用 MUST NOT 参与退避重试（预算已尽），失败时 MUST 改用从历史账本确定性生成的摘要写出 result，并按状态机记录停止原因或退出原因（二者不同时出现）。

#### Scenario: 正常结束

- **WHEN** Orchestrator 返回 `NEXT_AGENT: done`
- **THEN** result 文本等于该 `TASK` 内容
- **AND** 写入 `<workspace>/result.md` 与会话日志
- **AND** 状态账本记录退出原因为正常完成

#### Scenario: 步数用尽

- **GIVEN** 无人值守运行
- **WHEN** 达到 `maxTurns` 仍未收到 `done`
- **THEN** Runtime 以强制收尾提示再次调用 Orchestrator 并写出其输出
- **AND** 状态账本记录退出原因为预算耗尽，且该原因不算终结

#### Scenario: 交互模式步数用尽不自动收尾

- **GIVEN** 人在场
- **WHEN** 达到 `maxTurns` 仍未收到 `done`
- **THEN** Runtime 停在步边界、不写 result、不写退出原因
- **AND** 等待用户延长预算或下令收尾

#### Scenario: 收尾调用失败仍有 result

- **GIVEN** 已决定收尾且历史账本中已有 Builder 产出
- **WHEN** 强制收尾调用抛出后端错误
- **THEN** Runtime 不调用模型、不重试，改以账本内容生成确定性摘要写入 `result.md`
- **AND** 按状态机记录停止原因或退出原因，该 run 可被发现并续跑
- **AND** 运行不因该错误而丢失 result 文件

#### Scenario: 停止不是退出

- **WHEN** 运行因瞬时错误停在某一步
- **THEN** 账本中有停止原因但没有退出原因
- **AND** 该 run 仍可被发现并继续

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

### Requirement: 循环在步边界交还控制权

调度循环 MUST 以步为边界向调用方交付控制权，使交互层可以在两步之间暂停、下达命令或结束运行。步边界以外的执行（尤其是 Agent 单次调用进行中）MUST NOT 被承诺为可暂停。

**每一条退出都 MUST 经过同一个交付点**，共四处：正常收尾的提前结束、人工派发的继续、上游缺失拦截的继续、以及**循环结束后进入强制收尾之前**。前三处是迭代出口，第四处不是——它是 `for` 循环自然走完、直接掉进收尾调用（`loop.ts:160-167`）的那条路径。漏掉第四处，"预算耗尽停在步边界等下令"在生成器上无处落地：交互模式下仍会立刻去跑收尾，把一次可继续的停止变成一次性收尾。MUST NOT 只让"派发 Agent 成功"这一条路径可暂停。终态 MUST 由循环的返回值交付，MUST NOT 用异常表达。

预算耗尽处的交付 MUST 携带已用步数与上限、以及可下令的动作；收到"延长"则回到循环继续，收到"停止"才允许进入收尾。同一次预算耗尽 MUST NOT 交付两次——下令停止后再问一次等于逼人多按一次确认。

该改造 MUST NOT 改变任何一步的 prompt 文本、派发顺序或历史条目形状。

#### Scenario: 步间暂停

- **GIVEN** 运行进行到第 3 步结束
- **WHEN** 交互层决定暂停
- **THEN** 循环在第 3 步与第 4 步之间等待，不产生第 4 步的任何 backend 调用

#### Scenario: 每种出口都可暂停

- **WHEN** 依次发生正常收尾、人工派发、上游缺失拦截、预算耗尽后进入收尾
- **THEN** 四种出口各产生一次控制权交付
- **AND** 预算耗尽那次交付发生在收尾调用之前

#### Scenario: 预算耗尽先交付再收尾

- **GIVEN** 人在场且第 5 步结束后达到 `maxTurns`
- **WHEN** 循环走到末尾
- **THEN** 先交付一次"预算耗尽"事件并等待
- **AND** 未经下令，强制收尾调用一次都不发起

#### Scenario: 无交互时行为不变

- **WHEN** 以 headless 方式运行同一任务与同一 fake backend
- **THEN** 产生的历史条目与改造前逐字一致

### Requirement: 所有 backend 调用共用单一处置出口

Runtime 向 backend 发起的**每一处**调用 MUST 经同一个出口完成派发记录、尝试编号、结束记录、退避重试与错误分派。调度、Agent 派发、Judge 重试与强制收尾均遵循 run-state-recovery 的按尝试记录契约。

出口 MUST 按调用场景区分归宿，而不是统一成一种行为：

- **调度**：失败属于 Runtime 自己无法决策，MUST NOT 作为历史条目进入账本；交互模式置停止原因并在步边界交还控制权，无人值守写"后端不可用"退出原因后结束进程（该原因不算终结）。
- **派发 Agent**：失败意味着"这个 Agent 没交付"，MUST 作为 Runtime 阻塞类历史条目进入账本交回 Orchestrator。
- **Judge 重试**：失败 MUST 汇入既有的升级人工出口，MUST NOT 让循环停在"已记录协议失败反馈、却没有裁决条目"的中间态。
- **强制收尾**：失败 MUST 走确定性兜底，见"结束与预算耗尽"。

重试次数 MUST 按单步共享计数：调度场景自带的协议重试与传输层退避重试 MUST 计入同一个上限，MUST NOT 相乘。调用尝试数、重试数与按错误类别的失败数 MUST 记入状态账本并在状态查询中可见。

调度调用连续失败 MUST 由一个**跨进程继承**的计数累计，达上限即判死：调度场景没有兜底路径，不设上限等于用步数预算反复撞一个已经死掉的后端。计数 MUST NOT 随进程重启清零——无人值守下调度失败本就结束进程，进程内计数永远到不了阈值，闸门将形同不存在。任一次成功 MUST 清零该计数。

#### Scenario: 调度调用遭遇限流

- **GIVEN** 人在场
- **WHEN** 第 12 步的调度调用因限流失败且重试无果
- **THEN** 运行停在第 12 步并给出停止原因
- **AND** 历史账本不因该失败新增条目，此前 11 步原样保留

#### Scenario: 协议重试与传输重试不相乘

- **GIVEN** 单步重试上限为 3
- **WHEN** 调度输出既不合规、backend 又反复限流
- **THEN** 该步内的 backend 总调用次数不超过 3

#### Scenario: Judge 重试期失败不留下半截账本

- **WHEN** Judge 首次输出不合规、重试调用又因后端错误失败
- **THEN** Runtime 走升级人工出口
- **AND** 账本中该轮存在对应的人工结论或明确的未裁决记录，不出现"只有协议失败反馈而无裁决"的状态

#### Scenario: 连续调度失败跨重启累计后判死

- **GIVEN** 连续失败上限为 3
- **WHEN** 同一 run 在三次独立进程启动中各自失败一次
- **THEN** 计数累计到 3，判死
- **AND** 第四次启动拒绝自动续跑，不再发起 backend 调用
- **AND** 中途有效调度或其它 backend 调用成功会把连续计数清零

#### Scenario: 调用计数可查

- **WHEN** 查询运行状态
- **THEN** 输出含已发起调用数、重试数、按类别的失败数与当前连续调度失败计数
