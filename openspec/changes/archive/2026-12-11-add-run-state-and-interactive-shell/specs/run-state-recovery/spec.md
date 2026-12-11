# run-state-recovery Specification

## Purpose
定义一次 MASPL 运行的机器可读状态：账本、游标、停止原因与退出原因，写前日志与快照的落盘契约，跨进程重建与对账规则，以及恢复时的身份校验与跨进程继承项。

## ADDED Requirements

### Requirement: 运行状态是一等公民

Runtime MUST 维护一个结构化 `RunState`，至少包含运行身份、预算用量、断路器计数、游标、历史账本、裁决史、停止原因与退出原因。这些状态 MUST NOT 只存在于内存变量中，也 MUST NOT 需要从给人阅读的会话日志反推。

`ledger` MUST 只追加：同一历史条目 MUST NOT 被覆盖或删除，同步内重试 MUST 作为新条目并带 `attemptId` 区分。`attemptId` MUST 是条目自身的字段，MUST NOT 只在另一张表里靠序号反查——两张表表达同一事实就是双源，重放时一旦只有一边落盘，条目归属就无法判定。

`ledger` 条目 MUST 以"产物路径 + 确定性摘要"表达正文，MUST NOT 把全文内联进快照与日志——全文的唯一权威是产物文件，重复内联会让每步写两份可能上百 KB 的文本。仅当产物落盘失败、没有路径时，条目 MAY 内联正文作为兜底，此时 MUST 在条目上标明正文来源为内联。

`cursor.phase` MUST 只描述游标正在做什么（运行中、派发中、等待人工作答）。停止态 MUST NOT 另存进 `phase`：是否停等看 `pending`、是否结束看 `exit`，这两者已是唯一权威。MUST NOT 出现 `paused` / `finished` 这类可从 `pending` / `exit` 派生的并行状态。

`decisions` MUST 是只追加的裁决史，用途是追溯"这条裁决发生在第几步、第几轮、由 Judge 还是人工给出"。驱动调度的"最新有效裁决" MUST 由末条派生，MUST NOT 首写冻结——一次运行会经历多轮判定，每轮都是不同决策点，后续裁决取代先前裁决是正确行为。可派生值 MUST NOT 另存为独立字段，以免与派生源漂移。

取代关系 MUST 可见：新裁决记录 MUST 指向它所取代的轮次；人工代裁被后续机器裁决取代时 MUST 额外留下可查询的事件。

可在快照中往返的状态字段 MUST 能用 JSON 无损表达：MUST NOT 使用 `Map` / `Set` 之类序列化后变空的容器。

账本序号与调度轮次 MUST 各自单调递增，MUST NOT 要求两者相等：重发同一步会合法地产生"同一 `step`、两个不同 `index`"的条目，上下文渲染因此可能两次出现同一个步号，这是预期行为。

#### Scenario: 状态不依赖会话日志

- **GIVEN** 一次运行已产生 3 条历史条目
- **WHEN** 读取 `run-state.json`
- **THEN** 能看到 3 条 ledger 条目、当前步号与游标阶段
- **AND** 重建运行不需要解析 `session.md`

#### Scenario: 快照不内联全文

- **GIVEN** 某条产出为 200KB 文本且已落盘
- **WHEN** 读取快照与日志
- **THEN** 该条目只有路径与摘要，正文不出现在 `run-state.json` 与 `run-state.jsonl` 中

#### Scenario: 快照往返无损

- **WHEN** 写入快照后读回并解析
- **THEN** 得到的对象与写入前的对象深度相等，包括条目上的尝试编号与断路器计数

#### Scenario: 重试不覆盖首次输出

- **WHEN** Judge 首次输出不合规并重试
- **THEN** ledger 中有两条条目，各自的 `attemptId` 分别为 1 和 2
- **AND** 首次输出仍是可读取的历史条目

### Requirement: 状态写前日志

Runtime MUST 在每一步向 append-only JSONL 日志写入六类事件：派发开始（在调用 backend **之前**）、尝试结束、条目入账、尝试放弃、步关闭、状态变更。快照 MUST 以临时文件加原子重命名的方式写入。

