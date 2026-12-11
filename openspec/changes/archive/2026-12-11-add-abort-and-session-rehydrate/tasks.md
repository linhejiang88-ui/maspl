# Tasks

## 1. 中止信号归 Runtime

- [ ] 1.1 为 `AgentRunParams` 增加可选 `signal: AbortSignal`；验证类型检查通过。
- [ ] 1.2 `src/claude/adapter.ts`：用 `params.signal` 派生内部 `AbortController`（监听 `abort` 时 `controller.abort()`），保留现有 `interrupted` 归一化；验证：`test/backend-agent-session.test.ts` 断言 abort 后抛 `AgentInterruptedError`、错误 `reason` 与现有 `max-turns` 情形可区分（新增 `aborted` 原因或复用现有枚举需在此定稿）
- [ ] 1.3 `src/codex/adapter.ts`：`thread.runStreamed(..., { signal })` 接 `params.signal`；验证：同一用例在 codex fake SDK 下断言 abort 传播到 stream 且返回中断错误
- [ ] 1.4 Runtime 为每次调用创建中止控制器，接入交互宽限和三分支状态机。验证完整返回正常提交并停在下一边界、确认中止入账且原步不计数、超时只记放弃事件且迟到结果被丢弃。

## 2. 会话标识跨进程续接

- [ ] 2.1 `src/logging/session-log.ts`：`createSessionLog` 读取既有 `agent-sessions.json` 并暴露（新增 `readAgentSessions()`）；保持 `runId` 幂等写入；验证：`test/run-state.test.ts` 断言同 run 目录重开时能读回上次的 `agents` 映射
- [ ] 2.2 恢复时 seed：`run.ts` 把读回的会话标识传入 `runOrchestration`，由 adapter 在首次派发该角色时使用；MUST 过滤 `source === "generated"`；验证：`test/backend-agent-session.test.ts` 断言 seed 后首轮即带 resume id、generated 条目被跳过而不报错
- [ ] 2.3 只有 provider 确认会话无效且执行未开始时才用新会话重发一次，原子替换登记并保留跨角色唯一性。验证失效 ID 可替换，下一次恢复使用新 ID，流式或执行状态不明的错误零换会话重发。
- [ ] 2.4 文档：README「工作流程」补一句恢复时会重接 backend 会话，以及会话失效时的退化行为
