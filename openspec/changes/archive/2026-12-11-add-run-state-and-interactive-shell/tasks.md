# Tasks

## 1. 状态账本与写前日志（行为零变化）

- [ ] 1.1 新增 `src/orchestration/state.ts`：定义 `RunState`、`LedgerEntry`、`LoopEvent`（字段见 proposal）。**`attemptId` 进 `LedgerEntry` 本身，不另建 `attempts[]` 表**（双源，重放只有一边落盘就判不出归属）；`breaker` 放在顶层随快照持久化；`cursor.phase` 只有 `running` / `dispatching` / `awaiting_human`，**不含 `paused` / `finished`**（`pending` / `exit` 已是唯一权威）；验证：`npm run typecheck` 通过
- [ ] 1.2 新增 `src/orchestration/run-state.ts`：`appendJournal(dir, event)`（单行 JSON + flush）、`writeSnapshot(dir, state)`（`run-state.json.tmp` → `rename`）、`replayRunState(dir)`（最后快照 + 其后 journal；末行不完整则丢弃；按 `index` 去重，保留已提交条目；冲突标记为不一致）；验证：`test/run-state.test.ts` 断言——写 5 条后截断末半行仍恢复前 4 条、快照落后于 journal 时以 journal 尾部为准、乱序 index 去重、**`writeSnapshot` → `JSON.parse` → `deepStrictEqual` 与原对象一致（含条目上的 `attemptId` 与 `breaker`，钉住 JSON 安全性）**
- [ ] 1.3 `src/orchestration/loop.ts`：`runOrchestration` 改为 `orchestrationSteps(params, initialState?)` async generator；**四处都必须经过同一个 `yield`**——`done` 提前 `return`（`:84`）、人工派发 `continue`（`:96`）、上游缺失拦截 `continue`（`:109`）、**`for` 循环走完后、强制收尾调用之前（`:160-167`，非迭代出口）**；第四处要 yield 一个"预算耗尽"事件并接收命令（`extend` 回循环继续、`stop` 才进收尾），同一次耗尽只交付一次；终态由 `return` 值交付；`runOrchestration` 保留为全速消费封装；验证：`test/orchestration-loop.test.ts` + `test/manifest-context.test.ts` 全绿且不改任何断言；新增断言：四种出口各产生一次边界事件，且预算耗尽事件发生在收尾调用之前（用 fake backend 断言收尾调用次数为 0 直到收到 `stop`）
- [ ] 1.4 挂点接线：`loop.ts:545 recordOutput` 内追加 `output_committed`（只写 `outputPath` + `summary`，不内联全文）；**`summary` 复用 `prompts.ts` 的清单摘要函数（`summarizeOutputForManifest` 现为私有，需导出；同一取行规则与截断上限）**，且 `formatAgentOutputIndex` 改读条目 `summary` 字段——不改的话未回填条目会被渲染成 `(no output)`；`invokeAgent` 内追加 `dispatch_started`（带 `site` 与 `attemptId`）；每步末 `step_closed` + 快照；验证：`rg "\.runAgent\(" src/orchestration/loop.ts` 只剩 `invokeAgent` 内部一处；`test/run-state.test.ts` 断言 3 步运行产生 3 个 `step_closed`、四种 `site` 都记录开始和结束，含无历史条目的调度调用、快照里的 `summary` 等于正文在场时渲染出的索引行文本
- [ ] 1.5 journal 写失败尽力而为（**只保证内存账本不丢**）：写模块接受可注入的文件操作接缝（`append` / `write` / `rename`），测试注入只让 journal 抛 `ENOSPC`、`session.md` 仍可写；验证：`test/run-state.test.ts` 注入后断言运行正常返回、`state.ledger` 完整、告警可见；**并断言对账生效**——预置一个 `outputs/3-builder.md` 而账本只有 2 条时，重放后从文件头重建第 3 条并标 `inconsistent`；另验证账本仅有序号 1、3、4 时能重建序号 2
- [ ] 1.6 `src/orchestration/types.ts`：`JudgeDecisionRecord` 增加 `round` / `step` / `attemptId` / `supersedes?`；`decisions[]` 追加保存每条有效裁决，**最新裁决 = `decisions.at(-1)`**，不另存字段；人工代裁被后续机器裁决取代时落一条 `Agent Event`；验证：`test/run-state.test.ts` 用 `NOT_SATISFIED → builder → SATISFIED` 断言台账两条、末条为 `SATISFIED`、第 4 步 dispatch prompt 含 `SATISFIED`、manifest 展开末条 `outputIndex` 指向的产出
- [ ] 1.7 `RunState.budget.calls`：`{ attempted, retried, failedByClass }` 由 `invokeAgent` 累加，恢复时沿用快照值；验证：断言重试两次后 `retried === 2`、恢复后继续累加

