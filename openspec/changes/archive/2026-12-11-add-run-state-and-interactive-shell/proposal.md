# Proposal

## Why

运行状态的唯一权威是三个内存变量（`src/orchestration/loop.ts:65-68`：`outputs[]`、`latestJudgeDecision`、循环计数 `step`）。磁盘上有三份产物，但没有一份能重建循环：

- `session.md` 给人读，且**有损**：input 超过 3000 字符被压缩、`progress` 且无 output 的记录不落盘（`src/logging/session-log.ts:167-172`），trace 步数与历史条目数不对齐。
- `outputs/<n>-<agent>.md` 有全文，但没有游标——恢复后不知道走到第几步、下一步该派谁、当前有效裁决是哪一条。
- `agent-sessions.json` 只写不读，两个 adapter 的会话表都是进程内闭包（`src/codex/adapter.ts:35`、`src/claude/adapter.ts:19`）。

于是三类终止都不可恢复：Supervisor 两次调度不合规 `throw`（`loop.ts:440`）、非中断与非权限类 backend 错误原样 `throw`（`loop.ts:524`）、CLI 顶层只设 `exitCode=1` 且不落盘（`src/cli.ts:58`）。第 30 步一次 429 或 SDK 抖动就丢前 29 步——`docs/orca-orchestration-vs-maspl.md` §3.6 与 §4.2 记下了这个缺口，当时只勾了方向。

第二个动机是 HITL 的通道形状。今天人只在两处能说话：Supervisor 派发 `human`、Judge 连续两次不合规升级。README 设计原则 3 写着"人负责审核、验收、审批和**纠错**"，但看到 Builder 在第 12 步走歪时，人唯一的动作是 Ctrl-C 杀进程，然后全丢。**停等 + 步边界交还控制权**比"自动退避重试 + 崩了再 resume"更贴合这个产品定位：人在场时把故障摊开让人决定，比机器闷头重试到预算耗尽更有价值——后者会把配额耗尽、密钥过期这类故障伪装成"跑得慢"。

因此本 change 做两件事：把运行状态升级成机器可重放的一等公民（账本 + 游标 + 停止原因），并让失败从"进程终止"变成"停在步边界等人下令"。

## What Changes

### 停等与退出的状态机（先定这一张表）

`pending` 与 `exit` **互斥**，二者都不写时表示正在运行：

- `pending`：进程还活着、停在步边界、等人下令。进程内可 `continue` / `retry` / `extend` / `stop`。
- `exit`：进程已经结束。它的 `reason` 决定该 run 在磁盘上算"终结"还是"可续跑"。

**终结集合 = `{done, stopped}`**。`done` 是 Supervisor 交付结果，`stopped` 是人显式下令收尾（已跑过收尾、写过 result）。这两个之外（`budget_exhausted`、`signal`、`fatal`、`backend_unavailable`、`quit`）都算**可续跑**，`run -t <task>` 探测时应当发现它们并要求选择——退出不等于终结。`quit` 单独占一个值而不是复用 `signal`：它是人主动离开终端、没有收尾也没有 result，而 `signal` 是进程被外部杀掉；两者在 `state show` 里混成一个值，事后就分不出"我按的"和"机器干的"。终结性由 `exit.reason` 派生，MUST NOT 另存一个 `resumable` 布尔字段（可派生值的双源是老问题，manifest-context 已消除过一次）。

