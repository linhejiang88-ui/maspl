# Multi-Agent Self-Play-Loop driven AI-Native workflow

MASPL 是一个本地多 Agent self-play CLI，用于驱动复杂优化任务，不只用于 coding 任务。它包含四个明确角色：

- `Supervisor Agent`：接收用户目标和所有 Agent 输出，决定下一步由哪个 Agent 执行，以及执行什么任务。
- `Builder Agent`：拆解计划并在 workspace 中执行具体步骤。
- `Critic Agent`：审查 Builder 的输出，提出风险、问题和反对意见。
- `Judge Agent`：判断结果是 `SATISFIED`、`NOT_SATISFIED` 还是 `NEED_HUMAN`。

Claude 和 Codex 只是 backend adapter。它们负责运行被选中的 Agent 任务，不拥有整体编排逻辑。

## 面向优化任务需求场景

MASPL 面向那些今天仍主要靠人工串联的优化循环：

1. 写代码场景：在 Claude Code 里写代码，在 Codex 里 Critic，不断交互迭代，直到满意验收。
2. Prompt 迭代场景：分析文档、编写 Prompt、运行 TestCase、优化 Prompt、继续 TestCase，重复直到达到要求。
3. 算法工程场景：训练点击率模型时寻找最优超参和最优特征处理方式，预设方案、跑模型、评估 AUC/F1，并持续重复搜索。

这些流程中虽然可能已经用了 AI Coding，但串联、评估和判断仍然常由人工完成。MASPL 的目标是把执行、评估、判断和人工交互交给 Agent 驱动，人负责审核、验收、审批和纠错。

## 原则

1. Agent 为核心：从一开始就把 AI 作为核心决策与执行层来设计，而不是在传统流程上外挂 AI 工具。
2. 极简 Agent 管理框架：复用本地 Codex 和 Claude Code 的 CLI/SDK 能力，避免重复实现 bot、coding agent 等能力。
3. Human-in-the-Loop：AI 可以自动干活，但关键节点必须由人确认、审批、纠错；AI 负责执行、辅助和推荐，人掌握最终决策权。

## 配置

MASPL 只有两个配置入口：

1. 本地 Codex 和 Claude Code 已安装、已认证、已配置可用的 LLM 访问、在 `PATH` 中可用，并且可以独立执行成功。
2. `agentroles.yaml` 定义每个 Agent 的 prompt、backend、权限、工具、运行预算以及 Critic/Judge 协议。

Backend 只是本地执行 adapter。MASPL 复用本地 CLI 环境、认证、workspace 和权限，不维护远程 agent runtime。

