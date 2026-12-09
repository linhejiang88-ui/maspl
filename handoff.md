# Supervisor 调度与 Handoff

本文说明 Supervisor 如何确定 handoff 对象，Runtime 又如何为被选中的 Agent 构建 handoff context。代码在 `src/orchestration/` 下：调度循环在 `loop.ts`，所有给 Agent 和 Human 的文本在 `prompts.ts`，协议与 schema 在 `protocols.ts`，共享类型在 `types.ts`。

## 1. 总览

Supervisor 本身不执行任务，每一轮只做一件事：输出一个 `Dispatch`，也就是 handoff 对象加任务。Runtime 负责校验、构建上下文、调用目标 Agent，再把产出追加回共享历史，进入下一轮。

```mermaid
sequenceDiagram
  participant R as Runtime (runOrchestration)
  participant S as Supervisor
  participant T as 目标 Agent (builder/critic/judge)
  participant H as outputs[] 共享历史

  loop step = 1..maxTurns
    R->>R: buildDispatchTask(goal, 最新 Judge 裁决, outputs)
    R->>S: requestDispatch
    S-->>R: {nextAgent, task}
    alt nextAgent = done
      R->>R: 写 result.md，结束
    else nextAgent = human
      R->>R: askHuman(task) → 答案写入 outputs[]
    else builder / critic / judge
      R->>R: validateDispatchPrerequisites
      R->>R: buildAgentTask(goal, task, outputs)
      R->>T: runAgent
      T-->>R: output
      R->>H: outputs.push({agent, task, output})
    end
  end
```

## 2. Handoff 对象

### 2.1 数据结构

```ts
type DispatchAgent = AgentRoleName | "human" | "done";   // supervisor | builder | critic | judge | human | done

type Dispatch = {
  nextAgent: DispatchAgent;
  task: string;
};
```

Supervisor 可选的目标由 `dispatchAgentArrays` 限定为 `builder | critic | judge | human | done`。Supervisor 不能派发给自己。

| `nextAgent` | `task` 的含义 | Runtime 的处理 |
| --- | --- | --- |
| `builder` / `critic` / `judge` | 给目标 Agent 的自包含指令 | 构建 handoff context，调用该角色的 backend |
| `human` | 阻塞问题，带编号选项、影响和留空默认值 | 调 `askHuman(task)`，答案作为 `Human` 条目写入历史 |
| `done` | 展示给用户的最终结果 | 写入 `result.md`，运行结束 |

### 2.2 Supervisor 怎么被约束输出

`requestDispatch` 每轮调用 Supervisor 时：

- 把 `dispatchJsonSchema`（由 zod schema `dispatchOutputSchema` 生成）作为 `outputSchema` 传给 backend。Codex 用它做约束解码。
- 在 prompt 末尾追加 `dispatchProtocolInstruction`，要求只返回一个符合 schema 的 JSON 对象。Claude backend 靠这段说明输出。
- 解析顺序：先按 JSON 校验，失败再尝试旧的 `NEXT_AGENT:` / `TASK:` 行格式。
- 两次都失败时，用 `buildDispatchRetryTask` 把上一次输出和协议错误回填，让 Supervisor 重试一次。第二次仍失败则抛错，整次运行失败。

`task` 的 schema 描述要求它"自包含"，README 的协议说明进一步要求 Supervisor 尽量在 `task` 里完成 context summary：目标、已有进展、上游产出的关键结论、本轮要做什么、验收口径。目标 Agent 看到的 handoff 指令就是这段文字，下面的共享历史只是附带的原始记录。

### 2.3 派发前的拦截

`validateDispatchPrerequisites` 在 `runtime.requireUpstreamOutput: true` 时检查上游产出，只认 `status: completed` 且非空的条目：

- 派发 `critic` 但历史里没有完成的 Builder 产出：拦截。被权限阻塞或被中断的 Builder 不算，它没有可评审的内容。
- 派发 `judge` 但历史里既没有 Builder 也没有 Critic 的完成产出：拦截。