## 2. 错误分级与状态机（开始改变终止行为）

- [ ] 2.1 `src/backend/errors.ts` 新增 `BackendTransientError` + `classifyBackendError(error)`：只认强特征（`429`、`5xx`、`ETIMEDOUT`/`ECONNRESET`/socket hang up、`rate limit`/`quota`/`credit balance`、结构化 HTTP 状态码），未匹配归 `fatal`；验证：`test/backend.test.ts` 断言瞬时与鉴权错误分类、`"model not found"` 与配置错误 MUST NOT 命中、`cause` 保留原始错误
- [ ] 2.2 两个 adapter 在既有归一化处抛出该类型；验证：`rg "BackendTransientError" src` 命中 errors.ts + 两个 adapter
- [ ] 2.3 `runtime.retryPolicy`：`{ maxAttemptsPerStep: 3, backoffMs: [30000, 120000, 300000], circuitThreshold: 3 }`，补进整块 `.default({...})`；`maxAttemptsPerStep` 是**单步共享上限**；验证：`test/roles.test.ts` 断言缺省值、非法枚举与负数被拒
- [ ] 2.4 新增 `src/orchestration/invoke-agent.ts`：`invokeAgent(params, site, buildArgs)` 单一出口，负责 `dispatch_started`、`attemptId`、退避重试、分类与站点策略；4 个调用点（`:121` `:161` `:296` `:424`）全部改走它；验证：`rg "\.runAgent\(" src/orchestration/loop.ts` 只剩一处
- [ ] 2.5 `site: "dispatch"` 策略：与 `requestDispatch` 的 2 次协议重试**共享单步上限**；耗尽后交互置 `pending{kind:"error",code:"backend-transient"}` 且**不写 ledger 条目**，无人值守写 `exit{reason:"backend_unavailable"}`；验证：恒 429 时该步总调用次数 ≤ 单步上限、账本长度与停止前一致、交互路径进程存活、无人值守路径 `exit.reason === "backend_unavailable"` 且无 `pending`
- [ ] 2.6 `site: "agent"` / `"judge_retry"` 策略：前者记 `runtime_block` 交回 Supervisor，**该条目不构成闭合**（不推进游标、不计步，因此"记阻塞条目 + 重发同一步"合法，会出现同 `step` 不同 `index` 的两条）；后者汇入 `settleJudgeDecision` 的升级人工出口、MUST NOT 抛出；验证：builder 恒失败时运行仍返回 final result 且含 runtime_block，且 `stepsUsed` 未因此增加；judge 重试恒失败时进入升级提问，账本不留"有协议失败反馈、无裁决条目"的中间态
- [ ] 2.7 `site: "forced_final"` 兜底：不消耗重试；失败时用 `prompts.ts` 的**确定性摘要**写 `result.md`，再按状态机落 `pending` 或 `exit`（`pending` 与 `exit` MUST NOT 并存）；验证：预算耗尽 + 收尾调用抛错时 `result.md` 仍存在且引用最后一条 Builder 产出；交互路径为 `pending`、无人值守路径为 `exit{budget_exhausted}`；断言两者不同时出现
- [ ] 2.8 断路器（跨进程闸门）：`breaker.consecutiveDispatchFailures` 随快照持久化并在恢复时继承，一次有效调度或其它 backend 调用成功即清零；达 `circuitThreshold` 后交互给 `pending{requiresForce}`、无人值守**拒绝自动续跑**并要求 `--force`；验证：`test/run-state.test.ts` **跨 3 次 resume 累计**——首轮 1 次失败 + `exit{backend_unavailable}`，二次/三次 resume 各再失败 1 次，第四次 resume 被拒（不再发起 backend 调用）；另断言中间任一次成功使计数归零、`--force` 只放行一次调度（保留正常重试额度，耗尽后计数继续增长）
- [ ] 2.9 `loop.ts:440`：两次调度不合规改置 `pending{code:"protocol/dispatch_invalid"}`；验证：原"重试仍非法 → 抛错"改为断言停止事件且 `state.pending.kind === "error"`，账本保留原始非法输出
- [ ] 2.10 状态机落位：`pending` 与 `exit` 互斥的断言集中在一处（写 `state_updated` 前置校验），`terminal = exit.reason ∈ {done, stopped}` 的派生函数只有一个实现；验证：构造每种原因断言终结性判定，`pending` 转 `exit` 后 `pending` 被清空

