# Tasks

## 1. 自动通过回答

- [x] 1.1 `src/tools/ask-human.ts` 增加 `resolveAutoPassAnswer`：按 `Default if blank`（含 `defaultIfBlank` JSON 字段与"留空默认"写法）→ 第一个编号选项 → 固定继续假设的顺序选答案，回答以 `AUTO-PASS` 开头并声明不等待真人，验证：`pnpm test test/ask-human.test.ts`
- [x] 1.2 增加 `createAutoPassAskHuman` 与 `createRuntimeAskHuman({ autoPassHuman, log })` 装配点，`createLoggedAskHuman` 支持 `mode: "interactive" | "auto-pass"` 并给自动通过的 trace 加 `metadata.autoPass`，验证：新用例断言 `@clack` 的 `select`/`text` 均未被调用

## 2. Runtime 开关

- [x] 2.1 `src/types.ts` 增加 `RunOptions.autoPassHuman` 与 `RolesConfig.runtime.autoPassHuman`；`src/config/roles.ts` 以 `z.boolean().default(false)` 解析，验证：`test/roles.test.ts` 覆盖默认 `false` 与 `runtime.autoPassHuman: true`
- [x] 2.2 `src/run.ts` 按 `options.autoPassHuman ?? roles.runtime.autoPassHuman` 单点装配 askHuman，并把结果写进 Runtime 事件，验证：`pnpm run typecheck`
- [x] 2.3 `src/cli.ts` 暴露 `--auto-pass-human`，验证：`node dist/cli.js run --help` 列出该开关
- [x] 2.4 `src/orchestration/loop.ts` 接 `autoPassHuman`，在调度提示里改为"人工输入自动通过、必须给出 Default if blank"，验证：`test/orchestration-loop.test.ts` 断言开关开/关两种提示与 `AUTO-PASS` 回答进入下一轮历史

## 3. 配置与文档

- [x] 3.1 `src/config/default-roles.ts` 与 `agentroles.yaml` 的 `runtime` 段加 `autoPassHuman: false` 及注释，验证：`test/roles.test.ts` 解析默认配置通过
- [x] 3.2 `README.md` / `README-EN.md` 补开关用法、默认假设选取顺序与"仅建议测试/无人值守"提示，验证：`rg -n "auto-pass-human" README.md README-EN.md`
