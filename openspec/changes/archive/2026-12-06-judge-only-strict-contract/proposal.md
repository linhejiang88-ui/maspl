# Proposal

## Why

Judge 的裁决契约目前同时散落在 zod schema、内置必填字段表、散文规则、legacy 行格式解析、四份角色 prompt 与两个示例项目的 `outputSchema` 里：下发给 backend 的 JSON Schema 只要求 `decision`，比 Runtime 事后校验松，注定白烧一轮；`outputSchema` 看似能覆盖契约，实际改不动按决策分支硬编码的必填矩阵；metric 证据闸门按全文正则判断，会把 Critic 正常的抽样错例归因误判成 `VALIDATION_BLOCKED`。

同时两个示例项目给 Critic 强加了 10~14 个必填字段的 JSON 格式，格式不合规就被 Runtime 打回，而 Critic 的结论本来就该由 Judge 归一化。本次把"严格机器校验"收窄到两处：Supervisor 调度与 Judge 裁决。

## What Changes

- Judge 决策表单一真源：`SATISFIED` / `NOT_SATISFIED` / `NEED_HUMAN` 三值及各自必填字段只在一处定义，派生 zod 解析 schema、下发 backend 的 JSON Schema（按决策分支 + `minLength: 1`）、注入 prompt 的协议文案与每决策示例。
- 内置契约瘦身：`satisfiedResult` / `metrics` / `requiredAction` 移出内置 Judge schema，改由项目通过 `roles.judge.outputSchema` 追加；删除只被测试引用的 `judgeOutputSchema` 双制品。
- **BREAKING** 删除 Judge 的 legacy 行格式解析（首行 `SATISFIED` + `Reason:` 等标签字段）：Judge 只接受单个 JSON 对象。Supervisor 调度的 `NEXT_AGENT:` / `TASK:` 行格式兜底保留不变。
- Judge 非法输出处理：在同一 judge 线程内以最小重试提示加强请求一次；仍不合规则走 human 通道，让 Human 在"再派一次 Judge / 让 Supervisor 依现有产出继续 / 以当前状态收尾"之间选择。`autoPassHuman` 打开时按 `Default if blank` 自动作答，且 MUST NOT 把该情形当作裁决通过。
- `outputSchema` 只对 judge 生效：Runtime 把内置决策表与 `roles.judge.outputSchema` 合并成同一份 schema，同时用于 prompt 注入、backend 结构化输出与回包校验；builder / critic 上声明的 `outputSchema` 被忽略且不报错，只在 run 启动时记一条 warning trace。
- 删除对 Builder / Critic 输出的格式校验：两者只按"有没有产出"参与 `requireUpstreamOutput` 判断，不再因格式被 Runtime 打回。
- metric 证据闸门收窄：只在 Judge 输出且解析出的 `decision` 为 `SATISFIED` 时评估，并删除把 `NOT_SATISFIED` 词元当作"已拒绝"的正则分支。
- 调度提示顶部渲染最近一次已解析的 Judge 结论（decision + modificationDirection + instructionToSupervisor），置于 `Agent outputs so far:` 之前；不引入 `done` 的硬门禁，裁决语义仍由 Supervisor prompt 承载。
- 角色 prompt 调整：Critic 段保留"给出实际命令、全量 eval 数字、逐类 F1、错例归因"的软约束并写明 Runtime 不校验格式；Judge 段改为归一化 Critic 的自由文本，`NOT_SATISFIED` 的说明与示例排在 `SATISFIED` 之前；两个示例删除 critic `outputSchema`，`evalStatus` 降级为散文约定。
- specs 与两份 README 同步：只纠正本 change 触及的 requirement 内的 `Orchestrator` / `exec` / `review` 旧命名，未触及的 requirement 留作后续清理。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `agent-orchestration`: Judge 裁决校验从"首行决策 + 行格式必填字段"改为"JSON 唯一路径 + 决策表必填字段 + 加强重试一次 + 升级 Human"；新增"只有 Judge 输出接受格式校验"与"metric 证据闸门只对 `SATISFIED` 生效"的要求。
- `dispatch-task-template`: 只有 judge 任务注入返回协议，注入内容来自决策表与合并后的 schema；调度提示新增最近一次 Judge 结论行，且仍受固定模板行数上限约束。

## Impact

- 代码：`src/orchestration/protocols.ts`、`src/orchestration/loop.ts`、`src/config/roles.ts`、`src/config/default-roles.ts`
- 配置：根 `agentroles.yaml`、`examples/item_tagging/agentroles.yaml`、`examples/simple_chinese_emo/agentroles.yaml`
- 测试：`test/protocols.test.ts`、`test/orchestration-loop.test.ts`、`test/orchestration-structured.test.ts`、`test/roles.test.ts`；新增扫描各 roles 文件 Judge JSON 示例的契约测试
- 文档：`README.md`、`README-EN.md`，archive 时同步 `openspec/specs/agent-orchestration/spec.md` 与 `openspec/specs/dispatch-task-template/spec.md`
- 不影响：`src/claude/adapter.ts`（本次只考虑 codex 路径，claude adapter 只记录 `structuredOutput` 标记而不下发 schema）、权限与沙箱与工具集推导、artifact 路径
- 行为影响：Judge 不再接受行格式裁决；Critic 格式不合规不再被打回；Judge 连续两次非法输出会触发一次 human 通道
