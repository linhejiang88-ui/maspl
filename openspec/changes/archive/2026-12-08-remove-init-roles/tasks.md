# Tasks

## 1. CLI 与默认配置

- [x] 1.1 从 `src/cli.ts` 删除 `init-roles` 子命令及其只为它服务的 import；验证：`node dist/cli.js --help` 不再列出 `init-roles`，`node dist/cli.js init-roles` 报未知命令
- [x] 1.2 删除 `src/config/default-roles.ts`；验证：`rg "default-roles|defaultRolesYaml" src` 无结果

## 2. 测试

- [x] 2.1 新增 `test/helpers/default-roles.ts`，从仓库根目录读取 `agentroles.yaml`，测试改为从这里导入 `defaultRolesYaml`；验证：`npm test` 全部通过
- [x] 2.2 `test/roles.test.ts` 去掉与 `agentroles.yaml` 重复的 `defaultRolesYaml` 来源；验证：同上

## 3. 文档

- [x] 3.1 `README.md` / `README-EN.md` 删除 `init-roles` 用法与 CLI 参考，改为复制根目录 `agentroles.yaml`；验证：`rg init-roles README.md README-EN.md` 无结果