| 触发 | 模式 | 后果 |
| --- | --- | --- |
| Supervisor `done` | 两种 | 写 `result.md` → `exit{done}` |
| 预算耗尽 | 交互 | `pending{budget}`，**不写 result、不写 exit**；`extend <n>` 继续，`stop` 走强制收尾 |
| 预算耗尽 | 无人值守 | 强制收尾 → 写 `result.md` → `exit{budget_exhausted}`（可续跑，下次 `extend` 继续） |
| 人下令 `stop` | 交互 | 强制收尾 → 写 `result.md` → `exit{stopped}` |
| 瞬时错误耗尽（派发站点） | 交互 | `pending{error}`，账本新增 `runtime_block` 条目 |
| 瞬时错误耗尽（调度站点） | 交互 | `pending{error}`，账本**不新增**条目 |
| 瞬时错误耗尽 | 无人值守 | 派发站点记 `runtime_block` 继续；调度站点写 `exit{backend_unavailable}` 后进程结束 |
| 连续失败达断路器阈值 | 两种 | 判死：交互 `pending{error, requiresForce}`；无人值守 `exit{backend_unavailable}` 且下次启动拒绝自动续跑 |
| 强制参数放行后仍失败 | 两种 | 计数继续累加（不清零），下次仍需强制；只有成功一次才清零 |
| 续跑已用尽预算且未延长 | 两种 | 拒绝继续并提示需要延长，MUST NOT 再跑一次收尾 |
| 无法归类的错误 | 两种 | `exit{fatal}`（进程结束，可续跑，但需显式选择） |
| 运行中 Ctrl-C | 交互 | `pending{error, code:"attempt_aborted"}`，**不写 ledger、不推进游标、不计步**；`continue` / `retry` 重发该步，`answer` 报错 |
| 提示符 Ctrl-C | 交互 | `exit{signal}`（可续跑） |
| 提问期间进程结束 | 交互 | 重放时派生 `pending{human}`，**不落盘**（见"提问在状态中可见"） |
| `quit` | 交互 | `exit{quit}`：**不收尾、不写 result**、非终结（可续跑）；与 `stop` 是两件事 |
| 收尾调用失败 | 两种 | 确定性兜底写 `result.md`，按上表对应原因写 `pending` 或 `exit` |

`pending` 转 `exit` 时必须清空 `pending`，把原因折进 `exit.reason` / `exit.code`——两者同时存在会让终结性派生失效：一个"进程已结束但还挂着等待下令"的运行，既不该被当作正在跑，也不该被当作已终结。写出 `exit` 的同一动作 MUST 清空 `cursor.inflight`（进行中的派发或提问）并复位 `phase`——留下一个"等待人工作答"的游标，重放派生规则就会在一个已结束的 run 上再命中一次。

### 状态成为一等公民

- 新增 `src/orchestration/state.ts`，定义 `RunState`：

  ```ts
  type RunState = {
    v: 1;
    identity: { taskId: string; runId: string; goal: string; rolesPath: string; rolesHash: string; workingDirectory: string; startedAt: string };
    budget: { maxTurns: number; stepsUsed: number; calls: { attempted: number; retried: number; failedByClass: Record<string, number> }; overrides: { at: string; added: number; by: string }[] };
    breaker: { consecutiveDispatchFailures: number; lastFailureAt?: string; lastSuccessAt?: string };  // 跨进程继承，见下
    cursor: { step: number; phase: "running" | "dispatching" | "awaiting_human"; inflight?: Attempt };
    question?: { id: number; step: number; source: "dispatch" | "judge"; text: string };
    abandonedAttempt?: number; // 用尝试编号派生恢复后的放弃等待
    ledger: LedgerEntry[];               // 只追加，绝不覆盖
    decisions: JudgeDecisionRecord[];    // append-only 裁决史；"最新裁决"由末条派生，不另存字段
    inconsistent?: { detectedAt: string; reason: string; rebuilt: number[] };
    pending?: { kind: "error" | "human" | "budget" | "paused"; code: string; subject?: string; detail: string; resumeHint: string; requiresForce?: boolean; at: string };
    exit?: { reason: "done" | "budget_exhausted" | "signal" | "quit" | "fatal" | "stopped" | "backend_unavailable"; code?: number; detail?: string; inflight?: Attempt };
  };

  type LedgerEntry = Omit<AgentOutput, "output"> & { attemptId: number; outputPath?: string; summary: string; output?: string };
  ```

