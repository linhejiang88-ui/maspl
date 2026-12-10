# 3.4 清单式上下文：实现方案

> 目标：把 `outputs[]` 从"每轮全量塞进 prompt"改成"落盘 + 清单 + 按需读取"，同时引入 `kind`/`status`（3.2）——两者一起做，让字段一出生就被消费。
> 本文是实现计划，不含代码改动。

## 0. 一句话

改动集中在 4 个文件：`types.ts`（加字段）、`session-log.ts`（写文件）、`prompts.ts`（渲染清单）、`loop.ts`（单一出口记录产出）；另外 `config/roles.ts` 加开关、`claude/adapter.ts` 加一个可读目录。默认关闭，行为不变。

## 1. 先解决一个决定成败的前提：agent 能不能读到那些文件

这是整个方案唯一的硬风险，比改代码本身重要。

`log.dir` 是 `<workspace>/.maspl/runs/<run-id>`，而 `workspace` 默认是 `~/.maspl/project/<task-name>/`；agent 的 `cwd` 却是 `workingDirectory`（用户的项目目录）。**两者默认不是同一个目录**，所以清单里的文件路径落在 agent 的 cwd 之外。

| Backend | 现状 | 后果 | 修法 |
| --- | --- | --- | --- |
| Claude | `cwd: params.workingDirectory`（`claude/adapter.ts:47`） | 读 cwd 外文件大概率触发权限询问，`acceptEdits` 下可能直接失败 | SDK 支持 `additionalDirectories`（`sdk.d.ts:1168`），把 outputs 目录加进去 |
| Codex | `workspace-write` / `read-only`（`codex/adapter.ts:319`） | 这两个模式限制的是**写**，读通常不受限 | 无需改动，但**必须实测**；读不到就降级 |

**如果读不到，方案会静默失败**：agent 拿到一份打不开的清单，然后开始编造——比今天全量喂历史更糟。所以：

- 清单末尾必须写死一句约束：读不到就向 Supervisor 报告，不要根据摘要推测内容。
- 保留"最近 K 条展开"，让大多数步不需要读文件就能干活。
- 实测不通过时的降级方案：把 outputs 移到 `<workingDirectory>/.maspl/runs/<run-id>/outputs/`。`.gitignore` 里已有 `.maspl/`（无前导斜杠，任意层级都忽略），不会污染用户仓库；代价是产物分散在两个目录树。

## 2. 数据流

**改造前**：`backend.runAgent()` → `outputs.push({agent, task, output})` → 每步 `formatAgentOutputs(outputs)` 全文拼进 prompt。

**改造后**：`backend.runAgent()` → `recordOutput()` 统一出口：

1. 生成序号 `index = outputs.length + 1`
2. `log.writeAgentOutput({index, agent, kind, status, task, output})` 落盘，拿到绝对路径
3. `outputs.push({index, agent, kind, status, task, output, outputPath})`
4. 渲染时按模式走 `formatAgentOutputsFull` 或 `formatAgentOutputManifest`

关键点：**只有 `recordOutput()` 一处写 `outputs`**，6 个 push 点全部改成调它。否则 6 处各填 `kind`，必然漂移——这正是上一轮说的"未消费字段是负债"，这里靠单一出口消掉。

## 3. 改动清单

### 3.1 `src/orchestration/types.ts`

```ts
export type AgentOutputKind =
  | "agent_output"    // builder / critic / judge 的正常产出
  | "judge_retry"     // Judge 协议不合规后的重试输出
  | "human_answer"    // Supervisor 派发 human 的回答，或 Judge 升级人工的回答
  | "runtime_block"   // 上游缺失拦截、Judge 协议失败反馈
  | "blocked"         // 权限/沙箱阻塞（PERMISSION_BLOCKED）
  | "interrupted";    // 轮数上限中断（AGENT_INTERRUPTED）

export type AgentOutputStatus = "completed" | "failed";

export type AgentOutput = {
  index: number;
  agent: string;
  task: string;
  output: string | undefined;
  kind: AgentOutputKind;
  status: AgentOutputStatus;
  outputPath?: string;   // 落盘后的绝对路径；output 为空时也可能有（文件里写 "(no output)"）
};
```

`RunOrchestrationParams` 加：

```ts
contextMode?: "full" | "manifest";   // 默认取 roles.runtime.contextMode
manifestRecentK?: number;
```

### 3.2 `src/logging/session-log.ts`

`SessionLog` 加两个成员：

