# Proposal

## Why

MASPL 把"先出计划、再批准执行"的 plan 流程硬编码进了 Runtime：`src/orchestration/loop.ts` 靠任务文本前缀（`^PLAN_ONLY` / `^EXECUTE_APPROVED_PLAN`）推断模式，并用一套状态机（`planVersion` / `reviewPassed` / `judgePassed` / `humanApprovedPlanVersion` …）拦截 Exec 调度；同时 `buildDispatchTask` 在每次调度 prompt 里内嵌 60+ 行规划门说明与示例。

结果是角色职责不再由 `agentroles.yaml` 的 prompt 决定，而是由 Runtime 的字符串匹配决定；loop 里约三分之一代码与一半以上测试只服务这套门禁；Orchestrator 每一步都重复携带与角色 prompt 重复且会漂移的指引；而绝大多数目标是"一个最小 task 就能直接执行"的短任务，却被强制多走 plan → review → judge → 人工批准 4 层。

## What Changes

- **BREAKING** 移除 Runtime 规划门禁：删除 `PlanGateState`、`validatePlanGateDispatch`、`updatePlanGate`、`isPlanOnlyTask`、`isExecuteApprovedPlanTask` 及 PLAN_ONLY 相关的校验、拦截文案与提示构造，Exec 直接执行 Orchestrator 交下来的任务。
- **BREAKING** 移除 Runtime 自有的"执行批准"人工问答（`requestPlanExecutionApproval` 及 approve/deny/modify 分类、`ask-human` 里的 approved-plan 标记识别）；人工确认统一只走 Orchestrator 的 `NEXT_AGENT: human`。
- **BREAKING** 移除 `buildDispatchTask` 中的规划门说明与示例段落，调度 prompt 收敛为最小 task：目标 + 工作目录 + 历史输出 + 返回协议；`buildAgentTask` 同步去掉按模式注入的 `execProtocol` 长指引。
- 保留确定性校验：Judge 输出协议校验、`CLARIFICATION_BLOCKED` / `PERMISSION_BLOCKED` 归一为人工问题、非法 dispatch 一次重试、`maxTurns` 用尽后的 forced final。
- 后端 adapter 不再按 `PLAN_ONLY` 前缀推导只读沙箱与 `permissionMode`，改为只按角色本身与角色配置决定。
- `agentroles.yaml`、`src/config/default-roles.ts`、`examples/item_tagging/agentroles.yaml` 删除 PLAN_ONLY / EXECUTE_APPROVED_PLAN 段落，改写为"直接执行 + 完成前必须有真实验证证据"的最小 task 指引。
- 删除或改写只服务 plan 门禁的测试用例，并补充最小调度 prompt 的新断言。

## Capabilities

### New Capabilities

- `agent-orchestration`: 四角色调度循环——dispatch 协议解析与容错、人工与权限阻塞信号处理、Judge 协议校验、正常结束与预算耗尽收尾（不再包含规划门禁）。
- `dispatch-task-template`: Runtime 发给 Orchestrator 与各 Agent 的 prompt 组装契约，即"最小 task"形式及其内容边界。
- `backend-agent-execution`: claude / codex adapter 如何按角色与角色配置决定 permissionMode、沙箱写权限、工具集与网络访问。

### Modified Capabilities

- 无。`openspec/specs/` 目前为空，本 change 建立这三个能力的首批基线。

## Impact

- 代码：`src/orchestration/loop.ts`（预计净减 ~350 行）、`src/claude/adapter.ts`、`src/codex/adapter.ts`、`src/tools/ask-human.ts`、`src/config/default-roles.ts`、`src/types.ts`。
- 配置与示例：`agentroles.yaml`、`examples/item_tagging/agentroles.yaml`。
- 测试：`test/orchestration-loop.test.ts`（39 例中 23 例与 plan 门禁绑定）、`test/ask-human.test.ts`、`test/backend-agent-session.test.ts`、`test/session-log.test.ts`。
- 行为：简单任务从 ≥5 轮降到 2–3 轮即可落地；代价是高风险任务不再有 Runtime 强制的 plan 审批，需在角色 prompt 里要求 Orchestrator 主动用 `NEXT_AGENT: human` 取得范围与风险确认。
- 无新增依赖；CLI 参数（`--task-name` / `--goal` / `--roles` / `--backend` / `--max-turns` / `--timeout-ms`）与产物路径不变。