- `cursor.phase` 只描述**游标在做什么**，不再有 `paused` / `finished`：停等看 `pending`、结束看 `exit`，这两个已是唯一权威，`phase` 里再存一份就是刚被禁掉的可派生双源。
- **提问必须先落盘**：两处提问共用 `askHumanAtBoundary`。发问前写 `state_updated`，保存问题 ID、步号、来源、原文及作答续接所需的上下文，并更新游标。未作答事实独立于游标，`quit` 保留，`stop` 关闭；回答按问题 ID 入账并关闭。状态有 `exit` 时只展示退出原因，显式恢复清除旧 `exit` 后再派生等待作答，派生状态不持久化。
- **`runtime_block` 条目不构成"闭合"**。闭合 = 条目入账 **且** 游标推进；`runtime_block` 只是把失败事实写进历史交回 Orchestrator，不推进游标、不消耗步数，因此"写完阻塞条目 + 重发同一步"不矛盾。
- **账本序号（`index`）与调度轮次（`step`）只要求各自单调，不要求相等**。重发会让同一步合法地对应两条条目（`step 12` → `index 12`、`index 13`），`prompts.ts:33` 的 `Dispatch step ${step}.` 会两次渲染同一个号——这是预期，不是 bug，测试不要当回归去"修"。
- `attemptId` 放在**条目上**，不再单独维护 `attempts[]` 表：两张表表达同一事实，重放时只有一边落盘就判不出归属。当前进行中的尝试由 `cursor.inflight.attemptId` 表达。
- **ledger 正文落盘，快照只留路径与摘要**。`outputs/<n>-<agent>.md` 已经是全文唯一权威（`run-artifacts` 已规定），快照里再内联一份等于每步写两份 200KB 文本。`output` 字段只在 `outputPath` 为空（落盘失败）时作为兜底内联——那种情况本来就罕见，且不能因此丢账。
- **恢复必须回填正文，否则整条历史静默变空**。`prompts.ts:346` 的全文渲染、`:124` 的收尾任务、`:440` 的清单索引行全部读 `entry.output`；快照不再内联正文后，跨进程恢复的第一步就会让历史全是 `(no output)`，而且看起来完全正常。因此组装上下文之前 MUST 从 `outputs/` 回读：全文模式回填全部，清单模式只回填将被展开的条目（最近 K、最新裁决、未闭合），按条缓存。回填失败降级为摘要并在 prompt 里明示不可读、把 run 标 `inconsistent`。第 1 组的"行为零变化"只在同进程成立，所以断言要拿"同进程跑到第 n 步的 prompt"与"恢复后第 n 步的 prompt"逐字比对。
- 新增 `src/orchestration/run-state.ts`：`appendJournal` / `writeSnapshot` / `replayRunState` / `reconcileWithOutputs`。journal 是 append-only JSONL，快照是原子写（tmp + rename）。
- Journal 记录 `dispatch_started`、`attempt_finished`、`output_committed`、`attempt_aborted`、`step_closed`、`state_updated`。所有 backend 调用都分配 run 内唯一的 `attemptId`。正常返回或抛错以 `attempt_finished` 结束尝试，放弃等待以 `attempt_aborted` 结束。步骤闭合独立记录，账本事件只存产物路径和摘要，产物写失败时可内联正文。
- **两个挂点，不是一个半**。入账挂点复用历史条目唯一出口 `recordOutput`（`loop.ts:545`），6 处写入点自动覆盖；调用挂点新增单一出口 `invokeAgent(params, site, ...)` 包住**全部 4 个 `runAgent` 调用点**（下表）。`dispatch_started` 与 `attemptId` 也在 `invokeAgent` 内落——Supervisor 的调度调用本身可能跑几分钟，只包派发 Agent 那一处等于把最热的崩溃窗口留空。

  | 站点 | 位置 | 现状 | 归宿 |
  | --- | --- | --- | --- |
  | `dispatch` | `loop.ts:424`（`requestDispatch`，**每步一次**，最容易吃 429） | 无 try/catch，错误直接冒到 CLI 终止整轮；自带 2 次协议重试，与传输重试相乘最坏 6 次调用 | 交互置 `pending{error}` 不入账；无人值守写 `exit{backend_unavailable}`（见状态机） |
  | `agent` | `loop.ts:121` | 有 try，但只处理 `interrupted` / `blocked`，其余仍 `throw`（`loop.ts:524`） | 记 `kind: "runtime_block"` 条目交回 Supervisor |
  | `judge_retry` | `loop.ts:296` | 有 try，同上两类 | 汇入 `settleJudgeDecision` 已有的升级人工出口，MUST NOT 抛出：否则账本停在"只有协议失败反馈、没有裁决条目"的半截态 |
  | `forced_final` | `loop.ts:161`（预算耗尽后收尾） | 无 try/catch | MUST 确定性兜底：预算已尽不再重试；用账本摘要写 `result.md`，避免 30 步跑完却没有 result |

