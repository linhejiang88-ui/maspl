# Proposal

## Why

`add-run-state-and-interactive-shell` 交付了状态账本、停等与跨进程恢复，但刻意留了两件事在外面：真正**打断**运行中的 backend 调用，以及重接 backend 会话。它们与本 change 的关系是"能力补全"，不是同一个交付切片——混在一条 change 里会让已生效的 requirement 长期停在未实现状态，也让第 1 组的零行为变更无法独立合并。

现状两条都卡在同一处：中止信号与线程表都归 adapter 私有。

- `src/codex/adapter.ts` 与 `src/claude/adapter.ts` 各自在调用函数内部 `new AbortController()`，Runtime 拿不到句柄。所以交互模式的 Ctrl-C 只能"放弃等待"，不能真正终止 Agent，后台调用会继续烧配额并可能继续改工作目录。语义上这是必须诚实标注的降级（账本里写"可能仍在后台执行"），但它不该是终态。
- 两个 adapter 的会话表是进程内闭包（`codex/adapter.ts:35` 的 `threads`、`claude/adapter.ts:19` 的 `sessionIds`），`agent-sessions.json` 只写不读。恢复后同一角色的新调用会新建会话，丢掉原线程的上下文——虽然完整历史随 prompt 重放能兜住正确性，但等于每次都付一遍冷启动，且原线程里未被重放的中途探索（读了哪些文件、试过哪些命令）全部丢失。

## What Changes

- `AgentRunParams` 增可选 `signal: AbortSignal`；两个 adapter MUST 用它构造内部 `AbortController`，MUST NOT 再各自 `new` 而不暴露。收到中止后 MUST 抛 `AgentInterruptedError`（沿用现有类型），使该步在账本中记为 `interrupted` 而不是未知失败。
- 交互模式 Ctrl-C 先发信号并等待有限宽限期。完整结果正常提交，确认中止记 `interrupted` 并停在原步，超时记 `attempt_aborted` 并丢弃迟到结果。通过本 change 的 `interactive-shell` delta 更新一期命令语义。
- `agent-sessions.json` 从只写变读写：`createSessionLog` 读回既有记录并暴露给 Runtime，恢复时 seed 进 adapter 会话表（Claude 走 `resume` 选项、Codex 走 `resumeThread`，两条路都已存在）。
- seed MUST 过滤 `source === "generated"` 的占位标识（`session-log.ts:401`）：那是 Runtime 自己编的 id，拿去 resume 必崩。
- 只有 provider 确认旧会话失效且调用未开始执行时，才新建会话并重新发起调用。成功登记后原子替换该角色的旧 ID，执行状态不明的错误按既有策略处理。

## Capabilities

### Modified Capabilities

- `backend-agent-execution`: 中止信号归属从 adapter 私有改为 Runtime 传入；会话标识跨进程可续接，并规定占位标识必须跳过。

- `interactive-shell`: 更新交互中断的三种结果及其步数和重发语义。

## Impact

- 代码：`src/backend/types.ts`、两个 adapter、`src/logging/session-log.ts`（读回会话）、`src/orchestration/loop.ts`（传入 signal、seed 会话）。
- 依赖：`add-run-state-and-interactive-shell` 的交互 shell 和跨进程恢复先落地；本 change 只在其之上补信号与会话。
- 测试：`test/backend-agent-session.test.ts` 扩展 seed 用例；新增 abort 用例。
- 风险：中止语义涉及两个 provider 的 SDK，行为不完全一致（Claude SDK 支持 `abortController`，Codex 的 `runStreamed` 支持 `signal`，但线程是否可复用需实测）。若某一侧不可靠，MUST 该侧退回"宽限期后放弃等待"，MUST NOT 假装已中止。