```ts
outputsDir: string;
writeAgentOutput(params: {
  index: number;
  agent: string;
  kind: AgentOutputKind;
  status: AgentOutputStatus;
  task: string;
  output: string | undefined;
}): Promise<string>;   // 返回绝对路径
```

实现要点：

- `outputsDir = path.join(dir, "outputs")`，`createSessionLog` 里 `mkdir`。
- 文件名 `<index>-<slug>.md`，slug 由 agent 名派生（`Builder Agent` → `builder`），序号保证唯一。
- 文件内容就是今天的渲染格式（`## <n>. <agent>` / `Task:` / `Output:`），外加一行 front matter 式头部记录 `kind` / `status`。这样文件本身可读，也能被 grep。
- 不做大小限制。单个产出可能很大，但落盘不占 prompt，不需要截断。

**为什么放在 log 层而不是 loop**：`log` 是唯一持有 run 目录的对象，且 `AgentRunParams` 已经带着 `log`，Claude adapter 想拿 outputs 目录不用新增传参。

### 3.3 `src/config/roles.ts`

`runtime` schema 加两个字段，默认值保证行为不变：

```ts
contextMode: z.enum(["full", "manifest"]).default("full"),
manifestRecentK: z.number().int().positive().default(3)
```

注意 `rolesConfigSchema` 里 `runtime` 有 `.default({...})` 整块默认值，新增字段要同时补进那个字面量，否则 `z.object` 的 default 不会自动套用子字段默认值。

### 3.4 `src/orchestration/prompts.ts`（主要改动）

新增 3 个函数，改造 1 个：

```ts
// 保留今天的实现，改个名，供 full 模式和强制收尾使用
export function formatAgentOutputsFull(outputs: AgentOutput[]): string;

// 清单渲染
export function formatAgentOutputManifest(
  outputs: AgentOutput[],
  recentK: number
): string;

// 单条是否展开
function shouldExpand(entry: AgentOutput, outputs: AgentOutput[], recentK: number): boolean;

// 确定性摘要，不调模型
function summarizeOutputForManifest(entry: AgentOutput): string;
```

清单渲染格式（保持今天的 `## n. <agent>` 前缀，测试断言 `## 1. Critic Agent` 是子串匹配，加 `· kind · status` 不会破）：

```text
Agent outputs so far:
Full text is included for the most recent 3 entries and for every unresolved blocker,
interruption, or Judge decision. Indexed entries show a one-line summary and a file path;
read the file when you need the detail, and do not guess at content you have not read.

## 1. Builder Agent · agent_output · completed
Task:
Build v1.
Summary: VERSION: examples/demo/code/v1; ENTRY_COMMAND: python v1/predict.py
Full output: /Users/linus/.maspl/project/demo/.maspl/runs/2026-12-09-161200-ab12cd/outputs/1-builder.md

## 2. Critic Agent · blocked · failed
Task:
Review v1.
Output:
PERMISSION_BLOCKED
Agent: Critic Agent
...
```

`buildDispatchTask` / `buildAgentTask` 各加一个 `contextMode` 分支；`buildForcedFinalTask` **固定用 full**（收尾要写 `result.md`，只有一次调用，不值得为省 token 冒摘要失真的风险）。

### 3.5 `src/orchestration/loop.ts`（主要改动）

- 新增 `recordOutput()`，6 个 push 点全部替换：

| 原位置 | kind | status |
| --- | --- | --- |
| `loop.ts:86` human 派发回答 | `human_answer` | `completed` |
| `loop.ts:97` 上游缺失拦截 | `runtime_block` | `failed` |
| `loop.ts:128` 正常 agent 产出 | `agent_output`，若 `handoffStatus === "failed"` 则为 `blocked`/`interrupted` | `completed` / `failed` |
| `loop.ts:286` Judge 重试输出 | `judge_retry` | `completed` |
| `loop.ts:301` Judge 升级人工回答 | `human_answer` | `completed` |
| `loop.ts:359` Judge 协议失败反馈 | `runtime_block` | `failed` |

- `recoverAgentFailure` 的返回值从 `{output, summary}` 扩成 `{output, summary, kind}`，让"中断"和"权限阻塞"在账本里分开（今天两者都记 `failed`，只能靠文本哨兵区分）。
- `handoffStatus` 局部变量删掉，trace 的 status 改从 `recordOutput` 的返回值取——消掉 A.3-2 说的双份漂移。

### 3.6 `src/claude/adapter.ts`

`options` 里加：

```ts
additionalDirectories: [params.log.outputsDir]
```

一行。`AgentRunParams` 不需要新增字段，`log` 已经在里面。

### 3.7 顺手能修的两个 bug

