# Proposal

## Why

角色配置现在是**三份互不相干的全文**。仓库根 `agentroles.yaml`（14.7KB，prompt 占 83.2%）、`examples/simple_chinese_emo/agentroles.yaml`（26.3KB，prompt 占 48.5%）、`examples/item_tagging/agentroles.yaml`（13.9KB，prompt 占 84.8%）各自内联一整套 supervisor/builder/critic/judge prompt，合计约 36.7KB 正文，讲的是同一套角色纪律（直接执行、`CLARIFICATION_BLOCKED` / `PERMISSION_BLOCKED` 两类阻塞、Critic 必须跑全量 eval、Judge 归一化成单个 JSON 裁决）。

由此产生两个持续付出的代价：

- **改一处纪律要改 N 处**。比如 `agentroles.yaml:77` 那句 "Do not silently switch to a fallback such as `--no-api`"，以及 `agentroles.yaml:39-41` 的 "Do not weaken Critic by asking it to avoid required validation" —— 这类约束在每个 preset 里都有一份独立副本，preset 越多，遗漏越多，而遗漏是**静默**的：yaml 少写一句，Runtime 不会报错，只会跑出一个纪律更弱的 agent。
- **没有"只改编排"这个动作**。今天想开一个新任务，只能整份复制 roles 文件再逐段改；而实际想改的往往只是 `model` / `tools` / `permissionMode` / `runtime.maxTurns` 这几行编排参数。prompt 正文和编排参数写在同一个块里，两者就无法分别演进：通用纪律的改进进不了已有 preset，preset 里长出的任务级约定也回不到通用角色。

prompt 本身也没有独立文件这个位置。`AgentRole.prompt` 是 `string`（`src/types.ts:10-19`），`agentRoleSchema` 要求内联非空（`src/config/roles.ts:31-40`），全仓只有 `parseRolesConfig(raw, source)` 一个入口（`src/config/roles.ts:122`），`src/run.ts:61-63` 读文件、解析、按整份字节算指纹。没有任何机制能把一段 prompt 声明成"可被多个配置引用的东西"。

本 change 把角色 prompt 从 roles 配置里搬出来，落成 `src/roles/` 下可按名引用的角色库，roles 配置退化为**编排声明**：哪些角色、用哪份 prompt、跑在什么模型与权限上。

## What Changes

### 新增 `src/roles/` 角色库

```
src/roles/
├── supervisor/prompt.md          # 通用 Supervisor 纪律
├── builder/prompt.md
├── critic/prompt.md
├── judge/prompt.md
├── README.md                     # 引用与编排契约（怎么写 preset）
└── agentroles/                   # 编排好的 preset 集合
    └── agentroles_simple_chinese_emo.yaml
```

角色目录名用 `supervisor`（不是 `supervise`），与 `AgentRoleName`（`src/backend/types.ts:4`）、`roles.supervisor`、`defaultPermissionModeForAgent`（`src/config/roles.ts:17`）保持同一套词汇，不引入第二个名字。

目录而不是单文件，是为了给"同一角色的不同 prompt 变体"留位置（`src/roles/builder/eval.md`、`critic/zh.md`），让复用粒度落在角色内而不止于角色间。

### roles 配置新增引用键

四个角色块（含兼容键 `main` / `reviewer`）支持：`role`、`promptFile`、`promptPrepend`、`promptPrependFile`、`promptAppend`、`promptAppendFile`；顶层支持 `rolesDir`。拼接顺序固定 `prepend → base → append`。

- 基座来源三选一：`prompt`（内联，现状）/ `role: builder`（简写，等价 `promptFile: builder/prompt.md`）/ `promptFile: <相对路径>`。同时出现即报错，MUST NOT 按优先级静默择一。
- 引用路径相对 `rolesDir` 解析；`rolesDir` 缺省为**随包内置角色目录**（由 `src/config/roles.ts` 模块位置推导 `../roles/`，构建后即 `dist/roles/`），显式值相对该 yaml 所在目录解析。绝对路径与 `~` 拒绝。
- 引用文件缺失、读不到、拼完为空 → 报错并给出解析后的绝对路径，MUST NOT 退化成空 prompt 继续跑。

### 根 `agentroles.yaml` 改为引用者，`src/roles/agentroles/agentroles_simple_chinese_emo.yaml` 直接应用四角色

