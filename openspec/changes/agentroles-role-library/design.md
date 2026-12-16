# Design

本文件定死引用契约、解析顺序、指纹口径与迁移边界。凡"必须/禁止"级别的行为，`specs/` 里有对应 requirement。

## 1. 布局

```
src/roles/
├── supervisor/prompt.md
├── builder/prompt.md
├── critic/prompt.md
├── judge/prompt.md
├── README.md
└── agentroles/
    └── agentroles_simple_chinese_emo.yaml
```

- 每角色一个目录，默认正文固定为 `<role>/prompt.md`（默认配置解析出的来源集合因此是 5 项：入口 + 4 个 prompt 文件，见 §7）。目录而非单文件的收益：一个角色可以有多个变体（`builder/eval.md`、`critic/zh.md`），preset 能在角色内部选件，而不是只能在"整份 roles 文件"级别复制。
- 角色名沿用 `supervisor`，与 `AgentRoleName`（`src/backend/types.ts:4`）、`RolesConfig.supervisor`（`src/types.ts:32`）一致。`supervise` 这个名字会制造第三套叫法（`supervisor` / `orchestrator` / `supervise`），`session.md` 与 trace 里已经出现前两者。
- `src/roles/agentroles/` 放编排好的 preset，与角色正文同层不同目录：**preset 引用角色，角色不引用 preset**，不形成环。
- `src/roles/**/*.md` 与 `src/roles/agentroles/*.yaml` 是运行时读取的数据文件，不是代码。`tsconfig.json` 的 `include` 只有 `src/**/*.ts`，所以 tsc 不会带它们进 `dist/`——见 §6。

## 2. 引用语法

以 preset 为例（`src/roles/agentroles/agentroles_simple_chinese_emo.yaml`）：

```yaml
version: 1

# 不写 rolesDir：用随包内置角色目录（src/roles 或 dist/roles）

supervisor:
  role: supervisor            # → <rolesDir>/supervisor/prompt.md
  backend: codex
  model: inherit
  permissionMode: plan
  tools: []
  description: Dispatches Builder, Critic, Judge, and the Human gates; it does not edit files.

builder:
  role: builder
  backend: codex
  model: inherit
  permissionMode: acceptEdits
  sandboxMode: danger-full-access
  tools: [Read, Grep, Glob, Bash, Edit, MultiEdit, Write]
  description: Builds the classifier version and stamps it into code/v{n}.

critic:
  role: critic
  promptAppendFile: agentroles/simple_chinese_emo/critic.md   # 可选的编排位，本 preset 不使用
  tools: [Read, Grep, Glob, Bash]

judge:
  role: judge
  tools: [Read, Grep, Glob]

runtime:
  backend: codex
  maxTurns: 45
  requireUpstreamOutput: true
```

角色块新增六个键：

| 键 | 类型 | 语义 |
| --- | --- | --- |
| `role` | string | `promptFile: "<role>/prompt.md"` 的简写，值只能是 `supervisor` / `builder` / `critic` / `judge` / `main` / `reviewer` 之一 |
| `promptFile` | relpath | 基座 prompt 文件，相对 `rolesDir` |
| `promptPrepend` / `promptPrependFile` | string / relpath | 接在基座之前 |
| `promptAppend` / `promptAppendFile` | string / relpath | 接在基座之后 |

顶层新增 `rolesDir`（relpath，相对该 yaml 文件所在目录解析）。

### 2.1 基座来源互斥

`prompt` / `role` / `promptFile` 三者 **MUST 且只可出现一个**。同时出现直接报错并列出冲突键，MUST NOT 定优先级静默择一——静默择一等于让用户以为内联的 prompt 生效了，而实际跑的是文件版。

三者都没有 → 报 `<role>: prompt, role or promptFile is required`，与今天的 `prompt is required`（`src/config/roles.ts:32`）同类。

### 2.2 路径规则