每次 backend 调用 MUST 使用 run 内唯一的 `attemptId`。正常返回或抛错时 MUST 写 `attempt_finished`，携带同一编号与返回或失败结果类别，包括不产生历史条目的调度调用及协议重试。放弃等待使用 `attempt_aborted` 作为该尝试的结束事件。调用结束与步关闭分别记录。

派发开始事件 MUST 在 backend 调用前落盘：Agent 单次调用可能持续十几分钟，只在产出后落盘等于把最危险的窗口留空。

日志写入 MUST 是尽力而为：写入失败 MUST NOT 终止运行，也 MUST NOT 从**内存账本**中移除该条目。这不保证落盘不丢——落盘损失的补偿由"账本与产物对账"负责。两项要求是分工而非重复：内存态完整 vs 磁盘态可修复。

#### Scenario: Agent 执行中崩溃

- **GIVEN** 第 12 步已派发 Builder 且尚未返回
- **WHEN** 进程在该步执行期间被杀死
- **THEN** 日志中存在第 12 步的派发开始事件
- **AND** 恢复时能识别出这一步处于未完成状态

#### Scenario: 日志写失败不影响运行

- **WHEN** 追加日志抛 `ENOSPC`
- **THEN** 该步照常完成，运行继续，内存账本条目数不变
- **AND** 会话日志中有一条告警

### Requirement: 崩溃后状态可重放并对账

恢复 MUST 由"最后一份快照 + 其后的日志行"重建。重建 MUST 容忍最后一行被截断（丢弃该行），MUST 按历史序号去重，MUST NOT 因重放而改变已有条目的顺序或内容。

重放 MUST 与产物目录对账：若 `<run-id>/outputs/` 存在序号未出现在重放账本中的文件（包括中间缺口），Runtime MUST 从文件头（`kind` / `status` / `## Task`）重建最小条目、把该运行标为不一致、并记录被重建的序号集合。不一致状态 MUST 在状态查询中可见，MUST NOT 静默当作正常。

持久化记录完整时，重放结果 MUST 与最后一个已提交的状态等价：同样的 ledger、同样的当前步号、同样的最新裁决。

#### Scenario: 快照落后于日志

- **GIVEN** 快照记录到第 5 步，日志含第 6、7 步事件
- **WHEN** 重放
- **THEN** 游标为第 7 步，ledger 含两步的全部条目

#### Scenario: 末行不完整

- **GIVEN** 日志最后一行是中途被截断的 JSON
- **WHEN** 重放
- **THEN** 该行被忽略，其余条目完整恢复

#### Scenario: 账本比产物少

- **GIVEN** 日志在写入第 3 条入账事件时失败，但 `outputs/3-builder.md` 已写成功
- **WHEN** 重放并执行对账
- **THEN** 第 3 条从文件头重建进账本
- **AND** 该运行标记为不一致，状态查询显示"账本曾比产物少 1 条"

#### Scenario: 中间入账事件丢失

- **GIVEN** 产物序号为 1 至 4，重放账本只有 1、3、4
- **WHEN** 执行对账
- **THEN** 重建序号 2，按序号排列并标记不一致

#### Scenario: 产物多于账本不是正常状态

- **GIVEN** 上述不一致运行
- **WHEN** 查询状态
- **THEN** 不一致标记可见，MUST NOT 被当作正常完成

### Requirement: 提问过程在状态中可见

提问不是 backend 调用，MUST NOT 只留下给人读的会话日志记录——本 spec 已要求重建不解析会话日志，靠它就等于提问过程在机器视角下不存在。

提问发起之前，Runtime MUST 持久化一条未作答事实，包含问题 ID、步号、来源（Orchestrator 派发或 Judge 升级）、问题原文及作答后继续所需的上下文，并记录游标阶段。回答或明确放弃时 MUST 按问题 ID 关闭该事实。作答 MUST 经历史条目唯一出口入账，`kind` 为人工回答，且作答入账后游标阶段 MUST 离开"等待人工作答"。

重放时，若存在未关闭的问题且该 run 没有 `exit`，Runtime MUST 派生等待作答状态，显示问题原文。该状态 MUST NOT 写入快照或日志。已有对应回答的提问 MUST 视为已关闭，即使随后的关闭状态尚未写入。