被拦截时不会调用目标 Agent。Runtime 把拦截原因作为 `Runtime` 条目写入历史（`task` 为被拒绝的指令，`kind` 为 `runtime_block`），下一轮 Supervisor 在历史里看到这条错误并改派。

## 3. Handoff context 的构建

Handoff context 有两份，分别给 Supervisor 和被选中的 Agent。两者共用同一份历史 `outputs: AgentOutput[]`。

### 3.1 共享历史 `outputs[]`

```ts
type AgentOutput = {
  index: number;            // 历史序号，从 1 开始
  agent: string;            // "Builder Agent" | "Critic Agent" | "Judge Agent" | "Human" | "Runtime"
  task: string;             // 当时 Supervisor 派发的指令
  output: string | undefined;
  kind: AgentOutputKind;    // agent_output | judge_retry | human_answer | runtime_block | blocked | interrupted
  status: "completed" | "failed";
  outputPath?: string;      // 该条全文的落盘绝对路径；落盘失败时为空
};
```

它是整个运行唯一的跨 Agent 状态，按时间追加，只增不删。所有写入都经过 `recordOutput` 这一个出口：它分配序号、把全文落盘到 `<workspace>/.maspl/runs/<run-id>/outputs/<index>-<agent-slug>.md`，再写进 `outputs[]`。调用点只传 `kind` / `status`，不允许自己拼条目。

落盘是尽力而为，不是运行的硬依赖。写入失败时 `recordOutput` 捕获异常、把 `outputPath` 留空、照常 push 条目，并在会话日志里写一条 `Agent Output Write Failed` 告警；告警本身失败也不再抛出。这样磁盘故障不会终止编排，也不会让账本断号。manifest 渲染对 `outputPath` 为空的条目退回全文展开——索引行的意义是让 Agent 按路径读原文，路径不存在时给索引等于让它读一个不存在的文件。

| 来源 | `kind` | `status` | 时机 |
| --- | --- | --- | --- |
| Builder / Critic / Judge | `agent_output` | `completed` | 目标 Agent 返回后，原样写入。Judge 首次输出不合规时，重试输出作为 `judge_retry` 追加，首次输出不会被覆盖 |
| Human | `human_answer` | `completed` | `nextAgent: "human"` 得到回答后，或 Judge 两次不合规升级人工后 |
| Runtime | `runtime_block` | `failed` | 上游产出缺失被拦截；Judge 每次输出不合规（`recordJudgeProtocolFailure`） |
| 任一角色 | `blocked` | `failed` | backend 抛 `PermissionBlockedError`（权限、审批或沙箱拒绝） |
| 任一角色 | `interrupted` | `failed` | backend 抛 `AgentInterruptedError`（轮数上限） |

`blocked` 与 `interrupted` 在账本里是两个不同的值，下游不必再读 `output` 开头的哨兵字符串来区分。会话日志的 handoff status 也由条目派生，没有第二份状态。

`formatAgentOutputs` 把历史渲染成文本，按 `runtime.contextMode` 分两种模式。`full` 模式（缺省）历史为空时输出 `(none)`，否则每条为：

```text
## <序号>. <agent>
Task:
<task>

Output:
<output 或 (no output)>
```

`manifest` 模式只展开**最近 `manifestRecentK` 条**、**最新一条合规 Judge 裁决**、以及**未闭合**的条目（`blocked` / `interrupted` 且此后没有同角色的 `completed` 产出），其余每条压成一行索引：

```text
- <序号>. <agent> | <kind>/<status> | <单行摘要> | <产出文件绝对路径>
```

段落开头固定写一句约束：全文只覆盖最近与未闭合条目，带路径的行是索引而不是产出本身，必须先读文件，读不到就上报，不得按摘要推测。摘要由 `summarizeOutputForManifest` 按固定规则生成，不调用模型；阻塞与中断条目取 `Reason:` 之后那一行。

