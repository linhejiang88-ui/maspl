# Spec Delta

## ADDED Requirements

### Requirement: 清单模式下的产出目录可读

`runtime.contextMode` 为 `manifest` 时，Runtime MUST 保证 Agent 能读取本次运行的产出目录，否则清单中的路径不可用。

- claude adapter MUST 把该目录加入 `additionalDirectories`，MUST NOT 通过放宽 `permissionMode` 或扩大 `allowedTools` 达成。
- codex adapter MUST 在其角色沙箱模式下可读该目录；沙箱模式对读的限制 MUST NOT 因本需求被放宽为 `danger-full-access`。依据：`read_only()` 与 `workspace_write_template()` 的 entries 都含 `Root: Read`，`has_full_disk_read_access` 均为 `true`，两种模式只收窄写。
- 产出目录的绝对路径 MUST 记录在启动 trace 中，使读取失败时可从会话日志定位。

#### Scenario: claude 启动 manifest 模式

- **WHEN** `contextMode` 为 `manifest` 且角色 backend 为 claude
- **THEN** 传给 SDK 的选项包含产出目录的绝对路径
- **AND** `permissionMode` 与该角色配置一致，未因本需求改变

#### Scenario: 只读角色仍可读产出

- **GIVEN** judge 的沙箱为 `read-only`
- **WHEN** Runtime 派发 judge 任务
- **THEN** judge 能读取产出目录中的历史文件
- **AND** 不因此获得写入能力

#### Scenario: Codex 默认沙箱下读 cwd 之外的产出

- **GIVEN** 角色沙箱为 `read-only` 或 `workspace-write`，产出目录位于 cwd 之外
- **WHEN** Agent 读取 `<workspace>/.maspl/runs/<run-id>/outputs/` 下的文件
- **THEN** 读取成功，不需要把沙箱放宽到 `danger-full-access`
- **AND** `read-only` 下该目录仍不可写，`workspace-write` 下仍只在可写根内可写

#### Scenario: 启动 trace 记录目录

- **WHEN** 一次运行以 `manifest` 模式启动
- **THEN** 启动 trace 含产出目录的绝对路径

## MODIFIED Requirements

### Requirement: 权限错误可归一化返回

Agent 执行因权限或沙箱被拒时，adapter 侧错误 MUST 以可识别文本交回 Runtime，而不是终止整次运行。adapter MUST 在错误归一化处抛出可识别的权限阻塞错误类型，使 Runtime MUST NOT 依赖错误消息文本匹配来判定权限阻塞。

归一化 MUST 只认强特征：`operation not permitted`、`EACCES` / `EPERM`、`permission denied`、`read-only file system`、或 `sandbox` 与拒绝类动词同现。`denied` / `not allowed` / `forbidden` / `approval` 这类泛用词 MUST NOT 单独构成阻塞判定。转换后的错误 MUST 通过 `cause` 保留原始错误。

#### Scenario: 沙箱拒绝写入

- **WHEN** exec 在沙箱内写文件被拒绝并抛错
- **THEN** Runtime 收到含 `PERMISSION_BLOCKED` 的输出文本
- **AND** 该轮 handoff 在会话日志中标记为失败而非中断运行

#### Scenario: 权限阻塞不靠文本匹配

- **WHEN** adapter 的错误归一化处识别出权限或沙箱拒绝
- **THEN** 它抛出专门的权限阻塞错误类型
- **AND** Runtime 按该类型分支处理，不读取错误消息判断

#### Scenario: 配额错误不得降级为权限阻塞

- **WHEN** provider 返回 `HTTP 429 ... access denied by quota` 或 `API key not allowed for this workspace`
- **THEN** adapter MUST NOT 抛出权限阻塞错误类型
- **AND** Runtime MUST 按不可恢复错误结束运行，不记为 `blocked`

#### Scenario: 原始错误可追溯

- **WHEN** adapter 把 provider 错误转换成权限阻塞错误类型
- **THEN** 新错误的 `cause` 指向原始错误，保留其 `name` 与自定义字段
