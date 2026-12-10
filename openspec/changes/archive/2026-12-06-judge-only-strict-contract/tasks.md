# Tasks

## 1. 决策表与派生制品（protocols）

- [x] 1.1 在 `src/orchestration/protocols.ts` 建立 `judgeDecisions` 决策表（三决策 + 各自必填字段 + 人类可读标签），由它派生 zod 解析 schema，并删除只被测试引用的 `judgeOutputSchema` 双制品；验证：改写后的 `node_modules/.bin/vitest run test/protocols.test.ts` 通过，且 `rg judgeOutputSchema src` 无结果
- [x] 1.2 由决策表派生下发 backend 的 JSON Schema（三支 `anyOf`，每支 `decision` 常量 + 该支 `required` + 字符串字段 `minLength: 1`），并把 `satisfiedResult` / `metrics` / `requiredAction` 移出内置字段；验证：`test/protocols.test.ts` 断言三个分支的 `required` 与 `minLength`，并断言内置 schema 不再包含这三个字段
- [x] 1.3 由决策表派生注入用的协议文案（规则 + 每决策 JSON 示例，`NOT_SATISFIED` 排在 `SATISFIED` 之前）与协议错误文案（缺哪个字段就说哪个）；验证：`test/protocols.test.ts` 断言协议文案含三决策、各决策必填字段名，且 `NOT_SATISFIED` 示例出现在 `SATISFIED` 示例之前
- [x] 1.4 最小验证 codex `--output-schema` 是否接受带 `anyOf` 的 schema（用 judge 角色跑一次真实派发即可）；若不接受则按 design D2 退化为扁平 schema + 散文规则；验证：把结论（接受或退化）与复现命令补写进 `design.md` 的 D2 段落

## 2. Judge 流程（loop）

- [x] 2.1 让 judge 输出在 `src/orchestration/loop.ts` 只解析一次，解析结果同时供形状校验、证据闸门、会话日志与调度提示使用；验证：`node_modules/.bin/vitest run test/orchestration-structured.test.ts` 通过，并新增断言：合规 `SATISFIED` 与合规 `NOT_SATISFIED` 走的是同一份解析结果
- [x] 2.2 实现加强重试一次：同一 judge 线程、最小重试提示（上次原文 + 协议错误 + 裁决协议），不重复目标与历史；验证：`test/orchestration-loop.test.ts` 新用例——第一次输出非 JSON、第二次输出合规 `NOT_SATISFIED`，断言采用第二次结果，且重试提示含 `Previous output:` 与协议错误、不含 `Goal:`
- [x] 2.3 两次都不合规时升级到 askHuman：问题含"再派一次 Judge / 让 Supervisor 依现有产出继续 / 以当前状态收尾"三个编号选项与 `Default if blank`，人的选择作为 Human 输出进历史；验证：`test/orchestration-loop.test.ts` 新用例断言 mock askHuman 收到的问题含三个编号选项与 `Default if blank`，且运行未终止
- [x] 2.4 `autoPassHuman` 打开时该升级问题按 `Default if blank` 自动作答，且不记为裁决通过；验证：`test/orchestration-loop.test.ts` 新用例断言 Human 输出以 `AUTO-PASS` 开头、会话日志带 `autoPass` 标记，且历史里不存在 `SATISFIED` 裁决
- [x] 2.5 删除 judge 的行格式解析路径（`validateJudgeOutput` / `parseJudgeDecision` / loop 内的 `requiredJudgeFields` / `extractLabeledField`）；验证：`rg "parseJudgeDecision|extractLabeledField" src` 无结果，且原本 `SATISFIED\nReason: ...` 的用例改为断言不合规并触发 2.2 的重试
- [x] 2.6 metric 证据闸门收窄为"仅 judge 且解析出的 decision 为 `SATISFIED`"，删除 `explicitlyRejectsMetricEvidence`；验证：`test/orchestration-loop.test.ts` 三个用例——Critic 自由文本含抽样归因与数字不触发、`SATISFIED` 用 `--no-api` 证据触发 `VALIDATION_BLOCKED`、`NOT_SATISFIED` 提到同样离线证据不触发
- [x] 2.7 把解析出的 decision 写入会话日志 trace（原始输出文本同时保留）；验证：`node_modules/.bin/vitest run test/session-log.test.ts` 断言 judge 的 trace 带决策字段，且 artifact 路径未变
- [x] 2.8 调度提示在 `Agent outputs so far:` 之前渲染最近一次合规裁决的结论行（decision + `modificationDirection` + `instructionToSupervisor`），无合规裁决时不出现该行；验证：`test/orchestration-loop.test.ts` 保留空历史 ≤20 行断言，并新增用例断言结论行出现在历史段落之前、且无裁决时提示不含该行

## 3. outputSchema 语义（roles 配置）

