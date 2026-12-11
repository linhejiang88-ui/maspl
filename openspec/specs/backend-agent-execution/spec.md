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

Agent 执行因权限或沙箱被拒时，adapter 侧错误 MUST 以可识别文本交回 Runtime，而不是终止整次运行。adapter MUST 在错误归一化处抛出可识别的权限阻塞错误类型，使 Runtime MUST NOT 依赖错误消息文本匹配来判定权限阻塞。

归一化 MUST 只认强特征：`operation not permitted`、`EACCES` / `EPERM`、`permission denied`、`read-only file system`、或 `sandbox` 与拒绝类动词同现。`denied` / `not allowed` / `forbidden` / `approval` 这类泛用词 MUST NOT 单独构成阻塞判定。转换后的错误 MUST 通过 `cause` 保留原始错误。

配额、限流及可识别的服务端或网络瞬时错误 MUST 转换为独立的瞬时错误类型。凭据失效、HTTP 401 与一般 HTTP 403 MUST 按致命错误处理且不退避；包含明确本地权限阻塞特征的 HTTP 403 仍按权限阻塞处理。无法归类的错误按致命处理。致命退出 MUST 保留账本供修复后继续。

#### Scenario: 沙箱拒绝写入

- **WHEN** exec 在沙箱内写文件被拒绝并抛错
- **THEN** Runtime 收到含 `PERMISSION_BLOCKED` 的输出文本
- **AND** 该轮 handoff 在会话日志中标记为失败而非中断运行

#### Scenario: 权限阻塞不靠文本匹配

- **WHEN** adapter 的错误归一化处识别出权限或沙箱拒绝
- **THEN** 它抛出专门的权限阻塞错误类型
- **AND** Runtime 按该类型分支处理，不读取错误消息判断

#### Scenario: 配额错误不得降级为权限阻塞

- **WHEN** provider 返回 `HTTP 429 ... access denied by quota`
- **THEN** adapter MUST NOT 抛出权限阻塞错误类型
- **AND** Runtime MUST 按瞬时错误处理：人在场时停等，无人值守时按配置退避
- **AND** 该错误 MUST NOT 记为 `blocked` 历史条目

#### Scenario: 原始错误可追溯

- **WHEN** adapter 把 provider 错误转换成权限阻塞错误类型或瞬时错误类型
- **THEN** 新错误的 `cause` 指向原始错误，保留其 `name` 与自定义字段

#### Scenario: 无法归类按致命处理

- **WHEN** provider 抛出一个不含任何已知特征的错误
- **THEN** adapter MUST NOT 猜测它是权限阻塞或瞬时错误
- **AND** Runtime 按致命错误结束进程并记录退出原因
- **AND** 该退出原因不算终结，账本保留以便修复后继续

#### Scenario: 凭据失效不进入退避

- **WHEN** provider 返回 HTTP 401 或明确报告凭据已失效
- **THEN** Runtime 按致命错误处理，不退避且不增加连续瞬时调度失败计数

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

### Requirement: Codex 结构化输出满足 strict 模式
Codex backend 下发 `outputSchema` 前 MUST 把它转成 OpenAI Structured Outputs strict 模式接受的形式：根节点 MUST 为 object；每个 object MUST 把全部属性列入 `required` 并设 `additionalProperties: false`；原本可选的属性 MUST 改为可为 `null`。根节点不是 object 时 MUST 抛出可读错误。转换 MUST NOT 修改 Runtime 用于校验的原 schema。

#### Scenario: 可选字段变为可空
- **GIVEN** Runtime 为 judge 下发的 schema 中 `modificationDirection` 是可选属性
- **WHEN** Codex backend 发起该轮 turn
- **THEN** 传给 SDK 的 `outputSchema` 中 `modificationDirection` 列在 `required` 里且类型为 `["string","null"]`
- **AND** 该 object 的 `additionalProperties` 为 `false`

#### Scenario: 已满足 strict 的 schema
- **WHEN** Codex backend 下发调度 schema
- **THEN** 除去 `$schema` 外内容不变

### Requirement: 中止信号归 Runtime 持有

需要支持中断与超时控制时，中止信号 MUST 由 Runtime 经调用参数传入 adapter。provider 确认调用已中止时，adapter MUST 返回可识别的中断错误；仅收到信号不足以确认中止。provider 先返回完整结果时，adapter MUST 交付该结果。

中止 MUST 先于放弃等待：Runtime 放弃等待一次调用时 MUST 先发出中止信号，再等待一个有限宽限期；宽限期内正常返回的结果 MUST 照常入账，超时则 MUST 按"被放弃的调用不得迟到入账"处理。

某一 provider 无法可靠传播中止信号时 MUST 退回"宽限期后放弃等待"，MUST NOT 记录为已中止。

#### Scenario: Runtime 中止一次调用

- **GIVEN** builder 调用正在进行
- **WHEN** Runtime 触发中止信号
- **THEN** 该调用以中断错误返回
- **AND** 账本中该条目 `kind` 为 `interrupted`

#### Scenario: 宽限期内返回照常入账

- **GIVEN** 用户按中断键，Runtime 已发出中止信号
- **WHEN** 调用在宽限期内返回完整结果
- **THEN** 该结果正常提交账本，序号连续
- **AND** 不记放弃事件

#### Scenario: 无法中止时如实降级

- **GIVEN** 某 provider 的调用无法被中止
- **WHEN** 宽限期结束
- **THEN** 状态日志记录 `attempt_aborted`，终端提示 Agent 可能仍在后台执行
- **AND** MUST NOT 记录为已中止

### Requirement: 会话标识跨进程可续接

adapter MUST 能够从运行目录中已记录的会话标识恢复 backend 会话，使同一角色在进程重启后仍接在原线程上。由 Runtime 自行生成、并非 backend 返回的占位标识 MUST 被跳过，MUST NOT 用于续接。

只有 provider 明确确认原会话失效且请求在执行前被拒绝时，adapter MUST 新建会话重发一次。错误发生在执行开始后或执行状态不明时，MUST 按既有错误分派处理，MUST NOT 自动换会话重发。新真实 ID 可登记后，Runtime MUST 原子替换同角色的旧登记，释放原 ID 的所有权，并继续执行跨角色唯一性校验。

#### Scenario: 恢复时接回原会话

- **GIVEN** 某角色在上一次进程中留下了 backend 返回的真实会话标识
- **WHEN** 新进程恢复该 run 并再次派发该角色
- **THEN** adapter 用该标识续接会话而不是新建

#### Scenario: 占位标识不用于续接

- **GIVEN** 记录中的会话标识来源为 Runtime 生成
- **WHEN** 恢复该 run
- **THEN** adapter 新建会话，不使用该标识
- **AND** 不因此报错或阻断恢复

#### Scenario: 标识失效仍能继续

- **GIVEN** 记录中的会话在 provider 侧已不存在
- **WHEN** 恢复并派发该角色
- **THEN** adapter 新建会话继续运行
- **AND** 运行不因续接失败而终止

#### Scenario: 执行状态不明时不自动重发

- **GIVEN** provider 已开始执行或无法确认尚未执行
- **WHEN** 续接调用遇到网络或流式错误
- **THEN** 错误按既有策略处置，adapter 不新建会话重发

#### Scenario: 失效标识被替换

- **GIVEN** provider 在执行前明确拒绝旧会话
- **WHEN** 新会话返回真实 ID
- **THEN** 该角色登记替换为新 ID，下一次恢复使用新 ID
