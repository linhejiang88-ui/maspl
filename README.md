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

Codex 通过 [Codex SDK](https://github.com/openai/codex/tree/main/sdk) 接入；Claude 通过本地 Claude Code CLI/SDK 环境接入。默认 roles 使用 Codex 运行 Supervisor、Builder、Judge，使用 Claude 运行 Critic。传入 `--backend claude` 或 `--backend codex` 会覆盖本次运行中所有 agent 的 backend 配置。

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
```

`--task-name` 必填，并且必须是单个路径段。默认情况下，MASPL 会把运行记录写到：

```text
~/.maspl/project/<task_name>/
```

## 多 Agent 流程

```mermaid
flowchart TD
  User["用户目标"] --> Supervisor["Supervisor Agent"]
  Supervisor -->|"NEXT_AGENT: builder\nTASK: 实现任务"| Builder["Builder Agent"]
  Builder -->|"结果、变更文件、验证信息"| Supervisor
  Supervisor -->|"NEXT_AGENT: critic\nTASK: 评审 Builder 输出"| Critic["Critic Agent"]
  Critic -->|"发现的问题、风险、质疑"| Supervisor
  Supervisor -->|"NEXT_AGENT: judge\nTASK: 判断是否满足目标"| Judge["Judge Agent"]
  Judge -->|"SATISFIED / NOT_SATISFIED / NEED_HUMAN"| Supervisor
  Supervisor -->|"NEXT_AGENT: human"| Human["Human"]
  Human -->|"人工回答"| Supervisor
  Supervisor -->|"NEXT_AGENT: done"| Result["Result Artifact"]
```

Runtime 只解析 Supervisor 的调度输出：

```text
NEXT_AGENT: builder | critic | judge | human | done
TASK:
<给选中 Agent 的任务>
```

如果调度输出格式非法，Runtime 会要求 Supervisor 重试一次。重试后仍然非法时，运行失败，不会静默当作任务完成。

Runtime 交给 Supervisor 的调度提示是"最小 task"：步数、用户目标、当前工作目录、MASPL workspace、已有 Agent 输出和返回协议。角色之间的行为差异全部写在 `agentroles.yaml` 的 prompt 里，Runtime 不再按任务文本推断执行模式，也不内置"先出计划、再批准执行"的门禁；需要人确认范围、风险或权限时，由 Supervisor 走 `NEXT_AGENT: human`。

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

- `runtime.allowedTools` 是硬 allowlist。Agent role tools 会先与它取交集，再传给 backend 执行。
- 只有 Builder 角色预期会修改当前目录；MASPL Runtime 写 artifact workspace 下的运行状态和最终结论文档。
- Human-in-the-Loop 通过 `NEXT_AGENT: human` 实现，不依赖 backend 专属的人审 MCP tool；Runtime 自身不会插入执行批准问题。
- Judge 输出必须遵守 `SATISFIED` / `NOT_SATISFIED` / `NEED_HUMAN` 协议，字段缺失会被 Runtime 打回给 Supervisor 重新调度。
- 飞书、Telegram 等 gateway 集成不属于 MVP 范围。

## 示例

![MASPL multi-agent workflow](./example.png)
