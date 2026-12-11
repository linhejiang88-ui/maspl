# agent-orchestration Specification

## Purpose
定义 MASPL Runtime 四角色调度循环的可观察行为：如何解析 Orchestrator 的调度、何时向人提问、如何校验 Judge 判定、以及一次运行如何结束。

## MODIFIED Requirements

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

## ADDED Requirements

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