## 3. 交互 shell

- [ ] 3.1 `src/cli.ts`：TTY 判定与模式选择（`--auto-pass-human` 或 stdin 非 TTY → headless；否则交互）；验证：`test/interactive-shell.test.ts` 注入 fake stdin/stdout 断言两条路径的 `exitCode` 与输出
- [ ] 3.2 `src/tools/interactive-shell.ts`：REPL 命令面 `status` / `steps` / `tail` / `budget` / `continue` / `retry [n]` / `answer <text>` / `steer <text>` / `extend <n>` / `stop` / `quit`；`continue` 与 `retry [n]` 都重发当前步、都不推进 `stepsUsed`，`retry n` 只把**本步**连续尝试上限放宽到 n 且不持久化；**命令 × `pending` 合法性矩阵集中一处实现**（`pending{budget}` 下 `continue`/`retry` 拒绝并提示 `extend`、`pending{human}` 下 `steer`/`continue` 拒绝、`pending{error}` 下 `extend` 只改预算不推进；`quit` 在所有 pending 下恒为写非终结 `exit{quit}`、不收尾、`pending{human}` 下不视为放弃提问），不适用时 MUST 报错而不是静默忽略；shell **不直接写账本**（`recordOutput` 是模块私有），只产出命令对象交给循环；验证：`status` 输出含 `step`、`pending.code`、`stepsUsed/maxTurns`、ledger 条数与 `inconsistent` 标记；断言失败停等那次重发后 `stepsUsed` 未变；矩阵每格至少一个用例，且"拒绝"格断言 backend 调用次数为 0
- [ ] 3.3 命令交付路径：`steer` 与 `answer` 作为 `yield` 返回值交给 `orchestrationSteps`，由**循环自己** `recordOutput`（`kind: "human_answer"`）；验证：断言 `loop.ts` 之外无 `recordOutput` 调用（`rg` 检查）；`steer` 后下一次 dispatch prompt 含该内容且 manifest 清单出现对应行
- [ ] 3.4 两处提问共用 `askHumanAtBoundary`，发问前写入问题 ID、步号、来源、原文和续接上下文。答案按问题 ID 入账即关闭问题。验证记录独立于 `session.md`，取消仍只产生一条空作答，Judge 升级空作答不产生新裁决。
- [ ] 3.5 信号：运行中 Ctrl-C 用 `Promise.race` 放弃等待、置 `pending{error, code:"attempt_aborted"}`、回提示符、**不推进游标不占序号**；竞速失败后返回的结果 MUST 丢弃；提示符 Ctrl-C 写 `exit{signal}`；**headless 捕获 `SIGINT`/`SIGTERM`/`SIGHUP` 写 `exit{signal}` 并刷快照后退出**；验证：`test/interactive-shell.test.ts` 让 fake backend 在放弃后 2 秒才 resolve，断言进程存活、账本条目数不变、`index` 无空洞、后续步序号连续；断言运行中放弃等待后 `state.pending.code === "attempt_aborted"`、`stepsUsed` 未变、**下令继续时终端先输出"上一次调用可能仍在后台执行并写工作目录"的警示再重发**；子进程被 `SIGTERM` 后 `state show` 显示信号退出且该 run 可被发现
- [ ] 3.6 `quit`：不收尾、不写 result、写 `exit{quit}`（非终结、可续跑）；与 `stop`（收尾 + `exit{stopped}` + 终结）分别断言；验证：`quit` 后收尾调用次数为 0 且 `result.md` 不存在、同 task-name 再启动时被发现并要求恢复选择

## 4. 启动探测与恢复