- [x] 3.1 在 `src/config/roles.ts` 与 loop 中实现 judge extras 合并：内置决策字段不可被 extras 删除或改类型，冲突时以内置为准并记警告，合并结果同时用于 prompt 注入与 backend 下发；验证：`node_modules/.bin/vitest run test/roles.test.ts` 与 `test/orchestration-structured.test.ts` 断言 `adoptedVersion` 同时出现在注入协议与下发的 schema 中
- [x] 3.2 builder / critic 上声明的 `outputSchema` 被忽略且不让配置加载失败，run 启动时写一条可见警告 trace，派发时不下发该 schema；验证：`test/roles.test.ts` 断言含 `critic.outputSchema` 的配置能加载，`test/orchestration-loop.test.ts` 断言 critic 派发时 backend 收到的 `outputSchema` 为 `undefined` 且日志含忽略警告
- [x] 3.3 删除对非 judge 角色的输出格式校验路径，保留 `requireUpstreamOutput` 的上游产出检查；验证：`test/orchestration-loop.test.ts` 断言 Critic 返回不含 JSON 的分析文本时不产生任何格式类协议错误，且缺 Builder 产出时 critic 派发仍被拒
- [x] 3.4 当项目 extras 声明 `satisfiedResult` 时，校验其与 decision 一致（`satisfiedResult === (decision === "SATISFIED")`），矛盾即不合规并进入 2.2 的重试；验证：`test/protocols.test.ts` 断言 `{"decision":"SATISFIED","satisfiedResult":false}` 被判不合规，`true` 时通过

## 4. 角色 prompt 与示例配置

- [x] 4.1 新增 roles 契约测试：扫描根 `agentroles.yaml` 与 `examples/*/agentroles.yaml`，抽取 judge prompt 里每个 `{"decision":...}` 示例并用合并后的 schema 逐个校验，同时断言只有 judge 声明 `outputSchema`；验证：`node_modules/.bin/vitest run test/roles-contract.test.ts` 先以失败态落地（示例尚未改），作为 4.3/4.4 的护栏
- [x] 4.2 把 `src/config/default-roles.ts` 的 judge 协议段改为由决策表派生（`NOT_SATISFIED` 示例前置），critic 段补"Runtime 不校验格式、Judge 会归一化"的软约束措辞（保留命令 / 全量 eval 数字 / 逐类指标 / 错例归因的要求）；验证：`npm run build && node dist/cli.js init-roles` 后与根 `agentroles.yaml` `diff` 为空
- [x] 4.3 同步根 `agentroles.yaml` 的 judge 与 critic 段落，保持与 `default-roles.ts` 逐字一致；验证：同 4.2 的 `diff` 为空，且 `test/roles-contract.test.ts` 对该文件通过
- [x] 4.4 改 `examples/item_tagging/agentroles.yaml`：删 critic `outputSchema`，critic prompt 改为软约束，judge prompt 从"读 Critic 的 JSON key"改为"归一化 Critic 自由文本"（含无数字 → `NOT_SATISFIED` 重派、被阻塞 → `NEED_HUMAN`）；验证：`test/roles-contract.test.ts` 对该文件通过，且该文件不再出现 `critic` 段的 `outputSchema`
- [x] 4.5 改 `examples/simple_chinese_emo/agentroles.yaml`：同 4.4，保留 judge `outputSchema` 的 extras（`adoptedVersion` / `round` / `metrics`），`evalStatus` 降级为散文约定词；验证：`test/roles-contract.test.ts` 对该文件通过，且 judge prompt 中的三个示例都能通过合并 schema 校验

## 5. 文档与集成校验

- [x] 5.1 同步 `README.md` 与 `README-EN.md`：Judge 只接受单个 JSON 对象、非法输出加强重试一次后升级 Human、Builder/Critic 输出自由文本、`outputSchema` 只对 judge 生效；验证：两份文件对应段落语义一致，且不再声称 Critic 输出被机器校验
- [x] 5.2 在 `AGENTS.md` 的"别破坏的行为"补两条：Judge 裁决只走 JSON（行格式兜底仅调度侧保留）、`outputSchema` 只对 judge 生效；验证：表述与 `openspec/specs` 增量一致
- [x] 5.3 全量集成校验：`npm run typecheck && npm run build && npm test` 全绿，`openspec validate 2026-12-06-judge-only-strict-contract --strict` 通过；验证：命令输出无失败用例与校验错误

## Workflow follow-up

- 实现完成后 archive 本 change，把增量同步进 `openspec/specs/agent-orchestration/spec.md` 与 `openspec/specs/dispatch-task-template/spec.md`。
- 另开一个命名清理 change，处理未被本次触及的 requirement 与 `backend-agent-execution` 里遗留的 Orchestrator / exec / review 命名。
