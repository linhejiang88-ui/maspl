# dispatch-task-template Specification

## Purpose
定义 Runtime 组装给 Orchestrator 与各 Agent 的提示词内容边界，即"最小 task"形式：只提供决策所需事实与返回协议，不内嵌角色教程或模式说明。

## Requirements

### Requirement: 最小调度提示

Runtime 发给 Orchestrator 的调度提示 MUST 只包含步数、用户目标、当前工作目录、MASPL workspace、已有 Agent 输出与返回协议。

#### Scenario: 第一步调度提示

- **WHEN** Runtime 组装 step 1 的调度提示
- **THEN** 文本包含 `Goal:`、`Current working directory:`、`MASPL workspace:`、`Agent outputs so far:`
- **AND** 文本包含 `NEXT_AGENT: exec | review | judge | human | done`

#### Scenario: 不再内嵌规划指引

- **WHEN** Runtime 组装任意一步的调度提示
- **THEN** 文本不含 `Planning gate` 与 `Blocking gates` 段落
- **AND** 不含关于 PLAN_ONLY、执行批准、Review 权限的示例性说明

### Requirement: 调度提示规模上限

调度提示的固定模板部分 MUST 不超过 20 行（不含渲染出的目标与历史输出），防止长指引重新积累。

#### Scenario: 空历史时的模板体积

- **WHEN** 以空历史组装调度提示
- **THEN** 该提示的行数不超过 20 行

### Requirement: Agent 任务信封

Runtime 发给 exec / review / judge 的任务 MUST 由目标、当前工作目录、workspace、Orchestrator 的任务原文、已有 Agent 输出以及该角色的返回协议组成。

#### Scenario: Exec 任务原文透传

- **WHEN** Orchestrator 派发 `TASK: 把 README 的运行示例改成 pnpm`
- **THEN** Exec 收到的提示包含该任务原文且未被追加模式说明

#### Scenario: Judge 返回协议注入

- **WHEN** Runtime 派发 judge 任务
- **THEN** 提示包含 `SATISFIED` / `NOT_SATISFIED` / `NEED_HUMAN` 及其字段要求

### Requirement: 移除按模式追加的长段落

Runtime MUST NOT 再按任务模式向 exec 追加 PLAN_ONLY 协议段落，也 MUST NOT 向 review 追加自由风格指引段落；此类要求归角色 prompt 所有。

#### Scenario: Review 任务只有一份行为指引

- **WHEN** Runtime 派发 review 任务
- **THEN** 提示中关于 Review 行为风格的说明只来自 `roles.review.prompt`
- **AND** 任务信封不重复追加 Review 指引

### Requirement: 历史输出渲染

Runtime MUST 按顺序渲染历史条目，每条包含序号、角色名、当次任务与输出；无输出 MUST 显示为占位文本而非省略。

#### Scenario: 空历史

- **WHEN** 尚无任何 Agent 输出
- **THEN** 历史段落渲染为 `(none)`

#### Scenario: 输出缺失

- **WHEN** 某条 Agent 输出为 `undefined`
- **THEN** 该条目的 Output 段渲染为 `(no output)`

### Requirement: 非法 dispatch 重试提示最小化

重试提示 MUST 只包含上一次的非法输出与要求格式，MUST NOT 重复完整调度上下文。

#### Scenario: 重试提示内容

- **WHEN** Orchestrator 的 dispatch 无法解析
- **THEN** 重试提示包含 `Previous output:` 与该非法输出
- **AND** 不包含目标与历史输出段落
