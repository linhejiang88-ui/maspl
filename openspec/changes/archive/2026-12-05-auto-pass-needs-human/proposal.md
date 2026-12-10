# Proposal

## Why

Judge 返回 `NEED_HUMAN` 后，Supervisor 会走 `nextAgent: "human"`，而 `src/run.ts` 只会注入 CLI 交互版 `askHuman`（@clack 提示）。真实使用时这是对的，但自动化测试、CI 和无人值守运行会直接卡在人工输入上，一次 self-play 跑不完。`askHuman` 本身是注入的扩展点，缺的只是一个"不要中断"的装配开关。

## What Changes

- 新增 `autoPassHuman` 开关：CLI `--auto-pass-human`，配置文件 `runtime.autoPassHuman`（默认 `false`），CLI 优先。
- 开关打开时 `nextAgent: "human"` 不再弹交互提示，Runtime 自动作答，默认假设按 `Default if blank` → 第一个编号选项 → 固定"按当前计划继续"的顺序选取。
- 自动回答以 `AUTO-PASS` 前缀写入 Agent 历史，session log 的 Human trace 带 `autoPass` 标记与自动通过措辞；调度提示告知 Supervisor 本次运行不等待真人，避免反复提问烧掉 `maxTurns`。
- Judge 协议不变：`NEED_HUMAN` 仍要求 `Reason`/`Question`/`Options`/`Default if blank`/`Instruction to Supervisor` 齐全。开关只改"谁来回答"，不改"要不要回答"，也不放松任何校验。

## Capabilities

### Modified Capabilities

- `agent-orchestration`: 人工交互新增"自动通过"模式——默认假设选取顺序、不中断、日志标记，以及开关来源与优先级。

## Impact

- 代码：`src/tools/ask-human.ts`（`resolveAutoPassAnswer` / `createAutoPassAskHuman` / `createRuntimeAskHuman` / `createLoggedAskHuman` 的 `mode`）、`src/orchestration/loop.ts`（`autoPassHuman` 参数与调度提示）、`src/run.ts`（按开关装配 askHuman 并写 Runtime 事件）、`src/cli.ts`、`src/types.ts`、`src/config/roles.ts`、`src/config/default-roles.ts`、`agentroles.yaml`。
- 测试：`test/ask-human.test.ts`、`test/roles.test.ts`、`test/orchestration-loop.test.ts`。
- 文档：`README.md`、`README-EN.md`。
- 行为：默认关闭，交互式运行路径完全不变；打开后 NEED_HUMAN 不再中断，代价是"未经真人确认即继续"，只建议用于测试与无人值守。