可续跑退出 MUST 保留未作答事实，即使游标已复位。状态查询有 `exit` 时只显示退出状态。显式恢复取得写入权并完成身份校验后，Runtime MUST 清除旧 `exit`，将尚未关闭的问题恢复为等待作答，先处理原问题再继续调度。用户下令 `stop` 时 MUST 明确关闭该问题。

已作答后再重放 MUST NOT 再派生该停止原因。终端上的取消键 MUST 视为空作答并照常入账，MUST NOT 被派生为"等待作答"——空作答是既有语义，Judge 升级路径依赖它（无法识别时即不产生裁决）。

#### Scenario: 提问前就留下痕迹

- **GIVEN** 人在场，第 6 步 Orchestrator 派发 `human`
- **WHEN** 提问发起到终端
- **THEN** 状态日志中已有一条"等待人工作答"事件，含步号与问题原文
- **AND** 不依赖会话日志中的任何记录

#### Scenario: 提问期间进程死掉

- **GIVEN** 提问已发起、尚未作答时进程被杀
- **WHEN** 恢复该 run
- **THEN** 派生出的停止原因为"等待人工作答"，并展示原问题
- **AND** 快照里没有存下这条停止原因

#### Scenario: 等待作答时 quit 后恢复

- **GIVEN** 原问题尚未作答，用户执行 `quit`
- **WHEN** 用户显式恢复该 run
- **THEN** 显示原问题并等待 `answer`，此前不发起 backend 调用
- **AND** 答案入账一次，按原提问来源继续（Judge 升级使用既有裁决解析）

#### Scenario: 已作答不再派生

- **GIVEN** 提问已得到回答并已入账
- **WHEN** 恢复该 run
- **THEN** 不再派生"等待人工作答"
- **AND** 游标停在下一步的边界

#### Scenario: 结束后不再派生

- **GIVEN** 命令循环处于"等待人工作答"，用户下令收尾
- **WHEN** 重放该 run
- **THEN** 不派生"等待人工作答"
- **AND** 状态中只有退出原因"人下令停止"

### Requirement: 恢复后历史正文从产物回填

快照只存产物路径与摘要，而组装上下文消费的是正文。因此**任何消费历史的 prompt 组装之前**，`outputPath` 非空且正文不在内存中的条目 MUST 从 `<run-dir>/outputs/` 下的产物文件回填全文；MUST NOT 以摘要或空正文顶替。

回填 MUST 按需进行并缓存：全文模式（`contextMode: "full"`）需要全部条目，清单模式只需回填将被展开的条目（最近若干条、最新裁决、未闭合条目）。Judge 升级提问可额外读取用于人工摘要的最新有效 Builder／Critic 产出。摘要行 MUST 用快照里的 `summary`，MUST NOT 为此回读全文；该 `summary` MUST 由与正文在场时**同一个确定性函数**生成（同样的取行规则与截断上限），否则降级渲染出的索引行会与正常渲染不一致，prompt 就悄悄漂移了。

回填失败（文件缺失、不可读、内容被截断）时 MUST 降级为快照摘要，并在 prompt 中明示"正文不可读"；该运行 MUST 标为不一致。MUST NOT 静默渲染成 `(no output)`——那会让恢复后的每一步带着空历史继续跑，而且看起来完全正常。

恢复后的上下文 MUST 与"同进程继续"逐字等价：这是"无交互时行为不变"唯一能在跨进程成立的形态。

#### Scenario: 全文模式下恢复

- **GIVEN** 某 run 前 8 步的产物都在 `outputs/`，快照只存路径与摘要
- **WHEN** 恢复并组装第 9 步的调度 prompt
- **THEN** prompt 中第 1–8 步都是原文全文
- **AND** 与同进程跑到第 8 步时组装出的 prompt 逐字一致（除新增第 9 步调度指令）

#### Scenario: 清单模式只回填展开的条目

- **GIVEN** 同一 run 使用清单上下文模式
- **WHEN** 组装 prompt
- **THEN** 被展开的条目为全文，其余条目只留索引行
- **AND** 只作为索引渲染的条目不触发文件读取

#### Scenario: 产物丢失时降级

