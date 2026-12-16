# OREL: Orchestration of Recursive Execution Loops

OREL 是一个本地递归执行环 CLI，用来驱动复杂的优化任务，不限于写代码：Runtime 编排「执行 → 质疑 → 裁决」的回路并反复重入，直到验收通过。四个角色由 Runtime 调度，Claude 和 Codex 只是执行 Agent 任务的 backend adapter，不拥有编排逻辑。

| 角色 | 职责 |
| --- | --- |
| Supervisor | 接收用户目标和所有 Agent 输出，决定下一步由谁执行、做什么 |
| Builder | 拆解计划，在工作目录里执行具体步骤 |
| Critic | 审查 Builder 的输出，提出风险、问题和反对意见 |
| Judge | 判定 `SATISFIED`、`NOT_SATISFIED` 或 `NEED_HUMAN` |

## 目录

- [适用场景](#适用场景)
- [设计原则](#设计原则)
- [快速开始](#快速开始)
- [CLI 参考](#cli-参考)
- [配置](#配置)
- [工作流程](#工作流程)
- [协议与校验](#协议与校验)
- [Human-in-the-Loop](#human-in-the-loop)
- [产出文件](#产出文件)
- [示例](#示例)
- [开发](#开发)
- [范围说明](#范围说明)

## 适用场景

OREL 面向今天仍靠人工串联的优化循环：

1. 写代码：在 Claude Code 里写，在 Codex 里 Critic，反复迭代直到验收。
2. Prompt 迭代：分析文档、写 Prompt、跑 TestCase、优化 Prompt，重复到达标。
3. 算法工程：训练点击率模型时搜索超参和特征处理，跑模型、看 AUC/F1，持续搜索。

这些流程里 AI 往往已经参与，但串联、评估和判断仍由人完成。OREL 把执行、评估、判断交给 Agent，人负责审核、验收、审批和纠错。

## 设计原则

1. **Agent 为核心**：AI 是决策与执行层，不是挂在传统流程上的外部工具。
2. **极简框架**：复用本地 Codex 和 Claude Code 的 CLI/SDK，不重复实现 bot 或 coding agent。
3. **Human-in-the-Loop**：AI 自动干活，关键节点由人确认、审批、纠错，最终决策权在人。

## 快速开始

前置条件：

- Node.js 22+。
- 本地 Codex 和 Claude Code 已安装、已认证、已配置可用的 LLM 访问，在 `PATH` 中可用，并能独立执行成功。

```bash
pnpm install          # 仓库只带 pnpm-lock.yaml；没有 pnpm 时用 npm install，但不要提交新的 lockfile
pnpm run build        # 输出到 dist/

node dist/cli.js run \
  --task-name fix-tests-demo \
  --goal "Fix the failing tests and explain what changed" \
  --roles agentroles.yaml
```

四个角色的 prompt 正文在 `src/roles/<role>/prompt.md`（唯一来源）；仓库根目录的 `agentroles.yaml` 是默认编排，用 `role:` 引用它们，只声明 backend、model、权限、工具范围与运行预算。换任务时复制一份编排（或 `src/roles/agentroles/` 下的现成 preset）只改参数；任务级约定用 `promptAppendFile` 补片段，不要复制整段角色 prompt。引用语法见 `src/roles/README.md`。

免构建运行：`npm run dev -- run --task-name ... --goal ... --roles agentroles.yaml`。

## CLI 参考

### `orel run`

| 参数 | 说明 |
| --- | --- |
| `--task-name <name>` | 必填，必须是单个路径段 |
| `--goal <text>` | 用户目标 |
| `-r, --roles <path>` | roles 文件，默认 `agentroles.yaml` |
| `--max-turns <n>` | 覆盖 `runtime.maxTurns` |
| `--timeout-ms <n>` | 覆盖长时运行提醒间隔（毫秒）：Agent 单次调用每运行满这么久就在日志里提醒一次，不会中断它 |
| `--auto-pass-human` | 无人值守：人工节点自动按默认项作答，详见 [Human-in-the-Loop](#human-in-the-loop) |

运行记录默认写到 `~/.orel/project/<task_name>/`。

## 配置

OREL 只有两个配置入口：本地 Codex / Claude Code 环境，以及 `agentroles.yaml`。

角色分工写在 `src/roles/<role>/prompt.md`（通用纪律，改一处对所有引用它的配置生效）；`agentroles.yaml` 及其 preset 只做编排：每个 Agent 用哪份 prompt（`role` / `promptFile`，可用 `promptPrepend(File)` / `promptAppend(File)` 补片段）、backend、权限、工具与运行预算。Judge 的输出协议由 Runtime 内置决策表下发。Runtime 不按任务文本推断执行模式，也没有内置的"先出计划、再批准执行"门禁。

现成 preset：`src/roles/agentroles/agentroles_simple_chinese_emo.yaml`（四角色纯引用，只含编排参数）。恢复指纹覆盖编排文件与全部被引用的 prompt 文件：改任何一处，旧 run 都不能静默续跑。

### Backend

- Codex 通过 [Codex SDK](https://github.com/openai/codex/tree/main/sdk) 接入，Claude 通过本地 Claude Code CLI/SDK 接入。OREL 复用本地的认证、workspace 和权限，不维护远程 agent runtime。
- 默认 roles 让四个角色都跑在 Codex 上。按角色切换写 `backend: claude`。

### 工具与预算

- `runtime.allowedTools` 是硬 allowlist，只有 Claude backend 真正执行：角色工具先与 allowlist 取交集，再传给 Claude Agent SDK。Codex SDK 不接受工具名白名单，Codex 用 `sandboxMode` 限制能力。
- `runtime.requireUpstreamOutput: true` 时，没有完成的 Builder 产出会拒绝派发 Critic，没有 Builder/Critic 的完成产出会拒绝派发 Judge，并把协议错误回填给 Supervisor，防止它凭空编造上游结果。被权限阻塞或被中断的产出不算有效上游。默认 `false`，`examples/simple_chinese_emo` 已开启。
- `runtime.autoPassHuman: true` 等价于 `--auto-pass-human`，命令行优先。
- `runtime.contextMode`（默认 `full`）决定历史怎么进 prompt：`full` 每条产出全文附上；`manifest` 只展开最近 `runtime.manifestRecentK`（默认 3）条与仍未闭合的阻塞/中断条目，其余每条一行索引，带序号、角色、分类、状态、单行摘要和产出文件绝对路径。清单模式下 Agent 需要按路径读取文件，Claude backend 会把产出目录加入 `additionalDirectories`，不放宽 `permissionMode`。长跑任务用 `manifest` 能显著压住 prompt 体积，代价是多一次文件读取。
- `runtime.timeoutMs`（默认 1800000，即 30 分钟）只是提醒间隔：Agent 单次调用每运行满这么久，Runtime 在实时输出和 `session.md` 里写一条提醒，调用照常继续。真正会中断 Agent 的只有 `maxTurns`：超出时 Runtime 把 `AGENT_INTERRUPTED` 作为该 Agent 的产出交回 Supervisor，不结束整次运行。中断不会结束 Agent 启动的后台进程。

### Codex 沙箱

Codex backend 按角色配置选择沙箱：

| 角色配置 | 沙箱 |
| --- | --- |
| `permissionMode: plan` | `read-only` |
| `permissionMode: bypassPermissions` | `danger-full-access` |
| 其他 | `workspace-write` |

角色也可以用 `sandboxMode: read-only | workspace-write | danger-full-access` 直接指定。

**macOS 和本机环境不需要设置任何环境变量**，直接使用上表的 per-role 沙箱，写文件的角色（如 Builder）用 `workspace-write`。

`OREL_CODEX_SANDBOX=danger-full-access` 只用于部分 DSW 容器和 K8s 节点。这些环境禁用了 Linux 非特权 user namespace（`bwrap`），`read-only` 和 `workspace-write` 建不起来，所有命令都会以 `bwrap: No permissions to create a new namespace` 失败，Agent 连 `cat` 都执行不了。只有遇到这个错误时才设置：

```bash
OREL_CODEX_SANDBOX=danger-full-access node dist/cli.js run ...
```

该变量覆盖所有角色的沙箱（包括 `read-only`），per-role 隔离因此降级为只靠 prompt 约束。能建立沙箱的宿主不要设置它。

## 工作流程

续跑会尝试接回各角色的 backend 会话。若 provider 确认旧会话已失效且请求尚未开始，会新建会话并沿用运行历史。

Supervisor 是唯一的调度中心：每个 Agent 跑完都把产出交回 Supervisor，由它决定下一步。

```mermaid
flowchart LR
  Goal(["用户目标"]) --> S{{"Supervisor<br/>调度中心"}}

  subgraph loop ["每一轮：Supervisor 选一个 nextAgent"]
    direction TB
    B["Builder<br/>动手执行"]
    C["Critic<br/>挑问题"]
    J["Judge<br/>下裁决"]
    H(["Human<br/>确认 / 纠错"])
  end

  S -- "builder" --> B
  S -- "critic" --> C
  S -- "judge" --> J
  S -- "human" --> H

  B -- "产出、变更文件、验证信息" --> S
  C -- "问题、风险、质疑" --> S
  J -- "NOT_SATISFIED<br/>附修改方向，继续迭代" --> S
  J -- "NEED_HUMAN<br/>附问题与选项" --> S
  H -- "人工回答" --> S

  J == "SATISFIED" ==> S
  S == "done" ==> R[["result.md"]]

  classDef hub fill:#fde68a,stroke:#b45309,color:#000;
  classDef agent fill:#dbeafe,stroke:#1d4ed8,color:#000;
  classDef human fill:#fce7f3,stroke:#be185d,color:#000;
  classDef out fill:#dcfce7,stroke:#15803d,color:#000;
  class S hub;
  class B,C,J agent;
  class H human;
  class R out;
```

典型的一次运行：

| 步骤 | Supervisor 派发 | 结果 |
| --- | --- | --- |
| 1 | `builder` | 产出实现和验证信息 |
| 2 | `critic` | 指出问题和风险 |
| 3 | `judge` | `NOT_SATISFIED` 则回到步骤 1 带着修改方向再来；`NEED_HUMAN` 则进入 `human`；`SATISFIED` 则进入收尾 |
| 4 | `done` | 写出最终 `result.md`，运行结束 |

Supervisor 也可以不按这个顺序派发，例如跳过 Critic，或在任意时刻派发 `human`。

Supervisor 如何选定 handoff 对象、Runtime 如何构建 handoff context，详见 [handoff.md](./handoff.md)。

Runtime 每轮交给 Supervisor 一份最小 task：步数、用户目标、当前工作目录、OREL workspace、最近一次合规的 Judge 结论（有才出现，位于 `Agent outputs so far:` 之前）、已有 Agent 输出和返回协议。

## 协议与校验

### Supervisor 调度

Runtime 只解析 Supervisor 的调度输出：

```json
{"nextAgent": "builder | critic | judge | human | done", "task": "<给选中 Agent 的任务，尽量将 context summary 完成>"}
```

`task` 要尽量自带 context summary：目标、已完成的进展、上游产出的关键结论、本轮要做什么、验收口径。Runtime 虽然会附上完整的 Agent 历史，但那是原始记录，由 Supervisor 提炼过的摘要才是目标 Agent 最先读到的 handoff 信息。

- 格式由 Runtime 每轮注入的 JSON Schema 校验，`task` 不能为空或只有空白。Codex backend 把该 schema 转成 OpenAI Structured Outputs strict 模式要求的形式（见下文 `outputSchema`）作为 `outputSchema` 传给 SDK 做约束解码，Claude backend 按注入的协议说明输出。
- 旧的 `NEXT_AGENT:` / `TASK:` 行格式仍作为兜底接受，但只对不是整段 JSON 的输出生效：整段 JSON 校验失败就按 JSON 协议错误重试，不再从它的文本里找 `NEXT_AGENT:` 行。行格式要求 `NEXT_AGENT: <agent>` 独占一行（有多行时取最后一行），紧随其后的第一个非空行以 `TASK:` 开头，且 task 非空。
- 格式非法时，Runtime 带上协议错误让 Supervisor 重试一次。重试后仍非法则运行失败，不会当作任务完成。

### Judge 裁决

Judge 是唯一被机器校验输出的子 Agent。只接受单个 JSON 对象，并按内置决策表检查必填字段：

| decision | 必填字段 |
| --- | --- |
| `SATISFIED` | `reason` |
| `NOT_SATISFIED` | `reason`、`modificationDirection`、`instructionToSupervisor` |
| `NEED_HUMAN` | `reason`、`question`、`options`、`defaultIfBlank`、`instructionToSupervisor` |

裁决不合规时：

1. Runtime 在同一 Judge 会话内带上协议错误，加强重试一次。
2. 第二次仍不合规，则走人工通道。Runtime 先把当前结果整理成 result summary（最近一次 Builder / Critic 的输出摘要、最后一次 Judge 输出和协议错误），再由 Human 代替 Judge 直接选裁决：`SATISFIED`、`NOT_SATISFIED` 或 `NEED_HUMAN`。
3. Human 选定的裁决作为"最新 Judge 裁决"交给 Supervisor，并标注由 Human 选择。
4. 两次非法输出和协议错误都保留在历史里。`autoPassHuman` 打开时按 `Default if blank`（`NOT_SATISFIED`）自动作答，自动作答的结果永远不会被当作 `SATISFIED`。

### `outputSchema`

- Judge 契约只来自内置决策表：Runtime 由它生成一份扁平的 JSON Schema（只含上表 7 个内置字段，`decision` 与 `reason` 必填），用于 prompt 注入和 backend 下发；回包按决策表逐个决策校验必填字段，决策不需要的字段可以省略或为 `null`，内置字段以外的字段不校验、不读取。
- 任何角色（含 `judge`）上声明的 `outputSchema` 都被忽略：不合并、不校验、不下发，配置仍可加载，run 启动时写一条警告 trace。需要 Judge 额外交代的信息写进 role prompt，让它落在 `reason` 等内置字段里。
- Codex backend 下发前把 schema 转成 strict 模式的形式：根节点必须是 object，每个 object 的全部属性都列入 `required` 并设 `additionalProperties: false`，原本可选的属性改为可为 `null`。因此 Codex 上的 Judge 只能输出内置字段。
- `examples/simple_chinese_emo` 把指标、轮次、采纳版本和下一步动作写在 `reason` 开头的固定一行里（`metrics: ...; round: <n>/8; adoptedVersion: ...; requiredAction: ...`）。

### Builder / Critic

自由文本。Runtime 不因格式打回，只按"有没有产出"参与 `requireUpstreamOutput` 判断。Critic 的评测结论由 Judge 读文字归一化，所以评测类示例的 Critic prompt 用软约束要求写出实际命令、全量 eval 的真实数字、逐类指标和错例归因。

## Human-in-the-Loop

人工通道不依赖 backend 专属的人审 MCP tool。Runtime 自身不插入执行批准类问题，只在两种情况下启用：Supervisor 派发 `nextAgent: "human"`，或 Judge 连续两次裁决不合规。

`--auto-pass-human`（或 `runtime.autoPassHuman: true`）用于无人值守和测试。人工节点不再弹出交互提示，Runtime 直接作答，把带 `AUTO-PASS` 标记的回答写入历史后继续运行。

默认答案从问题里的选项列表取：

- 选项列表：优先取 `选项:` / `Options:` 标题下的编号列表，否则取最后一段编号列表。
- 默认项按以下顺序解析：`defaultIfBlank` → `Default if blank: …` → 选项行内的 `（Default if blank）` 标注 → `留空视为选项 N`。全部缺失时取第一个选项。

## 产出文件

Agent 在启动 `orel run` 的当前目录运行，只有 Builder 预期修改该目录。Runtime 只写 artifact workspace：

```text
<workspace>/result.md                          # 最终结论文档
<workspace>/.orel/runs/<run-id>/session.md
<workspace>/.orel/runs/<run-id>/agent-sessions.json
<workspace>/.orel/runs/<run-id>/run-state.json
<workspace>/.orel/runs/<run-id>/run-state.jsonl
<workspace>/.orel/runs/<run-id>/result.md     # 内部 result
<workspace>/.orel/runs/<run-id>/outputs/<index>-<agent-slug>.md
```

- `result.md` 应说明产出了什么、位于工作目录或 artifact workspace 的哪个路径，以及如何使用或验证。
- `agent-sessions.json` 记录每个 Agent 的 backend session id，不同 Agent 不共用同一个 id。
- `run-state.json` 和 `run-state.jsonl` 保存快照及事件日志。可以用 `orel state list -t <task>` 列出运行，以 `orel state show -t <task> -r <run-id>` 查看状态，或用 `state tail` 看最近的历史条目。
- `outputs/` 保存每条历史条目的全文：序号与历史序号一致，`agent-slug` 由角色名派生（`Builder Agent` → `builder`），文件头部记录 `kind` 与 `status`，输出不截断。`manifest` 模式的清单行直接指向这些文件。

### 续跑和交互命令

无人值守遇到未终结的同名运行时，默认 `--on-existing-run fail`。使用 `--on-existing-run resume` 续跑，多个候选时加 `--run-id <id>`。续跑可省略 `--goal`，用尽预算时须加 `--extend <n>`。使用 `--on-existing-run fresh` 创建独立运行。崩溃时正在执行的调用会留下核验提示，显式传入 `--inflight redo` 可重发。

交互停等时可用 `status`、`steps`、`tail`、`budget` 查询。错误停等可用 `continue` 或 `retry [n]`，此时 `extend <n>` 只调整预算。预算耗尽时须用 `extend <n>` 继续。等待人工答复时用 `answer <text>`；错误或预算停等时用 `steer <text>` 提供纠偏。用 `stop` 收尾交付，或用 `quit` 留待下次续跑。Ctrl-C 会请求中止当前调用，宽限期届满后重发会提示旧调用可能仍在后台修改工作目录。

macOS 可用 `caffeinate -s orel run ...` 保持运行，也可用 launchd 的 `KeepAlive` 配合同一 task-name 和 `--on-existing-run resume` 重启。断路器达到阈值时会拒绝续跑，`--force` 仅放行一次，失败计数随运行保留。

## 示例

| 目录 | 内容 |
| --- | --- |
| `examples/item_tagging` | 商品打标任务的 `agentroles.yaml`（自包含内联 prompt 示例） |
| `examples/simple_chinese_emo` | 中文情感分类评测任务（离线微调方案），含 `task.yaml`、数据和 `code/v{n}` 版本交付；预算台账由 Supervisor 记在派发消息里 |

## 开发

```bash
npm run typecheck
npm test              # vitest，不联网、不调真实模型，用假 AgentBackend
npm run build
```

代码入口：编排在 `src/orchestration/loop.ts`，prompt 文本在 `src/orchestration/prompts.ts`，协议与 schema 在 `src/orchestration/protocols.ts`，角色配置在 `src/config/roles.ts`，backend adapter 在 `src/backend/`。更多约定见 [AGENTS.md](./AGENTS.md)，设计规格见 `openspec/`。

## 范围说明

飞书、Telegram 等 gateway 集成不在 MVP 范围内。