有了 `kind`/`status` 之后，这两处不用再靠哨兵字符串：

- `validateDispatchPrerequisites`（`loop.ts:230`）：`hasAgent` 的判定从 `output.trim().length > 0` 改成 `entry.status === "completed"`。今天被阻塞的 Builder 也算"有产出"，Critic 会去评审一段阻塞说明。
- `summarizeResultForHuman`（`prompts.ts:347`）：只取 `kind === "agent_output" && status === "completed"` 的最新一条，避免把 `PERMISSION_BLOCKED` 当结果摘要给人工。

这两条是**行为变更**，需要单独的测试和一次明确的决定（`requireUpstreamOutput` 的语义会变严）。

## 4. 需要定义的三个规则

**（1）"未闭合"怎么判。** 建议：展开 = 最近 K 条 ∪ 最新一条 `judge_retry`/裁决 ∪ 「其后没有同 agent `completed` 产出」的 `blocked`/`interrupted`。最后这条是关键——一个被阻塞的 Builder 如果后来重派成功了，旧的阻塞条目就该收进索引，不该一直占着全文。

**（2）摘要怎么生成。** 确定性规则，不调模型：取 `Output:` 之后第一段非空内容，压平空白，截断 200 字符；`PERMISSION_BLOCKED`/`AGENT_INTERRUPTED` 取 `Reason:` 行；Judge 取 `decision` + `reason`。可复用现有的 `truncateForSummary`。

**（3）K 取多少。** 默认 3。K 越大越安全越贵；K=3 覆盖"上一轮 Builder + 上一轮 Critic + 最新一条"这个最常见的工作集。

## 5. 成本要诚实说

不是严格的 O(n)。清单模式下每步 prompt ≈ K 条全文 + (n−K) 条索引行。索引行约 120 字符，所以**总成本从 O(n²) 降到 O(n·(K + 索引))，索引部分仍是线性，但系数小一个量级**。

按一次 30 步、每条产出 2000 字符估：今天最后一步 prompt ≈ 58k 字符，累计 ≈ 900k；清单模式（K=3）最后一步 ≈ 9k，累计 ≈ 150k。**约 6 倍**，步数越多差距越大。

内存里的 `outputs[]` 仍保留全文，没有变化。

## 6. 兼容与灰度

- `contextMode` 默认 `full`，**默认行为与今天完全一致**，现有 5 个断言历史格式的测试（`orchestration-loop.test.ts` 的 `:916`、`:1033`、`:1034`、`:1365`，以及 `:956`/`:1245` 的否定断言）全部不受影响。
- 只有显式配 `manifest` 才走新路径，出问题可以一行配置退回。
- `handoff.md` §3.1 和 `openspec/specs/agent-orchestration/spec.md` 需要同步：前者补 manifest 渲染格式，后者加一条 requirement（"上下文模式不影响 Judge 裁决校验"这类边界）。

## 7. 测试

新增（`test/orchestration-loop.test.ts` 或独立 `manifest-context.test.ts`）：

1. `manifest` 模式下最近 K 条是全文、更早的是索引 + 路径
2. 被阻塞的 Builder 在其后没有成功产出时保持全文；重派成功后转索引
3. 每个 `outputs[]` 条目都有对应文件，且文件内容含完整 output
4. 索引条目的路径真实可读（`readFile` 断言）
5. `full` 模式输出与今天逐字一致（回归护栏）
6. 强制收尾始终用 full

## 8. 不做什么

- 不做摘要模型调用（成本、延迟、不确定性）。
- 不做文件清理/轮转（run 目录本来就是一次性的）。
- 不改 `session.md` 的格式（它已经全量记录了 trace）。
- 不动 `agentroles.yaml` 里 supervisor 的 prompt（它现在靠读 `PERMISSION_BLOCKED` 字样识别阻塞，改它会影响用户的自定义配置）。

## 9. 实施顺序

可以拆成 3 个可独立合并的 PR：

1. **落盘**：`session-log.ts` 加 `writeAgentOutput`，`loop.ts` 统一走 `recordOutput`，但渲染仍用 full。行为零变化，只是多写文件。
2. **类型化 + 修两个 bug**：加 `kind`/`status` 并让 `validateDispatchPrerequisites`、`summarizeResultForHuman` 消费它。行为有小幅变更，需单独决定。
3. **清单渲染 + Claude `additionalDirectories` + 实测 Codex 可读性**：加 `contextMode` 开关，默认仍 full；实测通过后再改默认值。

第 1 步和第 2 步不改 prompt 形状，风险最低；第 3 步才需要动文档和 spec。
