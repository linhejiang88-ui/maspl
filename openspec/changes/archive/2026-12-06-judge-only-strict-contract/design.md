# Design

## Context

动机见 `proposal.md` 的 Why。这里只记录影响方案的现状约束：

- 裁决契约现在有四份表述：`src/orchestration/protocols.ts` 的 zod 字段与按决策分支的必填表、同文件的散文规则、`src/orchestration/loop.ts` 里为行格式准备的第二份必填表与标签解析、以及四份角色 prompt 里手抄的 JSON 示例。
- 下发给 backend 的 JSON Schema 由 zod 字段直接导出，必填项只有 `decision`；生成期约束弱于 Runtime 事后校验。
- `roles[agent].outputSchema` 对任意角色生效：judge 上会替换注入的 schema 但不改变内置必填矩阵，builder/critic 上会让输出被格式打回。
- codex adapter 把 schema 落成 `--output-schema` 传给 CLI，并按 agent 缓存 thread（`src/codex/adapter.ts:29`），因此同一角色的重试天然复用会话。claude adapter 只记录 `structuredOutput` 标记，不下发 schema，本次不涉及。
- 调度提示的固定模板受 20 行上限约束（`openspec/specs/dispatch-task-template/spec.md`，断言在 `test/orchestration-loop.test.ts:1044`）。
- 主 specs 仍用 Orchestrator / exec / review 命名；archive 校验要求 MODIFIED 块保留原有 requirement 与 scenario 标题。

## Goals / Non-Goals

**Goals:**

- 让"决策 → 必填字段"只有一处定义，prompt 注入、backend schema、回包校验、错误文案全部由它派生。
- 让生成期约束不弱于校验期约束，减少"结构合法但被 Runtime 打回"的空转轮次。
- 把机器校验严格限制在 Supervisor 调度与 Judge 裁决两处，Builder / Critic 输出只按"有没有产出"参与判断。
- Judge 非法输出有确定的、可观察的收敛路径：加强重试一次 → Human 选择。

**Non-Goals:**

- 不改权限、沙箱、工具集、网络访问的推导（`backend-agent-execution` 不动）。
- 不给 `done` 增加硬门禁，不把验收阈值（如 `macro_f1 >= 0.85`）搬进 Runtime。
- 不重写示例项目已盖章的 `code/v{n}` 产物，不改 artifact 路径。
- 不做 claude backend 的结构化输出支持。
- 不对主 specs 做全面命名清理（只更新本 change 触及的 requirement 正文）。

## Decisions

### D1 决策表作为唯一真源

在 `protocols.ts` 用一张表描述三个决策，其余制品由它派生：

```
judgeDecisions = [
  { decision: "SATISFIED",     required: [reason] },
  { decision: "NOT_SATISFIED", required: [reason, modificationDirection, instructionToSupervisor] },
  { decision: "NEED_HUMAN",    required: [reason, question, options, defaultIfBlank, instructionToSupervisor] }
]
      |
      +--> zod 解析 schema（回包校验）
      +--> JSON Schema（下发 backend 的 --output-schema）
      +--> 协议文案 + 每决策示例（注入 judge 任务）
      +--> 协议错误文案（缺哪个字段就说哪个）
      +--> default-roles 里 judge prompt 的协议段
```

字段的人类可读标签（`Reason` 等）随表维护，不再单独一份。备选方案是继续手写四处（现状）或把整段角色 prompt 都生成出来；后者被否决，因为示例项目的中文判据（阈值、数据可见性、轮次纪律）不该进代码模板。

### D2 JSON Schema 按决策分支表达必填

派生出的 JSON Schema 用三支 `anyOf`（每支 `properties.decision.const` + 该支 `required` + 字符串字段 `minLength: 1`），使模型在生成期就知道 `SATISFIED` 必须带 `reason`。备选是保持"扁平 schema + 散文规则"，代价是继续出现结构合法但被 Runtime 打回的输出。

`--output-schema` 的分支 schema 已实测被接受（codex-cli 0.166.0）：`SATISFIED` 探针返回 `{"decision": "SATISFIED", "reason": "probe ok"}`，`NOT_SATISFIED` 探针自动补齐 `modificationDirection` 与 `instructionToSupervisor`，说明分支 `required` 在生成期生效，不需要退化方案；Runtime 校验仍是最终裁判。

