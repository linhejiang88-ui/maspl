# Proposal

## Why

Judge 的 JSON 契约分散在 zod `judgeBaseSchema`、手写的 JSON Schema 片段（`anyOf` 分支 + `minLength`）、决策表、`judgeFieldProblems`、手写的子集校验器 `validateAgainstJsonSchema` 与 `judgeMirrorProblems` 六处，每轮校验走四层，且彼此不一致：

- `validateAgainstJsonSchema` 只认 `type` / `enum` / `required` / `properties` / `additionalProperties` / `items`，其余关键字（`anyOf`、`const`、`minLength`、`$ref` 等）一律放行；拼错的 `type` 也放行；`in` 与 `obj[key]` 会命中 `Object.prototype` 属性。
- 合并 `roles.judge.outputSchema` 时，extras 的 `required` 可以给所有决策加必填项，绕过决策表；`$defs` 等顶层关键字被静默丢弃；合并警告从未写入日志。
- extras 声明 `satisfiedResult` 时 schema 里它是可选的，mirror 检查却要求必填，内置示例又不带它。
- `codex exec --output-schema` 走 OpenAI Structured Outputs strict 模式：根节点须为 object、每个 object 须 `additionalProperties: false` 且 `required` 列全属性。合并后的 judge schema（根 `anyOf`、可选字段、默认无 `additionalProperties: false`）会被拒为 `invalid_json_schema`，而现有测试只用假 backend，测不到。
- Supervisor 调度在整段 JSON 校验失败后仍会对同一文本跑 `NEXT_AGENT:` 正则，`task` 里引用的行格式文字会被误读成调度。

## What Changes

- **BREAKING** Judge 契约只来自内置决策表：由它派生 zod 判别联合 `judgeOutputSchema`（唯一校验器，宽松对象，决策不需要的内置字段可省略或为 `null`，内置字段以外的字段忽略）与一份扁平 JSON Schema `judgeJsonSchema`（7 个内置字段，`decision` 与所有决策都要求的 `reason` 必填），后者同时用于 prompt 注入与 backend 下发。
- **BREAKING** 任何角色（含 `judge`）的 `outputSchema` 都被忽略：不合并、不校验、不下发，配置仍可加载，run 启动时写一条警告 trace。删除 `mergeJudgeSchema`、`validateAgainstJsonSchema`、`formatSchemaIssues`、`judgeMirrorProblems`、`judgeBaseSchema`。
- Codex backend 新增 `toCodexOutputSchema`：下发前把 schema 转成 strict 模式形式（根须为 object；每个 object 的全部属性列入 `required`、设 `additionalProperties: false`；原本可选的属性改为可为 `null`；去掉 `$schema`）。Runtime 自己的校验仍用原 schema。Claude backend 不变。
- Supervisor 调度：输出整段是 JSON 时不再走行格式兜底；`task` 校验改为去空白后非空；删除 `requestDispatch` 里被立刻覆盖的死赋值。
- Judge 协议错误新增 `Invalid fields:` 一类，报告类型不对的内置字段。
- `examples/simple_chinese_emo` 删除 `judge.outputSchema`，把指标、轮次、采纳版本与下一步动作写进 `reason` 开头的固定一行；示例里的 `code/v{n}` 改为 `code/v<n>`，让契约测试能匹配到全部三个示例（原先 SATISFIED 示例因含花括号从未被校验）。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `agent-orchestration`: Judge 校验只按内置决策表，忽略所有角色 `outputSchema`；调度的行格式兜底不再作用于整段 JSON 输出。
- `dispatch-task-template`: judge 任务注入的协议只来自内置决策表。
- `backend-agent-execution`: Codex backend 下发的结构化输出 schema 满足 strict 模式。

## Impact

- 代码：`src/orchestration/protocols.ts`、`src/orchestration/loop.ts`、`src/orchestration/prompts.ts`、`src/codex/adapter.ts`，新增 `src/codex/output-schema.ts`
- 配置：`examples/simple_chinese_emo/agentroles.yaml`
- 测试：`test/protocols.test.ts`、`test/orchestration-structured.test.ts`、`test/roles-contract.test.ts`、`test/roles.test.ts`、`test/backend-agent-session.test.ts`，新增 `test/codex-output-schema.test.ts`
- 文档：`README.md`、`README-EN.md`
- 不影响：`src/claude/adapter.ts`、`src/config/roles.ts`（`outputSchema` 字段仍可解析）、权限与沙箱、artifact 路径
- 行为影响：Codex 上的 Judge 只能输出内置字段；依赖 judge extras 的项目需把信息改写进 `reason` 等内置字段