- 解析基准：`promptFile` 与两个 `*File` 键相对 `rolesDir`；`rolesDir` 相对 roles yaml 自身所在目录。两层基准各一条规则，不做"先按 yaml 目录试、失败再按 rolesDir 试"的模糊回退。
- `..` 允许。preset 在 `src/roles/agentroles/`，角色在 `src/roles/`，跨目录是常态，硬性同目录反而写不出来。
- 绝对路径与 `~` 开头一律拒绝：指纹要写进 `run-state.json`（`src/orchestration/state.ts:22`），机器相关的路径会把"同一份配置"裂成两个身份。

### 2.3 拼接

```
无 prepend / append：resolved = 基座文本逐字使用（含 YAML 块标量原有的结尾换行）
有片段：            resolved = [prepend, base, append].map(trim).filter(非空).join("\n\n")
```

无片段时不 trim 基座，是为了让"根文件内联 prompt → `role:` 引用"迁移做到**字节级零变化**：YAML `|` 块标量带一个结尾 `\n`，trim 掉它会让 §6.1 的 fixture 断言失败，而这个差异毫无语义价值。有片段时才 trim 各部分，避免片段边界出现叠加空行。

`resolved` 去空白后为空 → 报错（点名角色与来源文件）。MUST NOT 允许空 prompt 进入 `RolesConfig`：`AgentRole.prompt` 至今是非空 string，两个 adapter 无条件拼接它（`src/codex/adapter.ts:178`、`src/claude/adapter.ts:53-56`），空串会让 agent 在没有角色纪律的情况下跑完整轮，而日志里看不出异常。

`role: judge` 与 `promptFile: judge/prompt.md` 解析到同一文件时结果必须逐字相同——简写不引入额外空白或标题。

## 3. `rolesDir` 缺省值

缺省 = **随包内置角色目录**，由模块自身位置推导：`new URL("../roles/", import.meta.url)`。

- `tsx src/cli.ts`（开发态）：`src/config/roles.ts` → `src/roles/`。
- `node dist/cli.js`（构建后）：`dist/config/roles.js` → `dist/roles/`。

一条规则覆盖两种运行形态，不需要"先试 src 再试 dist"的存在性探测，也不需要把角色目录做成环境变量或 CLI 参数。相对模块解析而不是相对 `process.cwd()`：`orel run` 的 cwd 是用户的工程目录，与包安装位置无关。

显式 `rolesDir` 用于两类场景：工程自带角色库（`rolesDir: ./roles`）、以及根 `agentroles.yaml` 想指向别处。**根 `agentroles.yaml` 不写 `rolesDir`**——它靠缺省值命中 `src/roles/`，这样 `examples/` 之外的人复制一份 preset 到任意目录时，只要显式写 `rolesDir` 指向原包的 `src/roles`，或者干脆继续内联 prompt。

## 4. 校验顺序与 `parseRolesConfig` 的关系

```
loadRolesConfig(path)
  ├─ 1. YAML.parse                    （失败：报错带文件路径，现状不变）
  ├─ 2. 角色块键白名单                 （未知键：报错带角色名、未知键名、允许列表）
  ├─ 3. 基座来源互斥（§2.1）
  ├─ 4. 逐角色解析引用并读文件          （§2.2/§2.3，失败带绝对路径）
  ├─ 5. 物化：把 ref 键换成 prompt 字符串，删除 ref 键
  └─ 6. parseRolesConfig(materialized, source)   （schema 校验与 normalize 全部不变）
```

为什么分两层，而不是给 `agentRoleSchema` 加 `.refine()`：

- `parseRolesConfig` 有四个既有调用点（`src/run.ts:62`、`test/roles.test.ts`、`test/roles-contract.test.ts` ×2），全是同步调用且喂的是内联 prompt 文档。把解析文件的能力塞进它，就得改成 async 并连带改 `examples/` 的测试路径——而 `examples/` 是明确不动的。
- 物化后的文档喂给原 schema，`normalizeRolesConfig`（`src/config/roles.ts:143`）的 `main`/`reviewer` 回退、缺角色报错、`withDefaultBackend` 逻辑一行都不用改，回归面被压到最小。