- 重试上限按**单步共享**计数：`dispatch` 的 2 次协议重试与 `retryPolicy.maxAttemptsPerStep` 计入同一个 `budget.calls`，不各自计数。
- **断路器不是一个进程内的循环，而是一道跨进程闸门**。`breaker.consecutiveDispatchFailures` 存进 `RunState`，恢复时继承，一次有效调度或其它 backend 调用成功即清零。理由：无人值守下调度失败会结束进程（见状态机），进程内的"连续 3 次"永远数不到 3；而一旦配上 launchd `KeepAlive` 或同 task 自动续跑，真正要防的正是**反复重启去撞一个已死的后端**。达阈值后交互模式给 `pending{requiresForce}`、无人值守模式拒绝自动续跑，都要显式 `--force` 才继续。
- journal 与产出落盘同样是尽力而为：写失败只告警，MUST NOT 终止运行。但**"尽力而为"只保证内存账本不丢，不保证落盘不丢**（此前的表述把两者混在一起，自相矛盾）。因此重放 MUST 带对账：扫 `outputs/` 目录，若存在序号未出现在重放账本中的文件，从文件头（`kind` / `status` / `## Task`）重建最小条目，把该 run 标 `inconsistent` 并在 `status` 中显示"账本比产物少 N 条，已从文件重建"。
- **裁决是滚动信号，不是闸门**。`latestJudgeDecision` 每一步被三个消费点读取：`prompts.ts:45` 渲染成 `Latest Judge decision:`、`prompts.ts:90` 与 `:113` 进 `buildAgentTask`、`prompts.ts:332` 的 `latestJudgeIndex` 决定 manifest 展开全文的那一条。所以"最新裁决"必须等于最后一条有效裁决——`NOT_SATISFIED → builder → judge → SATISFIED` 每轮都是不同决策点。本 change 只把它升级为 `decisions[]` 追加史，MUST NOT 首写冻结，也 MUST NOT 另存可派生的 `latestJudgeDecision` 字段。
- doc §3.3 的"同 gate 不同结论记 `answer_conflict`" **不在本 change 落地**：`JudgeDecisionRecord` 没有决策点身份（`types.ts:32-39`），跨轮两条裁决本就该都生效；`settleJudgeDecision` 每轮至多产出一条记录，该规则空转。替代做法是给记录加 `round` 与 `supersedes`，把"人工代裁被后续机器裁决替换"变可见。

### 循环可控：generator 化

- `runOrchestration` 改为 async generator `orchestrationSteps(params, initialState?)`，每步边界 `yield` 一个 `LoopEvent`；`runOrchestration` 保留为薄封装（全速消费），现有调用点与测试入口不变。
- **每一条退出都必须经过同一个 `yield`**，共四处：`done` 的提前 `return`（`loop.ts:84`）、人工派发的 `continue`（`:96`）、上游缺失拦截的 `continue`（`:109`），以及**`for` 循环走完、进入强制收尾之前**（`:160-167`）。前三处是迭代出口，第四处不是——漏了它，"预算耗尽停在步边界等下令"在生成器上无处落地，交互模式仍会直接跑收尾。生成器以 `return` 值交付终态（`done` / `exit`），消费方据此决定是继续驱动还是结束。预算耗尽处的 yield 携带已用/上限与可下令动作：`extend` 回循环继续，`stop` 才进收尾；同一次耗尽只交付一次。
- 控制流、prompt 形状、`full` 与 `manifest` 的渲染文本逐字不变。**步边界是唯一安全暂停点**：`await backend.runAgent` 期间不产生新步，命令只入缓冲、在下一步边界生效。