- **GIVEN** `outputs/5-critic.md` 在恢复前被删除
- **WHEN** 组装第 9 步 prompt
- **THEN** 第 5 条以快照摘要出现并标注正文不可读
- **AND** 该运行标记为不一致，状态查询可见

### Requirement: 停止原因与退出原因互斥且可派生

`pending` 与 `exit` MUST NOT 同时存在。`pending` 表示进程存活、停在步边界、等人下令；`exit` 表示进程已结束。

运行是否终结 MUST 由 `exit.reason` 派生：只有"正常交付"与"人显式下令停止"两种原因是终结，其余原因（预算耗尽、信号、人离开终端、致命错误、后端不可用）都 MUST 算可续跑。终结性 MUST NOT 另存布尔字段。

"人离开终端" MUST 与"信号"区分成两个原因值：前者是人主动 `quit`（没收尾、没有 result），后者是进程被外部杀死。混成一个值，事后就分不出是谁结束的这次运行。

`pending` 转 `exit` 时 MUST 清空 `pending`，记录退出原因及数字进程退出码。未作答问题与放弃尝试编号独立保留，用于续跑时派生相应停等状态。写出 `exit` 时 MUST 同时清空 `cursor.inflight`（进行中的派发或提问）并把 `phase` 复位为非等待阶段——留下一个"等待人工作答"的游标，重放派生规则就会在一个已结束的 run 上再命中一次。

#### Scenario: 预算耗尽仍然可续跑

- **GIVEN** 某 run 以退出原因"预算耗尽"结束
- **WHEN** 用同一 task-name 启动
- **THEN** 该 run 被发现为可续跑，可用延长预算继续
- **AND** 它不被当作已终结

#### Scenario: 人下令停止即终结

- **WHEN** 用户在命令循环中下令停止并完成收尾
- **THEN** 退出原因为"人下令停止"
- **AND** 后续同 task-name 启动不再要求恢复该 run

#### Scenario: 两者不同时出现

- **GIVEN** 某 run 因瞬时错误停在步边界
- **WHEN** 进程随后被动结束
- **THEN** 状态中只有 `exit`，`pending` 已被清空

#### Scenario: 结束时清掉进行中事实

- **GIVEN** 命令循环处于"等待人工作答"
- **WHEN** 用户下令离开终端
- **THEN** 状态只有退出原因"人离开终端"
- **AND** 游标不再处于"等待人工作答"，无进行中的提问

### Requirement: 未终结运行可被发现

`maspl run -t <task>` MUST 在启动前检查该 task 工作区下是否存在非终结的 run，并 MUST 向用户呈现发现结果与所处状态。

候选发现 MUST 区分活跃持有写锁的 run。活跃 run 可以展示为占用，但 MUST NOT 提供为可恢复候选。

存在多个候选时 MUST 全部列出并由用户选择，MUST NOT 以"启动时间最新"之类的启发式默认挑一个——挑错等于续到另一份账本上。非交互模式下遇到多个候选 MUST 报错列出，MUST NOT 任选。

没有状态文件的存量运行 MUST 被视为不可恢复的历史 run：MUST 提示，MUST NOT 报错，MUST NOT 阻止新运行。

#### Scenario: 探测到未终结 run

- **GIVEN** 某 task 下有一个游标停在第 12 步、非终结的 run
- **WHEN** 用同一 task-name 启动 `run`
- **THEN** Runtime 报告该 run 的存在、步数与停止原因，并询问恢复还是新开

#### Scenario: 多个候选不默认挑最新

- **GIVEN** 同一 task 下有 3 个非终结 run
- **WHEN** 启动 `run`
- **THEN** 3 个候选全部列出
- **AND** 未指定时不做任何续跑

#### Scenario: 存量 run 无状态文件

- **GIVEN** 某历史 run 目录下只有 `session.md` 与 `outputs/`
- **WHEN** 启动同一 task-name 的 `run`
- **THEN** 该 run 被标记为不可恢复
- **AND** 新运行正常开始

### Requirement: 恢复是身份敏感的

恢复前 MUST 校验配置指纹、运行目标与工作目录三项与状态记录一致。任一不一致 MUST NOT 静默续跑，MUST 报告差异并要求显式选择。

