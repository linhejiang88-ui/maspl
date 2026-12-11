# run-artifacts Specification

## Purpose
定义一次 MASPL 运行在磁盘上留下的产物文件：位置、命名、内容契约，以及它们与共享历史条目、运行状态账本的对应关系。

## ADDED Requirements

### Requirement: 状态账本的文件布局

每个 run 目录 MUST 包含两份机器可读的状态产物：

- `run-state.jsonl`：append-only 事件日志，每行一个完整 JSON 事件。
- `run-state.json`：可重放的状态快照，MUST 以临时文件加原子重命名写入。

两份产物与人读的 `session.md`、逐条全文的 `outputs/` 并存且互不替代：`session.md` 允许压缩与省略，MUST NOT 被当作可重放的账本；状态账本 MUST NOT 依赖解析 `session.md` 得到。

账本条目 MUST 以"产物路径 + 摘要"表达正文，MUST NOT 把产出全文内联进 `run-state.json` 或 `run-state.jsonl`：`outputs/` 下的文件已是全文唯一权威，重复内联会让每步在磁盘上多写一份可能上百 KB 的文本。仅当产物落盘失败、没有路径时，条目 MAY 内联正文作为兜底。

#### Scenario: 一次运行的目录内容

- **WHEN** 一次运行产生 3 条历史条目后结束
- **THEN** run 目录下存在 `run-state.jsonl` 与 `run-state.json`
- **AND** 快照中的 ledger 条目数为 3，序号与 `outputs/` 下的文件名前缀一致

#### Scenario: 事件可追溯

- **WHEN** 查看 `run-state.jsonl`
- **THEN** 每一步至少包含派发开始与条目入账两类事件
- **AND** 派发开始事件的时序早于对应条目入账事件

#### Scenario: 正文不重复落盘

- **GIVEN** 某条产出为 200KB 文本且已落盘
- **WHEN** 检查状态产物
- **THEN** 两块状态产物中该条目只有路径与摘要
- **AND** 正文只存在于 `outputs/` 下对应文件

### Requirement: 状态账本尽力而为且可对账

状态账本 MUST NOT 成为编排的硬依赖：追加或快照写入失败时，Runtime MUST 继续运行、内存账本条目照常完整（序号连续），并 SHOULD 记录告警。告警写入失败 MUST NOT 二次抛出。

落盘失败可能导致磁盘态比内存态少条目，这一后果 MUST 由对账补偿：重放时若 `outputs/` 中存在账本中缺失的产物序号，Runtime MUST 从文件头重建最小条目并把该运行标为不一致。MUST NOT 静默接受"账本比产物短"。

#### Scenario: 磁盘写满时仍可运行

- **WHEN** 写入状态账本抛 `ENOSPC`
- **THEN** 运行继续并正常产出 result，内存账本条目数不变
- **AND** 会话日志中有一条状态账本写入失败告警

#### Scenario: 丢条目后靠产物补齐

- **GIVEN** 某步的入账事件没写进日志，但产出文件已生成
- **WHEN** 重放该 run
- **THEN** 该条目从文件头重建，序号与文件名前缀一致
- **AND** 运行被标记为不一致，状态查询可见

### Requirement: 会话日志在恢复时追加并续接序号

同一 run 标识再次打开时，Runtime MUST 保留 `session.md` 既有内容并追加后续 trace，MUST NOT 重写文件头或清空历史。trace 的步骤序号 MUST 从文件中已有的最大序号续接，MUST NOT 从零重新开始——否则恢复后会出现两个 `### 1.`。

新的 goal 与原 goal 不一致时 MUST 在追加处记录一次目标变更事实。

#### Scenario: 恢复后历史仍在

- **GIVEN** 某 run 的 `session.md` 已记录前 12 步
- **WHEN** 恢复该 run 并再走 3 步
- **THEN** 文件中同时存在前 12 步与后续 3 步的记录
- **AND** 文件只有一个会话头

#### Scenario: 序号不重号

- **GIVEN** 恢复前的最后一个步骤序号为 12
- **WHEN** 恢复后写入新步骤
- **THEN** 新步骤序号从 13 开始严格递增
- **AND** 文件中不存在重复序号

#### Scenario: 新开 run 不受影响

- **WHEN** 以新的 run 标识启动
- **THEN** 生成独立的 `session.md`，包含完整文件头且序号从 1 开始

### Requirement: 同一 run 只有一个活动写入者

新建及恢复 run 时，Runtime MUST 在任何可变产物写入或 backend 调用前原子取得该 run 的排他写入权。恢复 MUST 在持有写入权后重新读取状态。写入权 MUST 持有至该进程完成所有可变产物写入；只读查询不需要获取。持有者活跃时 MUST 拒绝其他写入者。持有者进程异常退出后 MUST 可安全重新获取，无需人工清理。

#### Scenario: 活跃 run 不可同时恢复

- **GIVEN** 活跃进程已取得某 run 的写入权
- **WHEN** 第二个进程尝试恢复该 run
- **THEN** 第二个进程报告占用，零 backend 调用且不修改该 run

#### Scenario: 并发恢复同一个崩溃 run

- **GIVEN** 原持有者已异常退出
- **WHEN** 两个进程同时尝试恢复同一个 run
- **THEN** 至多一个进程取得写入权并继续
