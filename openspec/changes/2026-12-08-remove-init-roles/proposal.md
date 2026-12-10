# Proposal

## Why

`maspl init-roles` 只是把 `src/config/default-roles.ts` 里的一段字符串写成 `agentroles.yaml`，而这段字符串和仓库根目录的 `agentroles.yaml` 逐字相同。默认角色配置因此维护了两份：

- 改角色 prompt 时要同时改 TypeScript 模板字符串和 YAML 文件，否则 `init-roles` 产物与仓库根目录的模板会悄悄分叉。
- 用户直接复制根目录的 `agentroles.yaml` 就能得到同样的结果，命令本身没有额外价值。

## What Changes

- **BREAKING** 删除 CLI 子命令 `maspl init-roles` 及其 `-o, --output` 参数。
- 删除 `src/config/default-roles.ts`。仓库根目录的 `agentroles.yaml` 成为默认角色配置的唯一来源，用户复制它再按需修改。
- 测试改为读取根目录的 `agentroles.yaml`，不再依赖 `defaultRolesYaml` 常量。
- `README.md` / `README-EN.md` 删除 `init-roles` 的用法与 CLI 参考，改为说明复制根目录模板。

## Capabilities

### New Capabilities

（无）

### Modified Capabilities

- `agent-orchestration`：「默认角色配置描述直接执行」的适用范围去掉 `init-roles` 产物，场景改为检查仓库根目录的 `agentroles.yaml`。

## Impact

- 代码：`src/cli.ts`，删除 `src/config/default-roles.ts`
- 测试：`test/roles.test.ts`、`test/orchestration-loop.test.ts`、`test/orchestration-structured.test.ts`、`test/backend-agent-session.test.ts`，新增 `test/helpers/default-roles.ts`
- 文档：`README.md`、`README-EN.md`
- 行为影响：运行 `maspl init-roles` 会报未知命令。Judge 协议示例不再由决策表生成，改由 `test/roles-contract.test.ts` 校验根目录 `agentroles.yaml` 里的示例是否合规。
- 不影响：`maspl run`、角色配置的解析与校验、artifact 路径