工作目录 MUST 取自状态记录，MUST NOT 按恢复时的当前目录重新推导——Agent 的副作用落在哪个目录由原运行决定。

运行目标在恢复时 MUST 允许省略（由状态记录提供），MUST NOT 因命令行未提供而拒绝恢复；提供且与状态记录不同时 MUST 报差异。

本校验针对 Runtime 自身的状态一致性，MUST NOT 被理解为对任务内容的规划门禁。

#### Scenario: 换了 roles 配置

- **GIVEN** 状态记录的 roles 指纹与当前文件不同
- **WHEN** 尝试恢复
- **THEN** Runtime 拒绝自续并报告指纹差异

#### Scenario: 从别的目录恢复

- **GIVEN** 原运行的工作目录是 `/private/tmp/maspl-smoke`，当前 cwd 是仓库根
- **WHEN** 恢复该 run
- **THEN** 后续 Agent 仍在原工作目录执行

#### Scenario: 恢复不传目标

- **WHEN** 恢复时命令行省略运行目标
- **THEN** 使用状态记录中的目标继续
- **AND** 不因缺该参数被拒绝

### Requirement: 预算、断路器与游标跨进程继承

恢复 MUST 沿用同一 run 标识并继续累计已用步数：可用步数为上限减去已用步数。MUST NOT 因恢复而重置预算。延长预算 MUST 通过显式动作完成并留痕。

恢复一个已用尽预算的 run **必须带延长**：可用步数为 0 时 MUST 拒绝直接继续并提示需要延长，MUST NOT 仅凭"续跑"就再执行一次收尾——那会每次启动都多一次无进展的收尾调用。延长在两种模式下是同一个动作：交互模式的 `extend <n>` 与命令行的延长参数等价，都写入预算覆盖记录。

断路器计数 MUST 随状态持久化并在恢复时继承，MUST NOT 因新进程而清零；有效调度或其它 backend 调用成功 MUST 将其清零。连续失败达阈值后 MUST 拒绝自动续跑并要求显式强制参数——该闸门存在的意义就是阻止"反复重启去撞一个已死的后端"，若每次重启都清零，它就永远不可能生效。

强制参数 MUST 只放行一次 Supervisor 调度。该调度内的协议与传输重试 MUST 沿用共享上限。计数 MUST NOT 因放行而清零；该调度用尽重试仍失败时，连续失败计数加一，下一次仍需要强制；调度成功时归零。

#### Scenario: 用尽后恢复不重置

- **GIVEN** 某 run 上限 5 步、已用 5 步
- **WHEN** 恢复该 run 而不延长预算
- **THEN** Runtime 拒绝继续并提示需要延长
- **AND** 不发起收尾调用，账本与产物不变

#### Scenario: 显式延长留痕

- **WHEN** 用户下令延长 3 步
- **THEN** 预算记录中出现一条带时间与来源的覆盖项**且该 run 再走 3 步**

#### Scenario: 强制只放行一次

- **GIVEN** 断路器计数为 3（已达阈值），用户以强制参数恢复
- **WHEN** 获准的调度按策略用尽重试仍失败
- **THEN** 计数变为 4，仍处于阈值之上
- **AND** 再次启动仍然需要强制参数，计数未被清零

#### Scenario: 断路器跨进程累计

- **GIVEN** 某 run 已因调度失败结束一次，断路器计数为 1
- **WHEN** 两次恢复各自再失败一次
- **THEN** 计数为 3，达到阈值
- **AND** 下一次恢复被拒绝自动续跑，不再发起 backend 调用

#### Scenario: 成功一次即清零

- **GIVEN** 断路器计数为 2
- **WHEN** 有效调度或其它 backend 调用成功
- **THEN** 计数归零

### Requirement: 未完成步不自动重发

恢复 MUST 按 `attemptId` 匹配 `dispatch_started` 与 `attempt_finished`、`attempt_aborted` 或可确认该尝试已交付的入账记录。没有对应结束证据的尝试视为未完成。Runtime MUST NOT 自动重发该尝试，默认按该编号幂等补一条 `runtime_block`，说明产物可能已部分存在，并交回 Orchestrator 核验。只有显式指定 `--inflight redo` 才直接重发，且 MUST 分配新编号。已放弃的尝试不补条；仅当前停在该次放弃时恢复“放弃等待”，后续尝试优先。

