# backend-agent-execution Specification

## Purpose
定义 backend adapter（claude / codex）如何决定某个 Agent 本次执行的权限、沙箱写能力、工具集与网络访问，使这些能力只来自角色配置。

## Requirements

### Requirement: 执行权限只来自角色配置

Adapter MUST 依据角色名与 `roles[agent]` 配置决定 permissionMode、沙箱写权限、工具集与网络访问，MUST NOT 依据任务文本内容推断。

#### Scenario: Exec 使用角色配置的写权限

- **GIVEN** `roles.exec.permissionMode` 为 `acceptEdits`
- **WHEN** Runtime 派发任意 Exec 任务
- **THEN** claude adapter 以 `acceptEdits` 启动会话
- **AND** codex adapter 以 `workspace-write` 沙箱启动线程

#### Scenario: 任务文本不再改变沙箱

- **WHEN** Exec 任务文本以 `PLAN_ONLY` 字样开头
- **THEN** adapter 仍按 `roles.exec` 配置授予写权限
- **AND** 不切换到只读沙箱

### Requirement: 角色保持最小权限

orchestrator MUST 无文件写能力，judge MUST 只读，review MUST 能在 workspace 内运行验证命令并可访问网络。

#### Scenario: Orchestrator 无工具

- **GIVEN** `roles.orchestrator.tools` 为空
- **WHEN** Runtime 请求 orchestrator 调度
- **THEN** adapter 传入的允许工具集合为空

#### Scenario: Review 运行验证脚本

- **WHEN** Runtime 派发 review 任务
- **THEN** codex adapter 以 `workspace-write` 且启用网络访问运行该角色

### Requirement: 线程复用与权限一致

同一角色的复用线程 MUST 使用与该角色当前权限推导一致的沙箱与网络配置，避免会话在只读与可写之间漂移。

#### Scenario: 复用已有会话

- **GIVEN** exec 已存在可用 backend 线程
- **WHEN** Runtime 再次派发 exec 任务
- **THEN** Runtime 复用该线程而不重建

#### Scenario: 推导配置变化

- **GIVEN** 已缓存线程的沙箱模式与当前推导结果不同
- **WHEN** Runtime 再次派发该角色任务
- **THEN** Runtime 按新配置重建线程而不是沿用旧配置

### Requirement: 权限错误可归一化返回

Agent 执行因权限或沙箱被拒时，adapter 侧错误 MUST 以可识别文本交回 Runtime，而不是终止整次运行。

#### Scenario: 沙箱拒绝写入

- **WHEN** exec 在沙箱内写文件被拒绝并抛错
- **THEN** Runtime 收到含 `PERMISSION_BLOCKED` 的输出文本
- **AND** 该轮 handoff 在会话日志中标记为失败而非中断运行
