# run-state-recovery Specification

## Purpose

定义运行状态账本、写前日志与快照的重放规则，以及跨进程恢复时的身份校验、预算累计与断路器继承。本 delta 把 roles 身份指纹从"单文件字节"扩展到"引用集合"。

## MODIFIED Requirements

### Requirement: 恢复是身份敏感的

恢复前 MUST 校验配置指纹、运行目标与工作目录三项与状态记录一致。任一不一致 MUST NOT 静默续跑，MUST 报告差异并要求显式选择。

roles 配置指纹 MUST 覆盖该次运行实际使用的全部配置来源：roles 入口文件本身，加上其解析过程中读取的每一个 prompt 或片段文件。仅哈希入口文件字节 MUST NOT 被视为满足本条——引用式配置下改一个被引用的 prompt 文件不改变入口字节，会让恢复沿用与历史不同的角色纪律。

指纹 MUST 与机器无关：参与哈希的标识 MUST NOT 包含绝对路径或进程当前目录，MUST 使用配置中声明的相对引用值与被引用文件的内容。同一份配置在不同机器、不同 cwd 下 MUST 得到同一指纹。改变某个角色的引用来源（例如从 `role: judge` 改为指向另一文件的 `promptFile`）MUST 产生不同指纹，即使两份内容恰好相同。

状态记录 MAY 附带本次运行读取的配置来源列表（相对引用值），用于只读诊断，显示这次运行实际由哪些文件组成。该列表 MUST NOT 参与恢复判定；历史记录缺少该字段时 MUST 正常重放，MUST NOT 判为不一致。

工作目录 MUST 取自状态记录，MUST NOT 按恢复时的当前目录重新推导——Agent 的副作用落在哪个目录由原运行决定。

运行目标在恢复时 MUST 允许省略（由状态记录提供），MUST NOT 因命令行未提供而拒绝恢复；提供且与状态记录不同时 MUST 报差异。

本校验针对 Runtime 自身的状态一致性，MUST NOT 被理解为对任务内容的规划门禁。

#### Scenario: 换了 roles 配置

- **GIVEN** 状态记录的 roles 指纹与当前解析结果不同
- **WHEN** 尝试恢复
- **THEN** Runtime 拒绝自续并报告指纹差异

#### Scenario: 改的是被引用的 prompt 文件

- **GIVEN** 该 run 用引用内置角色的配置启动，入口 yaml 一个字节都没动
- **WHEN** 修改 `src/roles/builder/prompt.md` 后恢复该 run
- **THEN** Runtime 报 roles 指纹差异并拒绝自续
- **AND** 不带着新的 Builder 纪律续跑旧账本

#### Scenario: 换机器恢复同一份配置

- **GIVEN** 原运行在另一台机器、另一条仓库路径上创建，配置内容与引用值相同
- **WHEN** 恢复该 run
- **THEN** 指纹一致，恢复不因路径不同被拒绝

#### Scenario: 历史记录没有来源列表

- **GIVEN** 一个在本变更之前写的 `run-state.json`，身份中不含配置来源列表
- **WHEN** 重放该 run
- **THEN** 重放成功并按只读信息展示来源为空
- **AND** 不报身份差异

#### Scenario: 从别的目录恢复

- **GIVEN** 原运行的工作目录是 `/private/tmp/maspl-smoke`，当前 cwd 是仓库根
- **WHEN** 恢复该 run
- **THEN** 后续 Agent 仍在原工作目录执行

#### Scenario: 恢复不传目标

- **WHEN** 恢复时命令行省略运行目标
- **THEN** 使用状态记录中的目标继续
- **AND** 不因缺该参数被拒绝
