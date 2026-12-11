# Proposal

## Why

每次 handoff 都把 `outputs[]` 的全部历史**全文**拼进 prompt，总成本随步数平方增长，`handoff.md` §6 已把它记为已知特点（"历史全量传递，没有截断"）。按 30 步、每条产出 2000 字符估，最后一步的 Supervisor prompt 约 58k 字符，整轮累计约 900k；再叠加"Codex 每次调用都把角色 prompt 放在任务前重发"，实际常数更大。同时第 n 步要在 n−1 条全文里找"现在卡在哪"，信噪比随步数下降。

更根本的问题是**历史条目没有类型**。Runtime 明明在写入时就知道每条是正常产出、被拦、中断、权限阻塞还是裁决，但落到 `outputs[]` 里只剩 `(agent, task, output)` 一段文本，下游只能读文字猜：

- `handoffStatus` 是个局部变量，只用于写 trace，push 进历史时被丢弃；"中断"和"权限阻塞"都记成 `failed`，账本里唯一区别是 output 开头的哨兵字符串。
- `validateDispatchPrerequisites` 用 `output.trim().length > 0` 判定"有上游产出"，于是被权限阻塞的 Builder 也算有产出，Critic 会去评审一段 `PERMISSION_BLOCKED` 文本——而 `requireUpstreamOutput` 的设计意图正是防止评审凭空编造。
- `summarizeResultForHuman` 取 Builder/Critic 各自最新的非空产出，可能把 `PERMISSION_BLOCKED` 当作结果摘要交给人工。

另外，`isPermissionBlockedError` 用词表正则猜 provider 的措辞，测试只钉住了 `"operation not permitted: sandbox denied the write"` 一条；换措辞、换单复数都会静默改变分类。

## What Changes

- `AgentOutput` 增加 `index`、`kind`、`status`、`outputPath`。`kind` 取值 `agent_output` / `judge_retry` / `human_answer` / `runtime_block` / `blocked` / `interrupted`，`status` 取值 `completed` / `failed`。中断与权限阻塞 MUST 分别记为 `interrupted` / `blocked`。
- 新增单一出口 `recordOutput()`：6 处 `outputs.push` 全部改为经它写入，`kind` 不允许在调用点各自构造。删除局部变量 `handoffStatus`，会话日志的 handoff status 改由条目派生。
- 每条历史产出落盘到 `<workspace>/.maspl/runs/<run-id>/outputs/<index>-<agent-slug>.md`，内容为完整 output 原文加 `kind` / `status` 头部，不截断。文件路径写入 `AgentOutput.outputPath`。落盘 MUST 是尽力而为：写入失败时条目仍进入历史（序号连续）、运行不终止、`outputPath` 留空，清单渲染对无路径条目退回全文。`AgentOutput.outputPath` 因此为可选字段。
- `runtime` 新增 `contextMode: "full" | "manifest"`（默认 `full`）与 `manifestRecentK`（默认 `3`）。
- `manifest` 模式下历史段落改为清单：最近 K 条与"未闭合"条目展开全文，其余每条一行（序号、角色、kind、status、单行摘要、绝对路径）。未闭合 = 其后没有同 agent `completed` 产出的 `blocked` / `interrupted`，或最新一条 Judge 裁决。摘要由确定性规则生成，不调用模型。
- 强制收尾提示（`buildForcedFinalTask`）MUST 固定使用 `full`，不受 `contextMode` 影响。
- claude adapter 把产出目录加入 `additionalDirectories`，使 agent 能读 cwd 之外的文件；MUST NOT 通过放宽 `permissionMode` 实现。
- 新增 `PermissionBlockedError`：两个 adapter 在已有的错误归一化处（`normalizeCodexError` / `normalizeClaudeError`）抛出它，`loop.ts` 的权限判定从词表正则改为 `instanceof`。这**不消除**文本嗅探，只是把判定从 Runtime 收敛到 adapter、并把词表收窄到强特征：`operation not permitted`、`EACCES` / `EPERM`、`permission denied`、`read-only file system`、以及 `sandbox` 与拒绝类动词同现。`denied` / `not allowed` / `forbidden` / `approval` 这类泛用词 MUST NOT 单独构成阻塞判定——它们在配额、鉴权、计费错误里同样高频，误判会把不可恢复的故障降级成 `blocked` 并继续运行。转换后的错误 MUST 通过 `cause` 保留原始错误。
- **BREAKING**（仅影响 `requireUpstreamOutput: true` 的项目）`validateDispatchPrerequisites` 的"有上游产出"判定改为 `status === "completed"`：被阻塞或中断的 Builder 不再算有效上游。
- **BREAKING**（仅影响 Judge 连续两次不合规的升级路径）`summarizeResultForHuman` 只取 `kind === "agent_output" && status === "completed"` 的最新条目。
- 不改 `session.md` 的格式、不改 `full` 模式下的渲染文本、不改 `agentroles.yaml` 里 supervisor 的 prompt（它现在靠读 `PERMISSION_BLOCKED` 字样识别阻塞，改它会影响用户自定义配置）。