第 2 步的白名单必须包含既有键：`prompt` `backend` `model` `maxTurns` `tools` `permissionMode` `sandboxMode` `outputSchema` `description`，加上六个新 ref 键。`runtime` 块不动（保持现状宽松）。未知键 MUST 报错：zod 默认剥离未知键（`src/config/roles.ts:31-40`），写错 `promptFlie` 今天的表现是静默丢掉、报 `prompt is required`，运维看不出是真丢了引用还是拼错键名。

`parseRolesConfig` MUST 拒绝仍带 ref 键的文档（`Invalid <source>: builder.role must be resolved by loadRolesConfig`）。否则 `test/helpers/default-roles.ts` 那种"读原文直接同步解析"的用法会在改成引用式根文件后，把带 `role:` 的文档喂进去、ref 键被剥离、报出一个语焉不详的 `prompt is required`。

## 5. 默认 prompt 的搬家与 preset 的取舍

### 5.1 逐字搬，不顺手改

四段正文从根 `agentroles.yaml` 原样进 `src/roles/<role>/prompt.md`，包括 `agentroles.yaml:81-87`、`:162-168`、`:212-218` 那段被复制三遍的 "Project deliverables" ——搬家 change 顺手改文本，会让"行为零变化"这个断言当场失效，改文本请另开 change。

搬家会产生一个可见收益：那段 "Project deliverables" 在根文件里出现在 builder/critic/judge 三处，内容几乎相同。搬进独立文件后，它是**三份文件各自保留**（因为角色 prompt 现在彼此独立、各自完整可读），还是抽成 `src/roles/_shared/deliverables.md` 由三个角色 `promptAppendFile` 引用，留到搬家后再判——`_` 前缀目录 + 引用会让 §2.1 的互斥规则多一种组合，本 change 不引这个复杂度。

### 5.2 `agentroles_simple_chinese_emo.yaml` 只编排，任务约定拆成角色变体

preset 里不出现 prompt 正文，也不出现 `promptAppend*`：四个角色用 `promptFile` 直接引用从 `examples/simple_chinese_emo/agentroles.yaml` **逐字拆出**的任务变体——

- `supervisor/train_bert_supervisor_prompt.md`
- `builder/train_bert_builder_prompt.md`
- `critic/eval_bert_critic_prompt.md`
- `judge/eval_bert_judge_prompt.md`

这解决了初版"纯通用引用"的取舍：`examples/simple_chinese_emo/agentroles.yaml:91-96` 的 train/dev/eval 可见性、`:107-113` 的 `code/v{n}` 盖章与 CLI 约定、`:60-62` 的预算台账、`:216-219` 的三项验收，全部随变体下发，preset 的行为与示例配置一致（编排值也取自示例）。变体与示例 prompt 的字节一致性由 `test/roles-refs.test.ts` 钉住；示例本身仍然一字不动。

复用路径由此清晰：换任务时把 `promptFile` 换回 `role: <name>`（通用纪律），项目事实用 `promptAppendFile` 补薄片段；MUST NOT 用"preset 里再抄一遍 prompt"绕过——那正是本 change 要消灭的复制。变体是**任务级**资产（含 BERT、`code/v{n}`、macro-F1 等项目事实），MUST NOT 被当成通用角色被其他任务引用。

### 5.3 `examples/` 不动

两个示例配置继续内联 prompt，走 `parseRolesConfig` 原路径。它们的教学价值恰恰是"一份自包含的 roles 文件长什么样"；改成引用 `src/roles` 反而让示例依赖包内部路径，删掉示例目录也会牵动 `src/`。本 change 的验收里 MUST 包含一条"`git status` 里 `examples/` 零条目"。

## 6. 构建资源

