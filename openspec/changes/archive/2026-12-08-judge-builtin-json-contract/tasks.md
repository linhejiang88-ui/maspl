# Tasks

## 1. 内置 Judge 契约（protocols）

- [x] 1.1 由决策表派生 zod 判别联合 `judgeOutputSchema` 作为唯一 Judge 校验器：必填字段去空白后非空（列表至少一项非空），其余内置字段 `nullish`，对象宽松；验证：`node_modules/.bin/vitest run test/protocols.test.ts` 断言缺失 / 为 `null` / 空白 / 类型错误分别归入 missing / missing / empty / invalid，`null` 的非必填字段与 extras 被接受
- [x] 1.2 由决策表派生扁平 `judgeJsonSchema`（根 object、7 个内置字段、`decision` 与 `reason` 必填、`additionalProperties: false`），用于 prompt 注入与 backend 下发；验证：`test/protocols.test.ts` 断言字段集合、`required` 与 `minLength` / `minItems`
- [x] 1.3 删除 `mergeJudgeSchema`、`validateAgainstJsonSchema`、`formatSchemaIssues`、`judgeMirrorProblems`、`judgeBaseSchema`、`judgeProtocolInstructionFor`；验证：`rg "mergeJudgeSchema|validateAgainstJsonSchema|judgeMirrorProblems|judgeBaseSchema" src test` 无结果

## 2. Codex strict 适配

- [x] 2.1 新增 `src/codex/output-schema.ts` 的 `toCodexOutputSchema`，并在 Codex adapter 下发前调用；验证：`node_modules/.bin/vitest run test/codex-output-schema.test.ts test/backend-agent-session.test.ts` 断言全部属性进 `required`、可选属性可为 `null`（含 enum 补 `null`）、嵌套 object 同样处理、不改原 schema、非 object 根抛错
- [ ] 2.2 用 judge 角色在 Codex 上真实跑一轮（`MASPL_CODEX_SANDBOX=danger-full-access`），确认不再返回 `invalid_json_schema`；验证：会话日志里 judge handoff 带 `judgeDecision`

## 3. 调度与 loop

- [x] 3.1 `roles.judge.outputSchema` 与其他角色一样被忽略并写警告 trace；验证：`test/orchestration-structured.test.ts` 断言下发 schema 与注入协议都不含 `adoptedVersion`，日志含 `Ignored outputSchema for judge`
- [x] 3.2 整段 JSON 的调度输出不走行格式兜底，`task` 去空白后非空，删除死赋值；验证：`test/orchestration-structured.test.ts` 断言 `task` 里引用 `NEXT_AGENT: done` 的非法 JSON 调度进入重试而非结束
- [x] 3.3 Codex strict 输出（未用字段为 `null`）的 Judge 裁决被接受；验证：`test/orchestration-structured.test.ts` 对应用例

## 4. 示例、契约测试与文档

- [x] 4.1 `examples/simple_chinese_emo` 删除 `judge.outputSchema`，项目信息写进 `reason`；验证：`test/roles-contract.test.ts` 断言没有任何角色声明 `outputSchema`、每个 judge 示例只含内置字段且合规，三个 roles 文件各匹配到 3 个示例
- [x] 4.2 同步 `README.md` 与 `README-EN.md` 的调度兜底与 `outputSchema` 段落
- [ ] 4.3 archive 本 change 并同步主 specs