### 失败不再终止进程

- `src/backend/errors.ts` 新增 `BackendTransientError`，在两个 adapter 已有的归一化处抛出，与 `PermissionBlockedError` 对称。分类只认强特征：`429`、`5xx`、`ETIMEDOUT`/`ECONNRESET`/socket hang up、rate limit/quota/credit balance、SDK `APICallError`。无法归类的按 `fatal`，**宁可终止也不静默重试**。
- Supervisor 两次调度不合规不再 `throw`（改 `loop.ts:440`），按状态机置 `pending{code:"protocol/dispatch_invalid"}`；无人值守时协议错误作为 `runtime_block` 条目进历史，下一轮 prompt 自然带上。
- `fatal` 仍结束进程并写 `exit{fatal}`，但**它是可续跑原因**：修好配置后用同一 task-name 接着做，而不是从头再来。

### 恢复：不做 resume 子命令

- 新增 `maspl state show|list|tail -t <task> [-r <run>]` 只读命令，读的就是 `run-state.json`。
- `maspl run -t X` 启动时探测终结性为假的 run（`exit` 为空，或 `exit.reason` 不在 `{done, stopped}`）：交互模式问"恢复 / 新开 / 先看状态"；多个候选**必须列出全部**，MUST NOT 默认挑最新的那个（"最新"是启发式，挑错等于续到别人的账本上）。
- 非交互模式默认 `--on-existing-run fail`：**发现未终结 run 就报错退出，绝不静默续跑**。`resume` 必须显式指定，CI 与 `examples/` 的语义不变。`fresh` 会新开 run-id，不动旧目录。
- `-g/--goal` 从 `requiredOption` 降为可选：新开 run 时缺失即报错；恢复时以 state 里的 goal 为准，用户传了不同 goal 则报差异要求确认，而不是被 commander 拦在门外。
- **恢复是身份敏感的**，三条硬校验：`rolesHash`、`goal`、`workingDirectory` 存在性。`workingDirectory` 沿用 state 记录值，MUST NOT 按当前 cwd 重新推导——Builder 的副作用落在哪个目录由原 run 决定。
- 恢复沿用同一 `run-id`，`stepsUsed` 继续累计；`maxTurns` 只能显式延长，写进 `budget.overrides[]`。延长必须是**两种模式共有**的动作：交互用 `extend <n>`，无人值守用 `--extend <n>`。否则 `--on-existing-run resume` 一个已用满 30 步的 run 会得到 0 步可用 → 立刻再判耗尽 → 再收尾 → 再 `exit{budget_exhausted}`，每次启动多一次收尾调用却什么都不推进。因此恢复前若 `stepsUsed >= maxTurns` 且未带延长，MUST 直接报错并提示延长，MUST NOT 静默跑收尾。
- **强制参数只放行一次**：`--force` 让本次 Supervisor 调度越过断路器，调度内沿用协议与传输共享重试上限，但 MUST NOT 清零计数。放行后仍失败则计数继续加，"强制一次、永久解锁"等于把闸门取消。
- 恢复按 `attemptId` 匹配开始和结束证据。无结束证据时默认按该编号幂等补一条 `runtime_block`，交回 Orchestrator 核验，`--inflight redo` 才直接用新编号重发。仅当前停在放弃的尝试时恢复放弃原因。
- 新建或恢复运行时先获取排他写入权。活跃 run 标为占用，恢复取得写入权后重新读取状态，原进程异常退出后可安全接管。
- `createSessionLog` 传 `runId` 时 MUST 幂等：`session.md` 已存在则跳过头部重写，且 `### n.` 序号 MUST 从文件中已有的最大序号续接（`sequence` 现在从 0 起，直接续会重号）。