- 根文件的四段 prompt 正文**逐字搬进** `src/roles/<role>/prompt.md`，根文件自身只留编排参数与 `runtime`，成为默认 preset。
- `agentroles_simple_chinese_emo.yaml` **直接应用** `src/roles/` 下的角色配置：四段用 `promptFile` 引用从示例逐字拆出的任务变体（`supervisor/train_bert_supervisor_prompt.md`、`builder/train_bert_builder_prompt.md`、`critic/eval_bert_critic_prompt.md`、`judge/eval_bert_judge_prompt.md`），preset 自身只声明编排：`backend` / `model` / `tools` / `permissionMode` / `sandboxMode` / `description` / `runtime`。编排参数与变体正文均取自示例配置，行为与示例一致。
- 任务变体是任务级资产（含数据可见性、`code/v{n}` 盖章、预算台账、逐 label 诊断），与通用角色（`<role>/prompt.md`）并存于同一角色目录；换任务复用通用纪律时改回 `role:`，项目事实用 `promptAppendFile` 补薄片段，MUST NOT 回到整段复制 prompt。

### 指纹覆盖引用集合

`rolesHash` 从"整份 roles 文件字节哈希"（`src/run.ts:63`）改为"入口文件 + 全部被引用 prompt 文件"的集合哈希。改一个被引用的 prompt 文件后，旧 run MUST NOT 能静默续跑。

### 行为零变化的部分

`RolesConfig` 对外契约不变（`prompt` 仍是物化后的 `string`），两个 adapter 取 prompt 的方式不变（`src/codex/adapter.ts:178`、`src/claude/adapter.ts:53-56`），`prompts.ts` / `protocols.ts` 文本不动，**`examples/` 一个文件都不改**——示例继续用内联 prompt，走原解析路径。

## Capabilities

### New Capabilities

（无新增 capability，复用现有 `agent-orchestration` 的配置契约与 `run-state-recovery` 的身份校验。）

### Modified Capabilities

- `agent-orchestration`: 新增"角色 prompt 可复用编排"（引用语法、解析顺序、严格键、内置角色随包分发）；修订"随包角色配置描述直接执行"中"根文件是唯一来源"的表述——默认 prompt 的唯一来源变为 `src/roles/<role>/prompt.md`，根文件是其引用者，二者合起来仍是单一来源。
- `run-state-recovery`: 修订"恢复是身份敏感的"——roles 指纹 MUST 覆盖全部被引用的 prompt 文件；状态身份新增只读的 `rolesSources` 便于 `state show` 定位改动来源。

## Impact

- 配置契约：`src/config/roles.ts` 新增解析层（`resolveRoleRefs` / `loadRolesConfig` 返回 `{ roles, sources, rolesHash }`），`parseRolesConfig` 保持同步语义并对未解析引用报错。`src/types.ts` 的 `RolesConfig` 不变，新增 `RolesSources` 类型。
- 调用点：`src/run.ts:61-63` 换成解析后的物化配置与集合指纹；`src/orchestration/state.ts` 的 `RunIdentity` 增可选 `rolesSources`。
- 新增文件：`src/roles/{supervisor,builder,critic,judge}/prompt.md`、`src/roles/README.md`、`src/roles/agentroles/agentroles_simple_chinese_emo.yaml`。
- 改写文件：根 `agentroles.yaml`（prompt → 引用）；`package.json` 的 `build` 增加资源复制（tsconfig 只编 `src/**/*.ts`，`tsconfig.json` 的 `include` 不含 `.md`/`.yaml`），否则构建后 `dist/roles/` 不存在、默认配置直接解析失败。
- 测试：`test/helpers/default-roles.ts` 现在直接 `readFileSync` 根文件后同步解析，必须改为解析引用的加载路径；`test/roles-contract.test.ts:15-33` 的 `collectRolesFiles` 只扫根文件与 `examples/*/agentroles.yaml`，必须纳入 `src/roles/agentroles/*.yaml` 且对 preset 校验**物化后**的 prompt（否则 preset 没有 judge JSON 示例，契约测试直接失真）；`test/roles.test.ts` 的字符串断言改跑物化结果；新增 `test/roles-refs.test.ts`。
- 文档：`README.md:60/81-83`、`README-EN.md:33/62/83` 描述"根文件定义每个 Agent 的 prompt"，需改为"prompt 在 `src/roles/`，根文件是默认编排"。
- 不影响：`examples/`（含其两个 agentroles.yaml）、Runtime 调度协议、Judge 决策表、run 产物布局。
- 分阶段：第 1 组（搬文本 + 解析 + 零变化锚点）可单独合并；第 4 组（preset）依赖第 1–3 组。