## Capabilities

### New Capabilities

- `run-artifacts`: 定义一次运行的产出文件布局、命名与内容契约。

### Modified Capabilities

- `agent-orchestration`: 历史条目带 `kind` / `status` 并由单一出口记录；新增"未闭合"判定规则；上游产出与人工摘要的判定依据从"文本非空"改为 `status`。
- `dispatch-task-template`: 历史输出渲染分 `full` 与 `manifest` 两种模式；`full` 模式保持现有文本逐字不变；强制收尾固定 `full`。
- `backend-agent-execution`: `manifest` 模式下 adapter MUST 保证 agent 可读产出目录。

## Impact

- 代码：`src/orchestration/types.ts`、`src/logging/session-log.ts`、`src/orchestration/prompts.ts`、`src/orchestration/loop.ts`、`src/config/roles.ts`、`src/claude/adapter.ts`、`src/backend/errors.ts`
- 配置：`agentroles.yaml` 与示例可新增 `runtime.contextMode` / `runtime.manifestRecentK`（可选，缺省为 `full`）
- 测试：新增 `test/manifest-context.test.ts`；`test/orchestration-loop.test.ts` 需补 manifest 模式用例，现有 5 处历史格式断言在 `full` 默认下不受影响
- 文档：`handoff.md`、`README.md`、`README-EN.md`
- 不影响：Codex 沙箱配置（其 `read-only` / `workspace-write` 限制写而非读，需实测确认）、Judge 裁决校验、调度协议、`session.md` 格式、artifact 的 `result.md` 路径
- 行为影响：默认 `contextMode: full` 时 prompt 文本与今天逐字一致，但**新增一次写盘**——这是唯一新增的失败模式，已按"尽力而为"处理（落盘失败不终止运行、条目照常入账、清单退回全文）；开启 `manifest` 后 prompt 体积显著下降，agent 需按路径读取细节
- 成本预期：30 步场景下累计 prompt 从约 900k 字符降到约 150k（K=3），且步数越多差距越大；内存中的 `outputs[]` 仍保留全文

## Known Limitations

- **Claude 侧的权限阻塞多数不会变成 `blocked`。** SDK 更常以 `SDKResultError`（带 `permission_denials[]`）返回而不是抛错，而 `extractResult` 只读 `result` 字段，这条路径下会得到 `undefined`，被记成 `agent_output` + `completed` + `(no output)`。同一原因使 `error_max_turns` 不会转成 `AgentInterruptedError`。正确的修法是在 result 消息处按 `subtype` 与 `permission_denials` 判定，本 change 不做；在此之前 Claude 的 `blocked` 只覆盖 SDK 主动抛错的场景。
- **Codex 的读权限已由上游源码确认，但未在真实 Codex 进程内冒烟。** `read_only()` 与 `workspace_write_template()` 的 entries 都含 `Root: Read`，两者 `has_full_disk_read_access` 为 `true`，`seatbelt.rs` 据此生成 `(allow file-read*)`——即 `read-only` / `workspace-write` 只收窄写，cwd 之外的产出目录可读。本机 `codex sandbox` 无法应用沙箱（`sandbox_apply: Operation not permitted`），所以 macOS seatbelt 与 Linux bubblewrap 的真实冒烟仍待执行（tasks 3.5）。在此之前 `contextMode` 保持默认 `full`。
- Codex 没有可用的结构化错误信号：`@openai/codex-sdk` 的类型只暴露 `sandboxMode` / `approvalPolicy` 两个配置字段，没有 turn 事件类型，所以 Codex 侧仍依赖收窄后的词表兜底。
