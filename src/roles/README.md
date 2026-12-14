# 角色库与编排（roles）

这里是四个角色 prompt 正文的**唯一来源**。roles 配置（根 `agentroles.yaml`、`agentroles/` 下的 preset、你自己工程里的配置）只声明编排：用哪份 prompt、跑什么 backend / model、给什么权限与工具、预算多少。

```
src/roles/
├── supervisor/prompt.md                     # 通用 Supervisor 纪律
├── supervisor/train_bert_supervisor_prompt.md  # 任务变体：simple_chinese_emo 调度（含 Human 闸门与预算台账）
├── builder/prompt.md
├── builder/train_bert_builder_prompt.md     # 任务变体：离线 BERT 训练与 code/v{n} 盖章
├── critic/prompt.md
├── critic/eval_bert_critic_prompt.md        # 任务变体：全量 eval 执行与逐 label 诊断
├── judge/prompt.md
├── judge/eval_bert_judge_prompt.md          # 任务变体：eval 证据 + 轮次/预算台账裁决
└── agentroles/                              # 编排好的 preset（引用上面的角色，不复制正文）
    └── agentroles_simple_chinese_emo.yaml   # 引用四个 train_bert/eval_bert 任务变体
```

改通用纪律只改这里的 `.md` 一处，所有引用它的配置下次加载即生效。同一角色的多个变体用 `promptFile` 选件：`role: builder` 取通用纪律，`promptFile: builder/train_bert_builder_prompt.md` 取任务变体。任务变体从 `examples/simple_chinese_emo/agentroles.yaml` 逐字拆出（examples 本身不动），字节一致性由 `test/roles-refs.test.ts` 钉住。

## 引用语法

每个角色块（`supervisor` / `builder` / `critic` / `judge`，兼容 `main` / `reviewer`）支持：

| 键 | 语义 |
| --- | --- |
| `role: <name>` | `promptFile: <name>/prompt.md` 的简写，展开结果逐字相同 |
| `promptFile: <relpath>` | 基座 prompt 文件，相对 `rolesDir` |
| `promptPrepend` / `promptPrependFile` | 接在基座**之前**的片段（内联文本 / 文件，二选一） |
| `promptAppend` / `promptAppendFile` | 接在基座**之后**的片段（内联文本 / 文件，二选一） |

规则：

- **基座三选一**：`prompt`（内联）、`role`、`promptFile` 必须且只能出现一个，同时出现直接报错，没有静默优先级。
- 物化顺序：无片段时基座**逐字**使用（含结尾换行）；有片段时各部分去首尾空白后按 `prepend → 基座 → append` 以空行拼接。拼完为空、文件缺失或不可读都报错（带解析后的绝对路径），不会退化成空 prompt 继续跑。
- 引用路径相对 `rolesDir` 解析；`rolesDir`（顶层键）相对该 yaml 文件所在目录解析。允许 `..`；**拒绝绝对路径与 `~`**——机器相关路径会让同一份配置在不同机器上得到不同的恢复指纹。
- `rolesDir` 缺省 = 随包内置角色目录（开发态 `src/roles/`，构建后 `dist/roles/`），由代码模块位置推导，与 cwd 无关。工程自带角色库时写 `rolesDir: ./roles`。
- 角色块内的未知键会报错并列出允许键（拼错 `promptFlie` 不会被静默丢掉）。
- 恢复指纹覆盖入口文件 + 全部被引用文件：改任何一个被引用的 prompt，旧 run 就不能静默续跑。

## 写一个新 preset

```yaml
version: 1

supervisor:
  role: supervisor
  backend: codex
  model: inherit
  permissionMode: plan
  tools: []
  description: Dispatches Builder, Critic, Judge, and the Human gates.

builder:
  role: builder
  permissionMode: acceptEdits
  tools: [Read, Grep, Glob, Bash, Edit, MultiEdit, Write]
  description: Executes the task and stamps deliverables.
  # 任务级约定只补通用角色不知道的部分，例如：
  # promptAppendFile: agentroles/my_task/builder.md

critic:
  role: critic
  tools: [Read, Grep, Glob, Bash]
  description: Runs concrete validation on the full eval set.

judge:
  role: judge
  tools: [Read, Grep, Glob]
  description: Normalizes Critic evidence into one machine-checked verdict.

runtime:
  maxTurns: 45
  requireUpstreamOutput: true
```

运行：`maspl run -t <task> -g "<goal>" -r src/roles/agentroles/<preset>.yaml`。

**纪律**：任务级约定（数据可见性、交付目录、验收线、预算口径）走 `-g` 目标文本 / `task.yaml`，或者用 `promptAppendFile` 写只含项目事实的薄片段；**不要复制整段角色 prompt**——那正是本目录要消灭的重复。