### 交互 shell

- TTY 且未 `--auto-pass-human` 时，`run` 跑完一个 run 后进入 REPL。命令最小集：`status` / `steps [n]` / `tail [n]` / `budget` / `continue` / `retry [n]` / `answer <text>` / `steer <text>` / `extend <n>` / `stop` / `quit`。
- **步数与重发的口径先钉死**：一步只在"闭合"时计 1（条目入账、游标推进），失败停等在这步未闭合、不消耗额度——否则预算边界上一次抖动就把 `continue` 变成"又耗尽一次预算"。`continue` 与 `retry n` 都重发同一步、都不推进步数，区别只有一个：`retry n` 把**本步**的连续尝试上限放宽到 n，仅对这次停等有效、不持久化；两者都不清零断路器。`extend <n>` 与命令行 `--extend <n>` 是同一个动作。
- **账本写入权始终在编排循环手里，shell 只交付命令**：`recordOutput` 是模块私有，shell 调不到也不该调。命令在步边界随 `yield` 的返回值交给循环，循环自己入账（`kind: "human_answer"`）。这样既只有一条上下文通道（自动被 manifest 清单、`buildDispatchTask`、未闭合条目判定消费），也不会出现两个写入者。
- **`askHuman` 不抢 stdin**：交互模式下人工提问题发生在步边界，由消费方（shell）用 clack 内联作答后把答案交回循环，clack 仍是唯一的终端交互者。`pending{kind:"human"}` 只用于**恢复后遇到未作答的提问**（进程在提问时死掉），此时 `answer <text>` 才生效；`answer` 对其它 pending MUST 报错，MUST NOT 静默当作 steer。
- **提问时按 Esc/Ctrl-C 仍是"空作答"，不改语义**。`ask-human.ts` 的 `isCancel` 现在 `return ""`（`:54`、`:96`），而 Judge 升级路径依赖它：空作答 → `resolveHumanJudgeRecord` 返回 `undefined` → 不产生裁决、循环继续。改成"放弃"要连带重定义那条路径，收益不足。因此终端取消 MUST 仍记一条空的 `human_answer` 条目，MUST NOT 变成 `pending{human}`；`pending{human}` 的唯一来源是进程死亡。
- **命令 × 停止原因要有一张合法性矩阵**，否则每个命令在每种 pending 下的行为都要实现者自己发明：

  | pending | `continue` | `retry n` | `extend n` | `answer` | `steer` | `stop` | `quit` |
  | --- | --- | --- | --- | --- | --- | --- | --- |
  | 无（运行中） | 不可下达（命令只在交付点读取，Ctrl-C 例外） | 同左 | 同左 | 拒绝 | 同左 | 同左 | 同左 |
  | `error`（含 `attempt_aborted`） | 重发该步（先警示） | 放宽本步上限后重发 | 只改预算、不推进 | 拒绝 | 入账 | 收尾 | 写 `exit{quit}` |
  | `human` | 拒绝（提示先作答） | 拒绝 | 只改预算 | 作答 | 拒绝 | 收尾（视为放弃提问） | 写 `exit{quit}`（不视为放弃） |
  | `budget` | 拒绝（可用步数 0，提示 `extend`） | 拒绝 | 生效 | 拒绝 | 入账 | 收尾 | 写 `exit{quit}` |
  | `paused`（在下一步前暂停） | 开始下一步 | 拒绝，提示继续 | 仅改预算 | 拒绝 | 入账 | 收尾 | 写非终结退出原因 |

  `pending{budget}` 下放行 `continue` 会把"每次启动多跑一次无进展收尾"在进程内重演成"continue 一次耗尽一次"，必须拒。`quit` 在所有停止原因下结果恒一：写非终结 `exit{quit}`、不收尾、不写 result、保留当时的停止事实——它与 `stop` 的区别就是不消耗收尾调用、run 不算终结；在"等待作答"下它 MUST NOT 视为放弃提问，那会替人回答一个没答过的问题。
