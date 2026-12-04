# Design

## Context

动机见 `proposal.md - Why`。当前实现状态：

- `src/orchestration/loop.ts` 用 `PlanGateState`（`src/orchestration/loop.ts:19`）跟踪 8 个字段，并在三条路径上拦截调度：`validatePlanGateDispatch`（`src/orchestration/loop.ts:325`）拦 Exec、`updatePlanGate`（`src/orchestration/loop.ts:361`）记状态、`shouldRequestPlanExecutionApproval`（`src/orchestration/loop.ts:591`）触发 Runtime 自己的执行批准问答（`src/orchestration/loop.ts:557`）。
- 模式识别完全依赖任务文本前缀：`isPlanOnlyTask` / `isExecuteApprovedPlanTask`（`src/orchestration/loop.ts:895`），同一份正则在 `src/claude/adapter.ts:299`、`src/codex/adapter.ts:325` 各抄一遍，用来推导只读沙箱与 `permissionMode`。
- `buildDispatchTask`（`src/orchestration/loop.ts:714`）约 60 行，其中 `Planning gate` 与 `Blocking gates` 两段是给 Orchestrator 的教程式示例；`buildAgentTask`（`src/orchestration/loop.ts:773`）再按模式追加 `execProtocol` / `reviewProtocol` / `judgeProtocol`。
- 同样的规划说明在 `agentroles.yaml`、`src/config/default-roles.ts`、`examples/item_tagging/agentroles.yaml` 里各有一份，四处内容已经开始漂移（示例里 review 明确写了 "Do not run eval during PLAN_ONLY review"，默认 roles 没有）。
- 约束：`parseDispatch` 与 result/session-log 产物路径是对外契约，`test/` 下 78 个用例中，`test/orchestration-loop.test.ts` 39 例里有 23 例在锁这套门禁行为；改造必须让 `pnpm typecheck`、`pnpm test` 全绿，且不改变 CLI 参数与产物布局。

## Goals / Non-Goals

**Goals:**

- 让"下一步做什么"完全由 Orchestrator + 角色 prompt 决定，Runtime 只做协议解析、校验与日志。
- 调度与 agent 提示收敛到最小 task：只给事实（目标、目录、历史）与返回格式。
- 净删除代码与测试分支，而不是把它们挪到别处继续维护。
- 保留可验证的确定性护栏：Judge 格式、非法 dispatch 重试、非真实指标验收拦截、强制收尾。

**Non-Goals:**

- 不改动四角色模型（orchestrator / exec / review / judge）与 backend adapter 的会话、日志、超时实现。
- 不引入新的 dispatch 字段（例如 `MODE:`），也不引入配置开关来"保留旧 plan 模式"。
- 不移除 `PermissionMode` 里的 `"plan"` 取值——它是 Claude/Codex 后端的只读权限档位，不是 MASPL 的规划流程。
- 不重写 `examples/item_tagging` 的业务验收标准（阈值、eval 口径），只删除其中的模式说明。

## Decisions

### D1 界定"plan 模式"的移除边界

移除对象是 MASPL 的规划门禁：`PlanGateState` 及其全部生产者/消费者、Runtime 自有的执行批准问答、`buildExecPlanOnlyInstruction` 注入、以及四处配置里的 `PLAN_ONLY` / `EXECUTE_APPROVED_PLAN` 指令。保留 `roles[agent].permissionMode` 与 `"plan"` 枚举值（`src/types.ts`、`src/config/roles.ts:6`）作为后端只读档位。

- 为什么：orchestrator 与 judge 的 `permissionMode: plan` 是当前唯一让它们保持无写权限的手段；删掉它会把安全属性一起删掉，属于另一件事。
- 备选：连 `permissionMode` 一起去掉 → 需要为每个角色重写工具白名单与后端档位，风险与收益不匹配，留作后续独立 change。

### D2 权限判定只看角色名 + 角色配置

删除 `src/claude/adapter.ts:299` 的 `isExecPlanOnly` 与 `src/codex/adapter.ts:325` 的同名函数。规则变为：claude `permissionMode = roles[agent].permissionMode ?? (agent === "exec" ? "acceptEdits" : "plan")`；codex `sandboxMode = agent === "exec" || agent === "review" ? "workspace-write" : "read-only"`，`networkAccess = agent === "review" || agent === "exec"`；工具集只来自 `roles[agent].tools` 与 `runtime.allowedTools` 交集。`taskInstruction` 参数保留（日志与 backend 会话可读），但不再参与权限推导。

- 为什么：任务文本是模型输出，把权限挂在它上面既可被 prompt 绕过也无法审计。
- 备选：dispatch 增加显式 `MODE: plan|execute` 字段 → 与"最小 task"目标相反，且仍要维护第二套状态机。

### D3 最小调度模板

`buildDispatchTask` 重写为固定 ~15 行模板：步数、`Goal:`、`Current working directory:`、`MASPL workspace:`、`Agent outputs so far:`、一句"决定下一个 agent 与它要执行的确切任务"、返回格式（`NEXT_AGENT: exec | review | judge | human | done` + `TASK:`）、以及 `done` 时必须说明产物位置与验证方式。原 `Planning gate` / `Blocking gates` 两段全部删除。

- 为什么：这些指引的权威来源应该是 `roles.orchestrator.prompt`；同一份规则每步重复 60 行，token 成本高且与角色 prompt 冲突时行为不可预测。
- 备选：保留精简版 bullet 指引 → 仍是第二份真相来源，四处漂移问题不变。

### D4 阻塞与澄清判断回归 prompt