复现命令：

```
npm run build
node -e 'import("./dist/orchestration/protocols.js").then(p => require("fs").writeFileSync("/tmp/judge-schema.json", JSON.stringify(p.judgeJsonSchema, null, 2)))'
codex exec --skip-git-repo-check --sandbox danger-full-access --output-schema /tmp/judge-schema.json 'The eval was never run. Reply with exactly one JSON object and nothing else, following the schema, using decision NOT_SATISFIED.'
```

### D3 judge outputSchema 改为 extras 合并

`roles.judge.outputSchema` 只用于追加项目字段（如 `adoptedVersion`、`round`、`metrics`）：Runtime 把内置决策表与 extras 合成一份 schema，同一份对象用于 prompt 注入、backend 下发与回包校验。内置字段不可被 extras 删除或改类型；冲突时以内置为准并记一条警告。

备选是保留现在的替换语义，但那正是"看似可配置、实则改不动必填矩阵"的来源：把 `modificationDirection` 改名会让 `NOT_SATISFIED` 永远被打回，且配置层无从修复。

### D4 内置契约瘦身

`satisfiedResult`、`metrics`、`requiredAction` 从内置字段移出，改为项目 extras。内置只保留 `decision` 与三个决策各自的必填字段。项目若继续声明 `satisfiedResult`，合并时附加一条一致性校验：`satisfiedResult === (decision === "SATISFIED")`，矛盾即不合规（现状是矛盾值也能通过）。

### D5 删除 Judge 的行格式兜底，保留调度的

Judge 只接受单个 JSON 对象；`loop.ts` 里的首行决策正则、标签字段解析与其必填表整段删除。Supervisor 调度继续保留 `NEXT_AGENT:` / `TASK:` 行格式兜底（AGENTS.md 已承诺）。这个不对称是刻意的：调度解析失败会让整轮 run 抛错终止，而 Judge 不合规只多花一次重派，且现在有了 D6 的收敛路径。

### D6 Judge 非法输出：加强重试一次，再升级 Human

```
attempt 1  role prompt + 注入协议
     |
     +-- 合规 --> 记录 {decision, fields}，继续调度
     |
     +-- 不合规（非 JSON / 缺必填 / 与镜像字段矛盾）
              |
              attempt 2  同一 judge thread，最小重试提示
              |          （上次原文 + 协议错误 + 裁决协议）
              |
              +-- 合规 --> 同上
              |
              +-- 仍不合规 --> askHuman
                     1. 再派一次 Judge（重述协议）
                     2. 让 Supervisor 依现有 Builder/Critic 输出继续
                     3. 以当前状态收尾并写明未裁决
                     Default if blank: 1
```

两条原始输出与协议错误都作为历史条目保留，Supervisor 下一轮看得到。重试在同一个 dispatch step 内完成，不额外消耗步数预算，但在会话日志留痕。`autoPassHuman` 打开时按 `Default if blank` 自动作答，且 MUST NOT 被记为裁决通过。

备选：复用调度那套"重试一次仍失败就抛错"——被否决，Judge 格式问题不该终止整轮 run；无限重试——被否决，烧预算且不收敛。

### D7 metric 证据闸门收窄到 Judge 的 SATISFIED

Judge 输出只解析一次，解析结果同时供形状校验、证据闸门、会话日志与调度提示使用。闸门只在 `decision === "SATISFIED"` 时评估，因此可以删掉"文本里出现 `NOT_SATISFIED` 词元就算已拒绝"的正则分支（现状下一个引用了该词元的 `SATISFIED` 载荷会自行关掉闸门），Critic 的抽样错例归因也不再被误伤。

### D8 Builder / Critic 完全自由文本

删除对非 judge 角色的 schema 校验路径；`roles.builder.outputSchema` / `roles.critic.outputSchema` 被忽略且不报错（按需求方要求），忽略这件事在 run 启动时写一条警告 trace，避免配置里留着一个看似生效实则无效的字段。

Critic prompt 保留软约束：请给出实际运行的命令、全量 eval 的真实数字、逐类指标与错例归因，并写明"Runtime 不校验格式，Judge 会归一化"。示例项目里的 `evalStatus: PASS | FAIL | NOT_READY_FOR_JUDGE` 从枚举字段降级为散文约定词，Judge prompt 按它归一化：