- [ ] 4.1 `src/run.ts`：列出 `<workspace>/.maspl/runs/` 下**终结性为假**（`exit` 为空或 `exit.reason ∉ {done, stopped}`）的 run；交互模式**列出全部候选**并由用户选择，MUST NOT 默认取 `startedAt` 最新；非交互遇到多个候选 MUST 报错列出；无 `run-state.json` 的旧 run 标记不可恢复但不报错；验证：断言 3 个未终结 run 时返回 3 个候选、非交互多候选报错、旧 run 不阻断新开
- [ ] 4.2 **恢复后正文回填**（必须在驱动循环之前落地，否则后面每个测试都在拿空历史跑）：新增 `hydrateLedgerOutputs(state, dir, opts)`——`outputPath` 非空且正文不在内存中的条目从 `outputs/` 回读全文，按条缓存；`full` 模式回填全部，`manifest` 模式只回填将被展开的条目（最近 K、最新裁决、未闭合），摘要行仍用快照 `summary`；读失败降级为摘要、prompt 中明示"正文不可读"、把 run 标 `inconsistent`；验证：`test/run-state.test.ts` 断言——①同一 fake backend 与同一任务，"同进程跑到第 8 步后组装第 9 步 prompt"与"杀进程、恢复后组装第 9 步 prompt"逐字相等（这是"行为不变"唯一能跨进程成立的形态）；②`manifest` 模式下未被展开的条目零文件读取（用 spy 统计 `readFile` 次数）；③删掉 `outputs/5-critic.md` 后第 5 条以摘要出现且标记不一致、不出现 `(no output)`
- [ ] 4.3 重放派生未作答提问：验证崩溃恢复及 `quit → resume → answer` 均保留原问题，作答前零 backend 调用，回答只入账一次并按来源继续；验证回答已入账但关闭事件缺失时不再提问，终结的 `stop` 关闭问题，可续跑退出只对外显示 `exit`，派生状态不落盘。
- [ ] 4.4 身份校验：`rolesHash`（roles 字节 sha256）、`goal` 原文、`workingDirectory` 存在性；不一致 MUST 停下报告差异；验证：三种情形各不自续；并断言恢复时 `workingDirectory` 取自 state（用不同 cwd 启动后仍落在原目录）
- [ ] 4.5 `runId` 续写 + `createSessionLog` 幂等：跳过头部重写，且 `### n.` 序号从文件中已有最大值续接（`sequence` 现在从 0 起，直接续会重号）；验证：断言恢复后只有一个会话头、首轮 trace 仍在、**新增步序号严格递增且无重复**
- [ ] 4.6 预算、游标与延长：恢复沿用 `stepsUsed`，延长写 `budget.overrides[]`；**可用步数为 0 且未带延长时 MUST 报错并提示延长，MUST NOT 再跑一次收尾**（否则 `--on-existing-run resume` 一个用满上限的 run 会每次启动多一次无进展的收尾调用）；验证：`maxTurns: 5` 用尽后——不延长恢复 → 报错且收尾调用次数为 0；`extend 3`（交互）与 `--extend 3`（headless）各能再走 3 步；`stop` 产生 `exit{stopped}` 且不再被发现
- [ ] 4.7 按 `attemptId` 匹配派发和结束证据，幂等补入未完成条目且不消耗步数；仅 `--inflight redo` 直接重发并分配新编号。验证调度成功无产出不补条、同一步先放弃再重发崩溃只补第二次、连续恢复相同尝试不重复补条。
- [ ] 4.8 CLI 接线：`-g/--goal` 从 `requiredOption` 降为可选（新开时缺失即报错、恢复时以 state 为准并对不一致 goal 报差异）；`--on-existing-run` 默认 **`fail`**（非交互发现未终结 run 直接报错，不静默续跑），`resume` / `fresh` 需显式；新增 `--extend <n>`（两种模式共用，与交互 `extend` 同语义）与 **`--force`（只放行一次调度、保留该调度的重试策略计数）**；新增只读 `maspl state show|list|tail -t <task> [-r <run>]`；验证：`test/interactive-shell.test.ts` 断言非 TTY 同名 task 第二次运行报错而非续跑、`--on-existing-run resume` 才续、`--extend` 可让用尽预算的 run 继续、`state list` 输出 run-id / 终结性 / 步数

- [ ] 4.9 为所有 run 写入者接入排他所有权。验证活跃 run 拒绝恢复、两个进程同时恢复崩溃 run 仅一方成功，失败方零 backend 调用且无产物写入。

## 5. 文档

- [ ] 5.1 无人值守长跑保活文档：`caffeinate -s` 与 launchd `KeepAlive` + 同一 task-name 自续跑，写入 README「产出文件」章节；**必须同时写明断路器**——达阈值后自续跑会被拒绝，需 `--force` 手动介入，避免读者以为 `KeepAlive` 能无限重试
- [ ] 5.2 README 命令面文档：`maspl state show|list|tail`、`--on-existing-run`（默认 `fail` 与 `resume`/`fresh` 的区别）、`--extend <n>`、`--force`（只放行一次调度、保留该调度的重试策略）、交互命令面（含"命令 × 停止原因"矩阵的拒绝语义、`stop` 与 `quit` 的区别、放弃等待后重发的后台警示）写入 README；验证：文档列出的每个命令/参数都能在 `--help` 或 REPL 提示中找到对应

> abort 信号与 backend 会话 rehydrate 已拆到独立 change `add-abort-and-session-rehydrate`：它们是新增能力且改动面独立，与"账本 + 停等"不在同一交付切片里，混在一起会让已生效的 requirement 长期停在未实现状态。