删除 `requiresInitialClarification` / `hasBroadIntent` / `isVeryShortGoal`（`src/orchestration/loop.ts:524`）与 `validateExecPlanOnlyClarification`，改为在 orchestrator prompt 里明确"目标过于宽泛（缺受众、产物形态、范围、成功判据）时先 `NEXT_AGENT: human` 问范围"。`CLARIFICATION_BLOCKED` / `PERMISSION_BLOCKED` 仍作为普通输出进入历史，由 Orchestrator 归一为带选项与默认值的人工问题。

- 为什么：用"CJK 字数 ≤ 10"这类启发式判断是否需要澄清不可配置，也是误报来源。
- 备选：把启发式阈值做成 `runtime` 配置项 → 仍然在 Runtime 里维护一个模型本该做的判断。

### D5 保留确定性护栏

`validateJudgeOutput`、`validateMetricEvidenceClaim`、`buildJudgeProtocolInstruction`、非法 dispatch 一次重试、`maxTurns` 用尽后的 forced final 全部保留。`validateMetricEvidenceClaim` 去掉 `isPlanOnlyReviewTask` / `isExecuteApprovedPlanTask` 条件后，对 review / judge / exec 输出一视同仁。`validateExecExecutionFallback`（只在批准执行后触发）删除——它防的"擅自降级到 `--no-api`"由 `validateMetricEvidenceClaim` 与 Review 覆盖。

- 为什么：Judge 协议是 Runtime 唯一机器可读的判定，删掉会让 SATISFIED 语义彻底失去约束。
- 备选：Judge 也改自由文本 → 需要额外一层 LLM 归一化，与本 change 的减法方向冲突。

### D6 Agent 任务信封只保留 Judge 协议注入

`buildAgentTask` 去掉 `execProtocol` 与 `reviewProtocol`，仅保留 `judgeProtocol`，因为 Runtime 要按 D5 校验 Judge 输出格式。Review 的"怀疑者/反例构建"风格要求已经在 `roles.review.prompt` 里。

### D7 ask-human 去掉 approved-plan 特判

删除 `planExecutionApprovalMarker`、`isPlanExecutionApprovalQuestion`、`isPlanExecutionApprovalMarker` 及 `buildSelectChoices` / `initialSelectValue` / `optionScopeStartIndex` 里的相应分支（`src/tools/ask-human.ts:17`、`src/tools/ask-human.ts:244`、`src/tools/ask-human.ts:249`）。所有人工问题走统一路径：默认项 + 编号选项 + Other/custom。

- 为什么：这个特判只服务 D1 删掉的问答；留下会让任何包含"是否批准执行"字样的 Orchestrator 问题失去默认项。
- 备选：改成通用关键词识别 → 更不可预测。

### D8 配置与测试同步收敛

`agentroles.yaml`、`src/config/default-roles.ts`、`examples/item_tagging/agentroles.yaml` 同步删除模式段落，orchestrator prompt 补一句宽泛目标先问范围、exec prompt 补一句破坏性改动先确认。测试删除 plan 门禁用例（约 20 例），保留改写为反向断言（"不再拦截"），并给 dispatch 模板加行数与禁用关键词断言。

- 为什么：只改 Runtime 不改 prompt，模型仍会输出 `PLAN_ONLY` 前缀，历史里全是死文字。
- 备选：保留旧用例标 skip → 死代码继续误导读者。

## Risks / Trade-offs

- 高风险任务失去 Runtime 强制的"先批准再执行" → 缓解：prompt 明确要求破坏性/不可逆操作前 `NEXT_AGENT: human`；保留 `PERMISSION_BLOCKED` 归一化与 `approvalPolicy: "on-request"` 后端审批；若验证后仍不够，后续 change 再加 CLI 级 `--require-human-approval`，而不是恢复状态机。
- 调度 prompt 变短可能降低 Orchestrator 稳定性 → 缓解：`test/orchestration-loop.test.ts` 覆盖 done / human / 非法重试路径；上线前用 `examples/item_tagging` 目标跑一次真实运行，对比轮数与结果质量。
- Exec 立刻可写文件（不再有只读 plan 阶段）→ 缓解：写权限仍受 `roles.exec.permissionMode` 与 backend 沙箱约束，README 已声明只有 Exec 预期修改当前目录。
- 删掉近半测试可能掩盖回归 → 缓解：删除的每一例都要么改写为反向断言，要么明确记录它测的行为已不存在；`pnpm test` 用例数在 tasks 中设下限。
- 四份角色配置仍可能漂移 → 缓解：本 change 顺带在 `src/config/default-roles.ts` 与 `agentroles.yaml` 之间加一条一致性测试（禁止出现已删除的模式关键词）。

## Migration Plan

1. 单 PR 完成 Runtime + adapter + 配置 + 测试 + 文档，避免中间态。
2. 用户侧无需操作：旧 `agentroles.yaml` 仍能被 `roles.ts` 解析（多余的 prompt 文本只失去意义，不影响校验）；提示用户重新 `init-roles` 或按新 `agentroles.yaml` 删除模式段落。
3. 回滚：`git revert` 本 PR 即可，无数据/产物迁移。
4. 验证顺序：`pnpm typecheck` → `pnpm test` → `pnpm build` → `node dist/cli.js run --task-name smoke-minimal --goal "<短目标>" --roles agentroles.yaml` 观察 2–3 轮内落地。

## Open Questions

- Review 是否还需要 `workspace-write`（当前 D2 沿用现状）：只影响沙箱档位与 backend 线程复用，不改变规格与任务拆分，可在真实 eval 任务上验证后再调。