#### Scenario: 默认不自愈

- **GIVEN** 第 9 步 Builder 有派发开始、无条目入账
- **WHEN** 恢复运行
- **THEN** backend 不因该步被再次调用
- **AND** 账本中出现一条说明该步未完成的 Runtime 条目

#### Scenario: 显式重发

- **WHEN** 恢复时指定重发未完成步
- **THEN** 该步被重新派发，并记录为新的尝试

#### Scenario: 放弃等待的步不补条

- **GIVEN** 第 8 步有一次"尝试放弃"事件、无条目入账
- **WHEN** 恢复该 run
- **THEN** 账本不出现为第 8 步补充的未完成条目
- **AND** 派生的停止原因为"放弃等待"

#### Scenario: 已返回的调度调用无需补条

- **GIVEN** Supervisor 调度调用已有 `attempt_finished`，且没有历史条目
- **WHEN** 恢复该 run
- **THEN** 该调用不产生未完成条目

#### Scenario: 前一次放弃后重发崩溃

- **GIVEN** 同一步第一个尝试已放弃，第二个尝试在 backend 执行期间崩溃
- **WHEN** 恢复该 run
- **THEN** 只为第二个尝试补未完成条目

#### Scenario: 补条幂等

- **GIVEN** 第 9 步有派发开始、无条目入账，首次恢复时已按其尝试编号补入未完成条目
- **WHEN** 再次恢复同一 run
- **THEN** 账本中该尝试编号对应的未完成条目仍只有一条

### Requirement: 被放弃的调用不得迟到入账

进程放弃等待某次 backend 调用后，该调用后续返回的结果 MUST 被丢弃：MUST NOT 提交账本条目、MUST NOT 推进游标、MUST NOT 占用历史序号。放弃事实 MUST 记为一次"尝试放弃"事件，使该步在账本中保持未完成而非凭空多出一条。

历史序号 MUST 只在条目真正提交时分配，MUST NOT 在派发时预留。

#### Scenario: 迟到的结果被丢弃

- **GIVEN** 用户在等待第 8 步时按下中断键放弃等待，该调用两分钟后才返回
- **WHEN** 该结果到达
- **THEN** 账本条目数不变，序号无空洞
- **AND** 日志中存在该尝试的放弃事件

#### Scenario: 后续步序号连续

- **GIVEN** 上述第 8 步被放弃
- **WHEN** 用户下令继续，第 9 步正常完成
- **THEN** 新条目的序号紧接上一条已提交条目，无重复

### Requirement: 最新裁决由裁决史末条派生

驱动下一步调度的裁决 MUST 是裁决史的最后一条有效记录，MUST NOT 是第一条，也 MUST NOT 是一份与之可能漂移的独立副本。manifest 模式展开全文的裁决条目 MUST 取该末条记录的历史序号，MUST NOT 停留在更早轮次的裁决上。

同一轮内出现的重复结论 MUST 一致；跨轮出现不同结论属正常演进，MUST 保留两条并按取代关系标记。

#### Scenario: 多轮判定的最后一步

- **GIVEN** 一次运行依次产生 `NOT_SATISFIED`（第 4 步）与 `SATISFIED`（第 8 步）两条裁决
- **WHEN** Runtime 组装第 9 步的调度上下文
- **THEN** prompt 中的最新裁决为 `SATISFIED`
- **AND** 两条记录都在裁决史中，且后者标记取代前者

#### Scenario: 恢复后不回到旧裁决

- **GIVEN** 上述运行在第 9 步之前进程被杀
- **WHEN** 从状态账本恢复并组装第 9 步
- **THEN** 最新裁决仍为 `SATISFIED`
- **AND** manifest 展开的是第 8 步那条裁决的产出，而不是第 4 步那条

#### Scenario: 人工代裁被后续裁决取代

- **GIVEN** 某轮 Judge 连续不合规、由 Human 代裁给出结论
- **WHEN** 后续轮次的 Judge 产出有效裁决
- **THEN** 最新裁决为新的那条
- **AND** 状态查询可见"人工裁决已被取代"这一事实及其轮次
