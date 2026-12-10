# Tasks

## 1. 产出落盘（行为零变化）

- [x] 1.1 `src/logging/session-log.ts`：`SessionLog` 增加 `outputsDir` 与 `writeAgentOutput(params): Promise<string>`，`createSessionLog` 里 `mkdir(path.join(dir, "outputs"), { recursive: true })`；文件名为 `<index>-<slug>.md`，slug 由角色名派生（`Builder Agent` → `builder`）；验证：`node_modules/.bin/vitest run test/manifest-context.test.ts` 断言 3 步运行生成 3 个文件、序号连续、`Builder Agent` 的文件名含 `builder`
- [x] 1.2 文件内容写 `kind` / `status` / `Task:` / `Output:`，output 为 `undefined` 时写 `(no output)`，长文本不压缩；验证：`test/manifest-context.test.ts` 断言 200KB 输出无 `[compressed:` 标记、空输出文件存在
- [x] 1.3 `src/orchestration/types.ts`：`AgentOutput` 增加 `index` 与 `outputPath`；`src/orchestration/loop.ts` 新增 `recordOutput()`，6 处 `outputs.push` 全部改为经它写入（`loop.ts` 原 86 / 97 / 128 / 286 / 301 / 359 行）；验证：`rg "outputs\.push" src/orchestration` 只剩 `recordOutput` 内部一处；`node_modules/.bin/vitest run` 全绿
- [x] 1.4 渲染路径不变：`prompts.ts` 的 `formatAgentOutputs` 保持现有文本，仅改为读新字段；验证：`test/orchestration-loop.test.ts` 的 `:916`、`:1033`、`:1034`、`:1365`、`:956`、`:1245` 六处断言不改动即通过
- [x] 1.5 落盘失败不终止运行：`recordOutput` 捕获 `writeAgentOutput` 异常，条目照常入账、`outputPath` 留空、写 `Agent Output Write Failed` 告警（告警失败不再抛）；`shouldExpand` 对 `outputPath` 为空的条目退回全文；验证：`test/manifest-context.test.ts` 注入 `ENOSPC` 后断言 `runOrchestration` 正常返回 `Done.`、下一次 prompt 仍含 `## 1. Builder Agent` 与其输出、产出目录为空、`session.md` 含告警；manifest 用例断言失败条目展开全文、有路径条目仍为索引行、prompt 不含 `(not persisted)`

## 2. 类型化与语义修正

- [x] 2.1 `src/orchestration/types.ts`：增加 `AgentOutputKind`（`agent_output` / `judge_retry` / `human_answer` / `runtime_block` / `blocked` / `interrupted`）与 `AgentOutputStatus`（`completed` / `failed`），`AgentOutput` 增加 `kind` / `status`；6 处调用点按 proposal 的映射表填值；验证：`npm run typecheck` 通过，`test/manifest-context.test.ts` 断言 6 类 kind 各至少一例
- [x] 2.2 `src/orchestration/loop.ts`：`recoverAgentFailure` 返回值从 `{output, summary}` 扩为 `{output, summary, kind}`，中断返回 `interrupted`、权限阻塞返回 `blocked`；验证：`test/manifest-context.test.ts` 断言两类条目的 `kind` 不同、`status` 同为 `failed`
- [x] 2.3 `src/orchestration/loop.ts`：删除局部变量 `handoffStatus`，handoff trace 的 status 由 `recordOutput` 返回的条目派生；验证：`rg "handoffStatus" src` 无结果，`test/orchestration-loop.test.ts` 中 `Builder Agent was interrupted (max-turns)` 与权限用例的日志断言仍通过
- [x] 2.4 **BREAKING** `src/orchestration/loop.ts`：`validateDispatchPrerequisites` 的 `hasAgent` 判定改为 `status === "completed"`；验证：`test/manifest-context.test.ts` 断言只有被阻塞 Builder 时派 critic 被拒、有完成 Builder 时正常派发
- [x] 2.5 **BREAKING** `src/orchestration/prompts.ts`：`summarizeResultForHuman` 只取 `kind === "agent_output" && status === "completed"` 的最新条目；验证：`test/manifest-context.test.ts` 断言人工升级问题里不出现 `PERMISSION_BLOCKED` 文本
- [x] 2.6 `src/backend/errors.ts` 新增 `PermissionBlockedError`，两个 adapter 的 `normalizeCodexError` / `normalizeClaudeError` 在识别到权限或沙箱拒绝时抛出它；`loop.ts` 的 `isPermissionBlockedError` 改为 `instanceof` 判定并删除正则；验证：`test/backend.test.ts` 断言权限用例抛 `PermissionBlockedError`，`rg "isPermissionBlockedError" src` 只剩 `instanceof` 分支
- [x] 2.7 收窄 `isPermissionBlockedMessage` 到强特征（`operation not permitted`、`EACCES`/`EPERM`、`permission denied`、`read-only file system`、`sandbox` 与拒绝类动词同现），`PermissionBlockedError` 用 `cause` 保留原始错误；验证：`test/backend.test.ts` 断言 429/quota、`API key not allowed`、`not allowed on this plan`、`forbidden`、`approval`、`credit balance` 六类错误 MUST NOT 抛 `PermissionBlockedError`，并断言 `cause` 是原始错误实例、保留 `name` 与自定义字段