- Critic 给出全量 eval 的真实数字且达标 --> `SATISFIED`
- Critic 没给数字 / 只给估算 / 说没跑起来（含 `NOT_READY_FOR_JUDGE`）--> `NOT_SATISFIED` + `instructionToSupervisor` 重派 Critic 或 Builder
- Critic 说被权限或依赖阻塞、或触及轮次/预算上限 --> `NEED_HUMAN`

`requireUpstreamOutput` 的语义不变：它只检查上游有没有非空输出，与格式无关。

### D9 NOT_SATISFIED 结论前置，但不做门禁

调度提示在 `Agent outputs so far:` 之前渲染一行最近一次合规裁决的结论（decision + `modificationDirection` + `instructionToSupervisor`），仅当本次运行已产生合规裁决时出现；该行为渲染内容，不计入固定模板的 20 行上限。同时 judge prompt 里把 `NOT_SATISFIED` 的说明与 JSON 示例排在 `SATISFIED` 之前，降低"默认倾向通过"的锚定。

不引入 `done` 硬门禁：最近一次裁决是 `NOT_SATISFIED` 时 Supervisor 仍可收尾，Runtime 只负责让结论显眼并写入 result。

### D10 规格与命名策略

MODIFIED 块保留主 specs 里原有的 requirement 与 scenario 标题（archive 校验会拒绝丢标题），正文更新为 Supervisor / builder / critic 与 JSON 协议。标题里遗留的 `Orchestrator`、`Exec` 字样，以及未被本 change 触及的 requirement（如"调度不含规划门禁"、`backend-agent-execution` 全文），留给后续一个独立的命名清理 change。

## Risks / Trade-offs

- [`--output-schema` 不接受 `anyOf` 分支] --> tasks 里先做最小验证；退化方案是扁平 schema + 散文规则，规格与 Runtime 行为不变。
- [Critic 转自由文本后 Judge 归一化质量下降] --> Critic prompt 保留软约束（命令 / 全量数字 / 逐类指标 / 错例），Judge prompt 明确"没有全量 eval 真实数字就 NOT_SATISFIED 重派"，SATISFIED 仍受 metric 闸门约束。
- [删行格式后 Judge 只回散文] --> 重试一次 + Human 升级；两条输出都进历史，Supervisor 可改派 Critic 或收尾。
- [`autoPassHuman` 下升级问题被自动作答，掩盖协议问题] --> 协议错误条目照常入历史，会话日志标 `autoPass`，规格明确不得记为 `SATISFIED`。
- [示例 prompt 大改与既有 run 产物不一致] --> 只改 prompt 与 schema，不动 `examples/simple_chinese_emo/code/` 等已盖章产物。
- [调度提示加行触发 20 行断言] --> 结论行按渲染内容处理，现有空历史断言不变，另加带裁决的用例单独断言。

## Migration Plan

1. `protocols.ts` 决策表与派生制品（含 JSON Schema 分支验证）。
2. `loop.ts`：judge 解析一次多处复用、加强重试与 Human 升级、删行格式解析、删非 judge 的 schema 校验、闸门收窄。
3. `roles.ts`：judge extras 合并语义，builder/critic 的 `outputSchema` 忽略 + 启动警告。
4. `default-roles.ts` 与根 `agentroles.yaml`（两者必须逐字一致）、两个示例项目的 Critic / Judge prompt。
5. 测试与文档（两份 README、主 specs 由 archive 同步）。

回滚：改动集中在四个源文件与三个 roles 文件，`git revert` 即可；会话日志只新增字段，无持久化格式破坏。既有含 `critic.outputSchema` 的配置仍能加载（被忽略并警告），唯一的 BREAKING 是 Judge 不再接受行格式裁决。

## Open Questions

- 会话日志里记录决策的字段命名（`judgeDecision` 还是 `decision`），不影响规格与任务拆分。
- Human 升级问题的最终中英文措辞与选项顺序，规格只约束"含编号选项与 `Default if blank`"。
- 镜像字段一致性校验将来是否扩展到 `requiredAction` 等其它项目 extras。