历史为空时两种模式都输出 `(none)`；强制收尾（`buildForcedFinalTask`）固定用 `full`，不受 `contextMode` 影响。

### 3.2 给 Supervisor 的 context：`buildDispatchTask`

按以下顺序拼接，每一段都是纯文本：

| 顺序 | 内容 | 说明 |
| --- | --- | --- |
| 1 | `Dispatch step N.` | 当前步数 |
| 2 | `Goal:` | 用户目标 |
| 3 | `Current working directory:` | `workingDirectory`，缺省为 workspace |
| 4 | `MASPL workspace:` | artifact workspace 路径 |
| 5 | `Latest Judge decision:` | 仅在本次运行已有合规裁决时出现 |
| 6 | `Agent outputs so far:` | `formatAgentOutputs(outputs, contextOptions)`，按 `contextMode` 渲染 |
| 7 | 派发要求 | "Decide the next agent and the exact task it should run."，并按 `autoPassHuman` 切换对人工问题的写法要求 |
| 8 | `dispatchProtocolInstruction` | JSON schema 和规则 |

第 5 段由 `formatLatestJudgeDecision` 生成，放在历史前面，是为了让 Supervisor 看到 `NOT_SATISFIED` 时直接据此行动，不必在历史里翻找。内容是决策名加该决策对应字段（`judgeDecisionFields`），每个字段压成单行并截断到 400 字符：

```text
Latest Judge decision: NOT_SATISFIED
- Reason: ...
- Modification direction: ...
- Instruction to Supervisor: ...
```

Runtime 只展示裁决，不据此限制 `done`。Supervisor 仍可在 `NOT_SATISFIED` 之后选择收尾。

### 3.3 给目标 Agent 的 context：`buildAgentTask`

```text
Goal:
<goal>

Current working directory:
<cwd>

MASPL workspace:
<workspace>

Task from Supervisor:
<dispatch.task>            ← handoff 指令

Agent outputs so far:
<formatAgentOutputs(outputs, contextOptions)>   ← 历史，按 contextMode 渲染

<返回协议，仅 judge>

Follow your role prompt and return your result to Supervisor.
```

要点：

- **指令与历史分开**：`Task from Supervisor` 是 Supervisor 这一轮写的指令，`Agent outputs so far` 是事实记录。Supervisor 不需要在 `task` 里复述上游结果，Runtime 会附上。Critic 和 Judge 的 prompt 因此可以直接引用"上游产出"。
- **只有 Judge 带返回协议**：`buildAgentProtocolInstruction` 对 `judge` 返回 `judgeProtocolInstructionFor(mergeJudgeSchema(...))`，其他角色返回 `undefined`。同一份合并后的 schema 通过 `effectiveAgentOutputSchema` 作为 `outputSchema` 传给 backend。
- **角色差异不在 context 里**：角色 prompt 不由 `buildAgentTask` 拼接，由 backend adapter 在调用时加上（见下节）。
- **manifest 模式下 Agent 要能读产出目录**：产出目录在 `workingDirectory` 之外，Claude adapter 用 `additionalDirectories: [log.outputsDir]` 单独放开这一个目录，不动 `permissionMode` 和 `allowedTools`。Codex 的 `read-only` / `workspace-write` 限制写而非读，但仍以实测为准。

### 3.4 adapter 如何使用 context

`runAgent` 收到的 `AgentRunParams.task` 就是上面构建好的完整 context。

- **Codex**：`buildPrompt` 把 `roles.<agent>.prompt` 放在最前，后面直接接 `params.task`。
- **Claude**：`roles.<agent>.prompt` 作为 `systemPrompt.append`，用户 prompt 就是 `params.task`。
- adapter 不再额外拼 `Goal / cwd / workspace`：这三段只由 `prompts.ts` 的 `buildDispatchTask` / `buildAgentTask` 写一次。重试类任务（`buildDispatchRetryTask`、`buildJudgeRetryTask`）不带这三段，因为它们在同一会话内续接，前文已有。
- 两个 adapter 都按角色保存 session（Codex 的 thread，Claude 的 `resume` session id），同一 Agent 的多次调用在 backend 侧续接同一会话。不同 Agent 不共用 session id，`agent-sessions.json` 记录对应关系。

