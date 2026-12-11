# backend-agent-execution Specification

## Purpose
定义 backend adapter 的执行边界：角色权限与沙箱如何推导、线程如何复用、provider 错误如何归一化交回 Runtime，以及中止信号与会话标识的归属。

## ADDED Requirements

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
