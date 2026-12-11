# run-artifacts Specification

## Purpose
定义一次 MASPL 运行在磁盘上留下的产出文件：位置、命名、内容契约，以及它们与共享历史条目的对应关系。

## ADDED Requirements

### Requirement: 历史产出的文件布局

Runtime MUST 为每条写入共享历史的条目生成一个产出文件，路径为 `<workspace>/.maspl/runs/<run-id>/outputs/<index>-<agent-slug>.md`。`index` MUST 与历史序号一致（从 1 开始，与渲染清单中的序号相同），`agent-slug` MUST 由角色名稳定派生且不含空格。

文件 MUST 包含 `kind`、`status`、当次任务与完整输出原文。输出 MUST NOT 被截断或压缩。输出为 `undefined` 时，文件 MUST 仍然生成并写入 `(no output)` 占位。

#### Scenario: 一次三步运行

- **WHEN** 一次运行产生 3 条历史条目
- **THEN** 产出目录下有 3 个文件，序号为 1、2、3
- **AND** 每个文件的序号与清单中对应条目的序号一致

#### Scenario: 输出缺失

- **WHEN** 某条目的 output 为 `undefined`
- **THEN** 对应文件存在且写有 `(no output)`

#### Scenario: 长产出不截断

- **WHEN** 某条输出为 200KB 文本
- **THEN** 对应文件完整包含该文本，不含 `[compressed: ...]` 之类的压缩标记

#### Scenario: 文件名可稳定预测

- **WHEN** 角色为 `Builder Agent`、序号为 4
- **THEN** 文件名为 `4-builder.md`

### Requirement: 产出文件与历史条目一致

每条历史条目在落盘成功时 MUST 记录其产出文件的绝对路径。清单渲染索引行时 MUST 使用该路径，MUST NOT 在渲染阶段重新推导。落盘失败的条目没有路径，见"落盘失败不终止运行"。

#### Scenario: 路径来源单一

- **WHEN** Runtime 组装 manifest 模式的上下文
- **THEN** 索引行中的路径来自条目的 `outputPath`
- **AND** 该路径指向的文件存在且可读

### Requirement: 落盘失败不终止运行

落盘 MUST 是尽力而为，MUST NOT 成为编排的硬依赖。写入产出文件失败时，Runtime MUST 仍然把该条目写入共享历史（序号连续），MUST NOT 让异常终止整次运行，并 SHOULD 在会话日志中记录告警。

失败条目的 `outputPath` MUST 为空。清单渲染 MUST 对 `outputPath` 为空的条目退回全文展开，MUST NOT 输出指向不存在文件的索引行，也 MUST NOT 输出字面 `undefined` 或占位路径。

告警写入本身失败时 MUST NOT 二次抛出——日志系统不可用不应成为新的崩溃点。

#### Scenario: 磁盘写满

- **WHEN** 写入产出文件抛 `ENOSPC`
- **THEN** 运行继续，该条目出现在后续 prompt 的历史中且序号连续
- **AND** 会话日志含一条落盘失败告警

#### Scenario: 无路径时清单退回全文

- **GIVEN** manifest 模式且某条历史条目的 `outputPath` 为空
- **WHEN** Runtime 组装下一次 dispatch 的上下文
- **THEN** 该条目展开完整输出
- **AND** 其余有路径的条目仍按清单索引行渲染
