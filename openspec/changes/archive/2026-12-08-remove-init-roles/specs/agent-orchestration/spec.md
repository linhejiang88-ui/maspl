# Spec Delta

## REMOVED Requirements

### Requirement: 默认角色配置描述直接执行

**Reason**: `init-roles` 子命令已删除，原要求的适用范围与场景都以 `init-roles` 产物为对象。

**Migration**: 由下方新增的「随包角色配置描述直接执行」接替，检查对象改为仓库根目录的 `agentroles.yaml` 与示例配置，约束内容不变。

## ADDED Requirements

### Requirement: 随包角色配置描述直接执行

随包发布的角色配置（仓库根目录 `agentroles.yaml`、示例配置）MUST NOT 出现 `PLAN_ONLY` / `EXECUTE_APPROVED_PLAN` 模式指令，MUST 描述"直接执行、完成前给出真实验证证据"。仓库根目录的 `agentroles.yaml` 是默认角色配置的唯一来源。

#### Scenario: 根目录默认模板

- **WHEN** 读取仓库根目录的 `agentroles.yaml`
- **THEN** 内容不含 `PLAN_ONLY` 字样
- **AND** orchestrator prompt 仍保留向人确认范围与风险的指引

#### Scenario: CLI 不再生成角色配置

- **WHEN** 用户运行 `node dist/cli.js init-roles`
- **THEN** CLI 报未知命令并以非零状态退出