`package.json` 的 `build` 是 `tsc -p tsconfig.json`（`package.json:8`），tsc 不产出 `.md`/`.yaml`。缺这一步的后果不是报错而是**默认配置在构建后失效**：`dist/roles/` 不存在 → 根 `agentroles.yaml` 的 `role: builder` 找不到文件 → 每个 `node dist/cli.js run` 都起不来。

方案：`build` 内联 `mkdir -p dist/roles && cp -R src/roles/. dist/roles/`，复制 `src/roles/**` 下的 `.md` 与 `.yaml` 并保持目录结构（`src/roles` 内没有 `.ts`，因此不需要按扩展名过滤）。曾用独立脚本 `scripts/copy-roles-assets.mjs` 实现同一件事，后因该脚本只被 `build` 调用而移除。

不选的两个方向：把 prompt 写成 `.ts` 模板字符串导出（prompt 变成要过编译的源码，diff 里全是反引号与转义，`README.md` 也不能顺手放）；或把 `.md` 内联进 preset（回到复制）。

## 7. 指纹

```
sources   = 入口 yaml + 全部被引用的 prompt / fragment 文件（按解析后的绝对路径去重）
ref(入口)  = basename(入口)                    ref(引用项) = 配置里声明的那个值
rolesHash = sha256( sort(sources.map(s => `${s.ref}\0${sha256(s.bytes)}`)).join("\n") )
```

默认配置下 `sources` 恰为 5 项：`agentroles.yaml` + 四个 `role/prompt.md`。

- 键里只有**相对引用值 / 入口 basename**，不含绝对路径：同一份配置在两台机器上必须得到同一个指纹，否则跨机器 resume 会被 §"恢复是身份敏感的" 误判为身份变化。
- 含引用值（而不只是内容哈希）：`role: judge` 改成 `promptFile: judge/loose.md` 时两份内容可能恰好相同，但编排意图变了，必须判为身份变化。
- 排序后拼接：拼接顺序不能依赖对象键序或文件系统遍历序。
- `rolesSources`（相对引用值 + 文件名的列表）随 `RunIdentity` 落盘，`state show` 显示"这次运行读了哪 5 个文件"。它是派生信息，MUST NOT 参与判定；旧 run 缺字段时按空处理，MUST NOT 让重放失败。

## 8. 已否决的备选

| 备选 | 否决原因 |
| --- | --- |
| 只把 prompt 拆成文件、preset 仍全文内联 | 复制问题原封不动，只是换了个存放位置 |
| YAML anchor / alias 在文件内共享段落 | 跨文件不生效，而重复恰恰发生在文件之间 |
| 第三方 `!include` / jsonata 表达式 | 引入解析器扩展与求值语义，`yaml` 依赖的自定义 tag 还要处理错误归属；一个只支持"读文件拼字符串"的解析层更可控 |
| 角色继承链（`extends: base`） | 继承 + 追加 + 覆盖三套语义叠加，出问题时无法从 `state show` 还原最终 prompt；`prepend/append` 是单向可读的 |
| 把 `examples/` 的中文 prompt 抽成通用角色 | 那是任务级约定，抽进通用角色会把 BERT、`code/v{n}`、macro-F1 这些项目事实永久焊死在共享角色里，复用性反而更差 |
| `rolesDir` 缺省取 `process.cwd()` | 用户的工程目录与包位置无关，`node dist/cli.js run` 在别人机器上必然找不到角色文件 |

## 9. 分期与回滚

- 第 1–3 组（角色库落盘 + 解析层 + 零变化锚点 + 指纹）合起来是可回滚的纯增量：`loadRolesConfig` 之外无人改动，`parseRolesConfig` 行为对既有内联文档逐字不变。
- 根 `agentroles.yaml` 改成引用式 MUST 与角色库文本落在**同一个提交**：只改一边会让默认配置立刻起不来。
- preset（第 4 组）与文档（第 6 组）可以单独后续提交。
