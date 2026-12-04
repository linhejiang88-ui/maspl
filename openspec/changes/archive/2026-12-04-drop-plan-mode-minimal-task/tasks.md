# Tasks

## 1. Runtime 移除规划门禁

- [x] 1.1 删除 `PlanGateState`、`validatePlanGateDispatch`、`updatePlanGate`、`isPlanOnlyTask`、`isExecuteApprovedPlanTask` 及全部连带引用（`src/orchestration/loop.ts`），验证：`pnpm run typecheck` 通过且 `rg -n "PlanGateState|EXECUTE_APPROVED_PLAN" src/` 无结果
- [x] 1.2 按 D1 删除 Runtime 自有执行批准问答（`requestPlanExecutionApproval`、`applyHumanPlanExecutionApproval`、`classifyPlanExecutionApproval`、`formatPlanExecutionApprovalOutput`、`shouldRequestPlanExecutionApproval`、`isPlanExecutionApprovalLikeTask`、`formatPlanGateNotReadyBlock`、`formatPlanExecutionApprovalNotReady`、`buildPlanExecutionApprovalQuestion`），done/human 分支只保留 `askHuman` 一条路径，验证：`rg -n "askHuman" src/orchestration/loop.ts` 只出现在 `NEXT_AGENT: human` 处理中
- [x] 1.3 删除 `validateExecPlanOnlyClarification`、`requiresInitialClarification`、`hasBroadIntent`、`isVeryShortGoal`、`validateExecExecutionFallback` 及调用点（D4），验证：typecheck 通过且 `rg -n "requiresInitialClarification|validateExecExecutionFallback" src/` 为空
- [x] 1.4 按 D5 把 `validateMetricEvidenceClaim` 与规划模式解耦（去掉 `isPlanOnlyReviewTask` / `isExecuteApprovedPlanTask` 条件），并在 `test/orchestration-loop.test.ts` 补 review 与 exec 两条非 plan 路径的用例，验证：`pnpm test test/orchestration-loop.test.ts` 通过
- [x] 1.5 改写 `test/orchestration-loop.test.ts`：删除只服务 plan 门禁的用例，替换为反向断言（exec 直接执行、任务文本含 `PLAN_ONLY` 字样不再被拦截、Judge SATISFIED 后 `done` 不再触发 askHuman），验证：`pnpm test` 通过并在 PR 描述记录用例数变化与每条删除的归宿

## 2. 最小 task 模板

- [x] 2.1 按 D3 重写 `buildDispatchTask` 为不超过 20 行的最小模板（步数、目标、工作目录、workspace、历史输出、返回协议、`done` 需说明产物位置与验证方式），验证：`test/orchestration-loop.test.ts` 断言 step 1 文本含 `Goal:` / `Current working directory:` / `MASPL workspace:` / `NEXT_AGENT: exec | review | judge | human | done` 且不含 `Planning gate` / `Blocking gates`
- [x] 2.2 按 D6 精简 `buildAgentTask`：移除 `execProtocol` 与 `reviewProtocol` 注入并删除 `buildExecPlanOnlyInstruction`、`buildReviewGuidanceInstruction`，只保留 `judgeProtocol`，验证：新增断言 review 任务文本不含 Runtime 注入的 Review 指引、judge 任务文本含 `SATISFIED` 协议
- [x] 2.3 保留 `buildDispatchRetryTask` 并补断言它只含 `Previous output:` 与返回格式，验证：`test/orchestration-loop.test.ts` 非法 dispatch 重试两条用例（重试成功 / 重试仍失败抛错）通过

## 3. Backend adapter 权限推导

- [x] 3.1 按 D2 删除 `src/claude/adapter.ts` 的 `isExecPlanOnly` 及 `allowedToolsForAgent`、`permissionModeForAgent` 中的 plan-only 分支，改为只读角色配置与角色默认，验证：`pnpm test test/backend-agent-session.test.ts` 通过（含更新后的 exec 权限断言）
- [x] 3.2 按 D2 删除 `src/codex/adapter.ts` 的 `isExecPlanOnly`，让 `sandboxForAgent` 与 `networkAccessForAgent` 只按角色推导，验证：新增用例断言 exec 任务以 `workspace-write` + 网络运行，且任务文本以 `PLAN_ONLY` 开头时沙箱不变
- [x] 3.3 复核 `src/codex/adapter.ts:33` 的线程缓存分支在推导结果变化时按新配置重建，验证：新增或改写用例覆盖"缓存沙箱模式与当前推导不一致时重建线程"

## 4. ask-human 归一

- [x] 4.1 按 D7 删除 `src/tools/ask-human.ts` 的 `planExecutionApprovalMarker`、`isPlanExecutionApprovalQuestion`、`isPlanExecutionApprovalMarker` 及 `buildSelectChoices`、`initialSelectValue`、`optionScopeStartIndex` 中的特判，验证：`pnpm test test/ask-human.test.ts` 通过（approved-plan 专例删除，统一"默认项 + 编号选项 + Other/custom"路径有断言覆盖）

## 5. 角色配置与示例

- [x] 5.1 更新 `src/config/default-roles.ts`：四个角色 prompt 删除 `PLAN_ONLY` / `EXECUTE_APPROVED_PLAN` 段落，orchestrator 补"目标宽泛时先 `NEXT_AGENT: human` 确认受众/产物/范围/成功判据"，exec 补"不可逆改动前先确认"（D4、D8），验证：`node dist/cli.js init-roles` 在临时目录生成的 `agentroles.yaml` 不含 `PLAN_ONLY`
- [x] 5.2 同步更新 `agentroles.yaml` 与 `examples/item_tagging/agentroles.yaml` 的对应段落，验证：`rg -n "PLAN_ONLY|EXECUTE_APPROVED_PLAN" agentroles.yaml examples/` 为空

## 6. 文档与一致性

- [x] 6.1 更新 `README.md` 与 `README-EN.md` 的多 Agent 流程与说明小节：人工确认统一由 `NEXT_AGENT: human` 触发，不再存在 Runtime 执行批准门，验证：`rg -in "执行批准|execution approval|PLAN_ONLY" README.md README-EN.md` 无过时描述残留
- [x] 6.2 在 `test/roles.test.ts` 增加一致性断言：内置默认 roles 与仓库 `agentroles.yaml` 均不含已删除的模式关键词，且 `permissionMode` 枚举仍拒绝未知取值，验证：`pnpm test test/roles.test.ts` 通过

## 7. 集成验证

- [x] 7.1 运行 `pnpm run typecheck && pnpm test && pnpm run build`，验证：三条命令退出码均为 0
- [ ] 7.2 用短目标冒烟（本机未完成：内核禁止非特权 userns，Codex `bwrap` 沙箱内任何命令都失败，Exec 返回 PERMISSION_BLOCKED 后由 Orchestrator 转 `NEXT_AGENT: human`，需在允许 userns 的环境重跑）
  已验证部分：step 1 直接 `NEXT_AGENT: exec` 派发实现任务、无 `Runtime blocked`、人工问题按统一选项路径渲染 `node dist/cli.js run --task-name smoke-minimal --goal "把 README 的运行示例改成 pnpm 命令" --roles agentroles.yaml`，验证：日志中 4 轮内出现 `NEXT_AGENT: done`，`result.md` 说明产物路径与验证方式，且 session 日志无 `Runtime blocked` 字样

## Workflow follow-up

- 用户确认方案后进入 apply 工作流实施；实现完成并验证通过再 `openspec archive` 同步主 specs。