## 3. 清单渲染与可读性

- [x] 3.1 `src/config/roles.ts`：`runtime` schema 增加 `contextMode: z.enum(["full","manifest"]).default("full")` 与 `manifestRecentK: z.number().int().positive().default(3)`，并同步补进 `runtime` 的整块 `.default({...})` 字面量；验证：`node_modules/.bin/vitest run test/roles.test.ts` 断言缺省值为 `full` 与 `3`、非法枚举被拒
- [x] 3.2 `src/orchestration/prompts.ts`：`formatAgentOutputs` 拆为 `formatAgentOutputsFull` 与 `formatAgentOutputManifest(outputs, recentK)`，新增 `shouldExpand()` 与确定性摘要 `summarizeOutputForManifest()`；`buildDispatchTask` / `buildAgentTask` 按 `contextMode` 分支，`buildForcedFinalTask` 固定 `full`；验证：`test/manifest-context.test.ts` 断言 5 条历史时最近 3 条全文、前 2 条为含绝对路径的索引行、段落开头含读取约束、强制收尾用 full
- [x] 3.3 `src/claude/adapter.ts`：SDK 选项增加 `additionalDirectories: [params.log.outputsDir]`；验证：`test/backend-agent-session.test.ts` 断言 `manifest` 模式下传入该目录且 `permissionMode` 未变
- [x] 3.4 确认 Codex 在 `read-only` 与 `workspace-write` 下可读 cwd 之外的产出目录。依据：`codex-rs/protocol/src/permissions.rs` 中 `read_only()` 的 entries 为 `[Root: Read]`、`workspace_write_template()` 为 `Root: Read` + 若干可写根，两者 `has_full_disk_read_access` 均为 `true`；`codex-rs/sandboxing/src/seatbelt.rs` 据此生成 `(allow file-read*)`。即两种模式都只收窄**写**。默认配置下 `codex doctor` 报 `denied-read rules 0`。Codex 侧因此不需要 `additionalDirectories` 等价配置，已在 `src/codex/adapter.ts` 注释说明依据
- [ ] 3.5 真实环境冒烟（macOS seatbelt 与 Linux bubblewrap 各一次）：`cd <workingDirectory> && codex sandbox -c sandbox_mode='"read-only"' -- cat <workspace>/.maspl/runs/<run-id>/outputs/1-builder.md` 能输出文件内容；再跑一轮 `contextMode: manifest`，确认 Critic 读到 Builder 产出，而不是在输出里上报"读不到"。失败时把 `createSessionLog` 的 `outputsDir` 移到 `<workingDirectory>/.maspl/` 并更新 `run-artifacts` spec

> 3.4 已从上游源码确认读权限，但**没有在真实 Codex 进程内冒烟**：本次环境的 `codex sandbox` 报 `sandbox_apply: Operation not permitted`，连 `read-only` 都无法应用，因此 3.5 仍需在可用环境执行。在此之前 `contextMode` 保持默认 `full`，manifest 只在显式开启时生效。

## 4. 文档与归档

- [x] 4.1 `handoff.md`：§3.1 补 manifest 渲染格式与"未闭合"判定，§6 的"历史全量传递"改为按 `contextMode` 描述
- [x] 4.2 `README.md` 与 `README-EN.md`：配置一节补 `runtime.contextMode` / `runtime.manifestRecentK`，产出文件一节补 `outputs/` 目录
- [ ] 4.3 同步主 specs：`agent-orchestration`、`dispatch-task-template`、`backend-agent-execution` 合并 delta，新增 `run-artifacts`
- [ ] 4.4 archive 本 change

> 4.3 / 4.4 留给归档时一次做完：本地没有 openspec CLI，手工合并 delta 容易和 `openspec archive` 的结果不一致，建议在 change 通过评审后用 CLI 执行。代码与测试已完成，delta 内容与实现一致。