## 4. 特殊 handoff

| 场景 | 行为 |
| --- | --- |
| Judge 输出不合规 | `settleJudgeDecision` 在同一 Judge 会话内用 `buildJudgeRetryTask` 重试一次。仍不合规则升级为人工问题（`buildJudgeEscalationQuestion`）：问题里附 result summary，Human 在 `SATISFIED / NOT_SATISFIED / NEED_HUMAN` 中选一个，默认 `NOT_SATISFIED`。选择经 `parseHumanJudgeDecision` 解析、`buildHumanJudgeRecord` 按决策表校验后，作为带"由 Human 选择"标注的 `Latest Judge decision` 交给 Supervisor。两次非法输出都保留在历史里 |
| Agent 因权限被阻塞 | adapter 在错误归一化处把权限或沙箱拒绝转成 `PermissionBlockedError`（`normalizeBackendError`），Runtime 按类型识别，用 `buildPermissionBlockedOutput` 生成 `PERMISSION_BLOCKED` 文本作为该 Agent 的产出，`kind` 记为 `blocked`、状态 `failed`，控制权回到 Supervisor，由它去问人。判定只认强特征（`operation not permitted`、`EACCES`/`EPERM`、`permission denied`、`read-only file system`、`sandbox` 与拒绝类动词同现）；`denied`/`not allowed`/`forbidden`/`approval` 单独出现不算，配额与鉴权类错误直接抛出、结束运行。原始错误通过 `cause` 保留。**已知限制**：Claude 的权限拒绝多以 `SDKResultError` 返回而非抛错，该路径当前会被记成 `completed` + `(no output)`，见 `openspec/changes/2026-12-09-manifest-context/proposal.md` 的 Known Limitations |
| 派发预算耗尽 | 循环超过 `maxTurns` 后，Runtime 用 `buildForcedFinalTask(outputs)` 让 Supervisor 总结当前状态，写入 `result.md` |

## 5. 可观测性

每次 handoff 在 `session.md` 里写两条 trace，`phase` 为 `handoff`：

1. `Supervisor Agent → <目标>`：`input` 是 `dispatch.task`，状态 `started`。
2. `<目标> → Supervisor Agent`：`input` 是 `dispatch.task`，`output` 是 Agent 产出，状态 `completed` 或 `failed`。Judge 的 trace 还带 `metadata`（决策名和对应字段）。

被拦截的派发写 `Runtime` 的 `error` trace，不产生 handoff 记录。

`session.md` 里每个被记录的步骤只有三部分：`Input`、`Output` 和执行结果（`result` 状态行、`summary`，有 `metadata` 时再附 `Result detail` 块）。实时输出同理，每条 trace 最多打印 `[input]`、`[output]`、`[result]` 三行。SDK 的生命周期事件（thread/turn 开始与结束、推理片段、系统事件）没有 input 也没有 output，不会被记录；进行中的命令只在完成后记录一次。

## 6. 已知特点

这些来自当前实现，改动前需要知道：

- 历史默认全量传递（`contextMode: full`），没有截断。运行越长，每次 handoff 的 prompt 越大。`manifest` 模式把旧条目压成索引行，代价是 Agent 必须按路径读文件；读不到文件时它应当上报而不是推测。
- 清单模式不是严格 O(n)：每步仍是 K 条全文加 (n−K) 条索引行，只是索引行的常数比全文小一个量级。
- 产出文件会随运行增长：每条历史一个文件，内容不截断。目前没有清理策略。
- Codex 每次调用都会把角色 prompt 放在任务前面重发一遍，即使 thread 是续接的。