Codex 通过 [Codex SDK](https://github.com/openai/codex/tree/main/sdk) 接入；Claude 通过本地 Claude Code CLI/SDK 环境接入。默认 roles 让 Supervisor、Builder、Critic、Judge 全部运行在 Codex 上；Claude 仍可按角色启用（在 `agentroles.yaml` 里写 `backend: claude`），或用 `--backend claude` / `--backend codex` 覆盖本次运行所有 agent 的 backend 配置。

### Codex 沙箱

Codex backend 按角色配置选择沙箱：`permissionMode: plan` → `read-only`，`permissionMode: bypassPermissions` → `danger-full-access`，其余 → `workspace-write`；角色还可用 `sandboxMode: read-only | workspace-write | danger-full-access` 直接显式指定。

Codex 的 `read-only` 和 `workspace-write` 沙箱依赖 Linux 非特权 user namespace（`bwrap`）。在禁止它的容器里（DSW、部分 K8s 节点、Debian 未开 `kernel.unprivileged_userns_clone`），所有命令都会以 `bwrap: No permissions to create a new namespace` 失败，Agent 连 `cat` 都执行不了，Builder/Critic 无法产出任何真实结果。这类主机上把整次运行切到不依赖沙箱的模式：

```bash
MASPL_CODEX_SANDBOX=danger-full-access node dist/cli.js run ...
```

该变量覆盖所有角色的沙箱（包括 `read-only`），因此 per-role 沙箱隔离降级为只靠 prompt 约束；仅在宿主本身无法建立沙箱时使用。

## 安装

前置依赖：Node.js 22+ 和 pnpm。

```bash
pnpm install
pnpm run build
```

## 配置角色

生成默认 roles 文件：

```bash
node dist/cli.js init-roles
```

该命令会创建 `agentroles.yaml`，其中包含四个 Agent 的 prompt、权限、工具范围、运行预算和默认 backend。

## 运行

使用默认 per-agent backend：

```bash
node dist/cli.js run \
  --task-name fix-tests-demo \
  --goal "Fix the failing tests and explain what changed" \
  --roles agentroles.yaml
```

覆盖所有 agent 使用同一个 backend：

```bash
node dist/cli.js run \
  --task-name fix-tests-demo \
  --goal "Fix the failing tests and explain what changed" \
  --roles agentroles.yaml \
  --backend codex
```

常用参数：

```bash
--max-turns 30
--timeout-ms 1800000
--auto-pass-human
```

`--auto-pass-human` 用于无人值守和测试：Judge 返回 `NEED_HUMAN`、Supervisor 走 `nextAgent: "human"` 时不再弹出交互提示，Runtime 直接按问题里的 `Default if blank`（没有则取第一个选项）作答，把带 `AUTO-PASS` 标记的回答写入历史后继续运行。也可以在 `agentroles.yaml` 里固化为 `runtime.autoPassHuman: true`，命令行开关优先级更高。

`--task-name` 必填，并且必须是单个路径段。默认情况下，MASPL 会把运行记录写到：

```text
~/.maspl/project/<task_name>/
```

## 多 Agent 流程

```mermaid
flowchart TD
  User["用户目标"] --> Supervisor["Supervisor Agent"]
  Supervisor -->|"nextAgent=builder, task=实现任务"| Builder["Builder Agent"]
  Builder -->|"结果、变更文件、验证信息"| Supervisor
  Supervisor -->|"nextAgent=critic, task=评审 Builder 输出"| Critic["Critic Agent"]
  Critic -->|"发现的问题、风险、质疑"| Supervisor
  Supervisor -->|"nextAgent=judge, task=判断是否满足目标"| Judge["Judge Agent"]
  Judge -->|"SATISFIED / NOT_SATISFIED / NEED_HUMAN"| Supervisor
  Supervisor -->|"nextAgent=human"| Human["Human"]
  Human -->|"人工回答"| Supervisor
  Supervisor -->|"nextAgent=done"| Result["Result Artifact"]
```

Runtime 只解析 Supervisor 的调度输出：

```text
{"nextAgent":"builder | critic | judge | human | done","task":"<给选中 Agent 的任务>"}
```

调度格式由 Runtime 每轮注入的 JSON Schema 机器校验；走 Codex backend 时同一 schema 会作为 `outputSchema` 传给 SDK 做约束解码，Claude backend 则按注入的协议说明输出。旧版 `NEXT_AGENT:`/`TASK:` 行格式仍作为兜底被接受。如果调度输出格式非法，Runtime 会带上协议错误要求 Supervisor 重试一次；重试后仍然非法时，运行失败，不会静默当作任务完成。

Runtime 交给 Supervisor 的调度提示是"最小 task"：步数、用户目标、当前工作目录、MASPL workspace、最近一次已解析的 Judge 结论（本次运行已有合规裁决时才出现，置于 `Agent outputs so far:` 之前）、已有 Agent 输出和返回协议。角色之间的行为差异全部写在 `agentroles.yaml` 的 prompt 里，Runtime 不再按任务文本推断执行模式，也不内置"先出计划、再批准执行"的门禁；需要人确认范围、风险或权限时，由 Supervisor 走 `nextAgent: "human"`。

子 Agent 里只有 Judge 的输出被 Runtime 机器校验：

- Judge：只接受单个 JSON 对象（`SATISFIED` 加 `Reason:` 这类行格式裁决不再解析），按内置决策表校验该决策的必填字段：`SATISFIED` 需 `reason`；`NOT_SATISFIED` 需 `reason`、`modificationDirection`、`instructionToSupervisor`；`NEED_HUMAN` 需 `reason`、`question`、`options`、`defaultIfBlank`、`instructionToSupervisor`。裁决不合规时 Runtime 在同一 Judge 会话内带上协议错误加强重试一次；第二次仍不合规就走人工通道，让 Human 在"再派一次 Judge / 让 Supervisor 依现有产出继续 / 以当前状态收尾"之间选择（问题含编号选项与 `Default if blank`）。两次非法输出与协议错误都保留在历史里，`autoPassHuman` 打开时按 `Default if blank` 自动作答，但不算裁决通过。
- Builder / Critic：自由文本。Runtime 不因格式打回它们的输出，只按"有没有产出"参与 `requireUpstreamOutput` 判断；Critic 的评测结论由 Judge 读文字归一化，所以 Critic prompt 用软约束要求写出实际命令、全量 eval 的真实数字、逐类指标与错例归因。
- `outputSchema` 只对 `judge` 生效：Runtime 把内置决策表与 `roles.judge.outputSchema` 合并成同一份 schema，同时用于 prompt 注入、Codex backend 的结构化输出与回包校验；内置字段不可被 extras 删除或改类型，冲突时以内置为准并记警告。`builder` / `critic` 上声明的 `outputSchema` 会被忽略（配置仍能加载），Runtime 在 run 启动时写一条警告 trace。
- 两个评测示例已删除 Critic `outputSchema`，`evalStatus` 等降级为散文约定词；`examples/simple_chinese_emo` 的 `judge.outputSchema` 继续追加项目字段（`adoptedVersion`、`round`、`metrics`、`satisfiedResult`、`requiredAction`），其中 `satisfiedResult` 会额外校验与 `decision` 一致。
## 产出

Agent 会在启动 `maspl run` 的当前目录运行。每次运行会在 MASPL artifact workspace 内写入运行状态和内部 `result.md`：

```text
<workspace>/.maspl/runs/<run-id>/session.md
<workspace>/.maspl/runs/<run-id>/agent-sessions.json
<workspace>/.maspl/runs/<run-id>/result.md
```

模型最终结论文档也会写到 MASPL artifact workspace 根目录：

```text
<workspace>/result.md
```

`result.md` 应说明产出了什么、产出位于工作目录或 artifact workspace 的哪个路径，以及如何使用或验证。

`agent-sessions.json` 记录本次运行中每个 Agent 的 backend session id。不同 Agent 不能共享同一个 session id。

## 说明

- `runtime.allowedTools` 是硬 allowlist，但只有 Claude backend 真正执行它：Agent role tools 先与 allowlist 取交集再传给 Claude Agent SDK。Codex SDK 不接受工具名白名单，Codex backend 用 `sandboxMode`（见上）限制能力。
- `runtime.requireUpstreamOutput: true` 时，Runtime 会在没有 Builder 产出时拒绝 Critic 派发、在没有 Builder/Critic 产出时拒绝 Judge 派发，并把协议错误回填给 Supervisor，避免 Supervisor 凭想象编造上游评测结果；默认 `false`，`examples/simple_chinese_emo` 已开启。
- 只有 Builder 角色预期会修改当前目录；MASPL Runtime 写 artifact workspace 下的运行状态和最终结论文档。
- Human-in-the-Loop 通过 `nextAgent: "human"` 实现，不依赖 backend 专属的人审 MCP tool；Runtime 自身不会插入执行批准类问题，只在 Supervisor 派发 `human` 或 Judge 连续两次裁决不合规时启用人工通道。
- 打开 `--auto-pass-human`（或 `runtime.autoPassHuman: true`）后，人工确认改为自动通过：`nextAgent: "human"` 不再弹出交互提示，Runtime 直接按问题里的 `Default if blank`（没有则取第一个选项）作答，把带 `AUTO-PASS` 标记的回答写入历史后继续运行。也可以在 `agentroles.yaml` 里固化为 `runtime.autoPassHuman: true`，命令行开关优先级更高。

  默认答案取自问题里真正的选项列表：优先 `选项:` / `Options:` 标题下的编号列表，否则取最后一段编号列表；默认项按 `defaultIfBlank` → `Default if blank: …` → 选项行内的 `（Default if blank）` 标注 → `留空视为选项 N` 的顺序解析，全部缺失时取第一个选项。
- Judge 输出必须是单个 JSON 对象并满足内置决策表的必填字段（`SATISFIED` / `NOT_SATISFIED` / `NEED_HUMAN`）：先在同一会话内加强重试一次，仍不合规升级 Human，既不静默当作通过也不终止整轮 run。Builder / Critic 输出不做格式校验。
- 飞书、Telegram 等 gateway 集成不属于 MVP 范围。

## 示例

![MASPL multi-agent workflow](./example.png)