- **`quit` 必须留下一个非终结的 `exit{quit}`**：不收尾、不写 result、保持可续跑。若什么都不写，磁盘上就是一个"正在运行"但没有进程的 run（本 spec 把"两者都不写"定义为正在运行），`state show` 会永远显示在跑。它与 `stop` 的区别是明确的：`stop` 会消耗一次收尾调用、写 result、标记终结；`quit` 只是人走了。
- **headless 必须捕获信号**。夜间长跑被 `SIGTERM` 杀掉时若不落盘，`pending` 与 `exit` 都为空，状态查询显示"正在运行"。MUST 捕获 `SIGINT` / `SIGTERM` / `SIGHUP`，在信号处理器里写 `exit{signal, code}` 并刷快照后再退出——与交互提示符 Ctrl-C 同一个原因值，无人值守才看得出"是机器被杀了"。
- **Ctrl-C 执行的是放弃等待，不是中断 Agent**：实现必然是 `Promise.race`。竞速失败后那次调用 MUST NOT 再入账——`attemptId` 已在 `dispatch_started` 里占位，迟到结果 MUST 丢弃并记 `attempt_aborted`，否则会多一条重复条目并让后续 `index` 整体错位。历史序号只在条目真正提交时分配。放弃后下令 `continue` / `retry` 时，Runtime MUST 先在终端写明"上一次调用可能仍在后台执行并写工作目录"再重发——与恢复时"未完成步不自动重发"是同一审慎标准：放弃并没有真正终止那次调用。
- 提示符显示状态：`maspl(smoke-manifest-1) ⏸ pending[error/backend-transient] step 12>`。
- 信号：运行中 Ctrl-C = 放弃等待、回提示符、置 `pending{error, attempt_aborted}`（账本保留，不占步、不占序号）；提示符 Ctrl-C = `exit{signal}`；headless 的 `SIGTERM` 同样写 `exit{signal}`。真正打断 SDK 调用属二期（现在两个 adapter 都在函数内部 `new AbortController()`），已拆到独立 change。
- 不做常驻 daemon、不做多 run 并发、不改 `session.md` 格式。

## Capabilities

### New Capabilities

- `run-state-recovery`: 运行状态账本、写前日志、快照、重放与对账规则，跨进程恢复的身份校验、预算累计与断路器继承。
- `interactive-shell`: 交互模式判定、步边界停等、命令交付与信号语义，以及与 headless 的共存契约。

### Modified Capabilities

- `agent-orchestration`: "人工交互只由 Orchestrator 触发"补范围限定（人主动发起 ≠ Runtime 提问）；"调度解析容错"从两次失败即终止改为分类停等；"结束与预算耗尽"补齐 pending/exit 状态机与收尾兜底。
- `backend-agent-execution`: 不可归类的错误从"一律结束运行"改为"按模式停等或退避，未分类才按致命"。
- `run-artifacts`: 新增 journal 与快照的文件契约、账本与产物的对账；会话日志在恢复时追加并续接序号。

## Impact

- 代码：`src/orchestration/state.ts`、`src/orchestration/run-state.ts`、`src/orchestration/invoke-agent.ts`、`src/tools/interactive-shell.ts`（新增）；`loop.ts`、`run.ts`、`cli.ts`、`session-log.ts`、`backend/errors.ts`、两个 adapter 改动。
- 配置：`runtime` 新增 `retryPolicy`（仅无人值守生效）。
- 存量：`~/.maspl/project/<task>/` 下旧 run 无 `run-state.json`，视为不可恢复的历史 run，只提示不报错。
- 测试：新增 `test/run-state.test.ts`、`test/interactive-shell.test.ts`；`test/orchestration-loop.test.ts` 中"两次非法即抛错"的用例随"调度解析容错"改写。
- 分阶段：第 1 组（账本 + journal + generator）零行为变更，可单独合并；abort 信号与 backend 会话 rehydrate 拆到 `add-abort-and-session-rehydrate`，避免二期任务与已生效的 requirement 混在同一个 change 里。
