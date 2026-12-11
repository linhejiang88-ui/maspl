# interactive-shell Specification

## MODIFIED Requirements

### Requirement: 中断信号语义

交互模式在 backend 调用期间收到 Ctrl-C 时，Runtime MUST 发送中止信号并等待有限宽限期，然后把控制权交回命令循环：

- 完整结果在宽限期内返回时，MUST 按正常路径处理结果。若该步闭合且运行仍可继续，Runtime MUST 计步并暂停在下一步起点；`continue` 从该起点继续。若步边界已有业务停等原因（如预算耗尽），MUST 沿用该原因的命令规则。若结果已结束运行，按正常结束处理。
- provider 在宽限期内确认中止时，MUST 记录该次尝试的 `interrupted` 条目，并以中止原因为当前步停等，当前步保持未闭合且不计步。用户可下令重发，重发使用新的尝试编号。
- 宽限期结束仍无法确认结果或中止时，MUST 记 `attempt_aborted`，当前步保持未闭合且不计步，不产生历史条目。迟到结果按 run-state-recovery 的规则丢弃；重发前 MUST 提示旧调用可能仍在后台执行并写工作目录。

命令循环收到中断信号 MUST 写入信号退出原因后退出；正在终端作答时的取消仍为空作答。无人值守 MUST 捕获 `SIGINT` / `SIGTERM` / `SIGHUP`，写入信号退出原因并刷快照后退出。`quit` 写可续跑退出原因，不调用收尾也不写结果；`stop` 收尾并终结该 run。

#### Scenario: 宽限期内完整返回

- **GIVEN** 用户已对运行中的 Builder 调用按下 Ctrl-C
- **WHEN** 宽限期内返回完整结果并正常闭合该步
- **THEN** 结果入账且步数加一，Runtime 在下一边界暂停
- **AND** 未收到继续指令前不发起下一步 backend 调用

#### Scenario: 运行时按 Ctrl-C

- **GIVEN** 第 8 步正在执行
- **WHEN** 收到中断信号并在宽限期内得到完整结果、中止确认或超时
- **THEN** 分别按完整返回、`interrupted` 或 `attempt_aborted` 的规则处理
- **AND** 不会把未确认的迟到结果写入账本

#### Scenario: 宽限期内确认中止

- **GIVEN** 用户已对运行中的 Builder 调用按下 Ctrl-C
- **WHEN** provider 确认中止
- **THEN** 当前步停等，留下 `interrupted` 条目且步数不变

#### Scenario: 宽限期超时

- **GIVEN** 用户已对运行中的 Builder 调用按下 Ctrl-C
- **WHEN** 宽限期结束仍未获得结果或中止确认
- **THEN** 当前步以放弃等待为原因停等，步数与历史条目数不增加

#### Scenario: 放弃后重发先警示

- **GIVEN** 第 8 步已放弃等待
- **WHEN** 用户下令继续
- **THEN** 终端先显示"上一次调用可能仍在后台执行并写工作目录"的警示，再重新派发第 8 步
- **AND** 重发记为新的尝试，不占历史序号

#### Scenario: 无人值守被 SIGTERM

- **GIVEN** 无人值守运行进行到第 20 步
- **WHEN** 进程收到 `SIGTERM`
- **THEN** 状态账本写入信号退出原因并刷快照
- **AND** 该 run 在下次启动时可被发现并续跑，不是一个"正在运行"的幽灵

#### Scenario: 离开终端不收尾

- **GIVEN** 命令循环处于瞬时错误停等
- **WHEN** 用户下达离开终端
- **THEN** 不写结果文件、不调用收尾
- **AND** 写入"人离开终端"退出原因，该 run 仍可续跑

#### Scenario: 放弃后迟到结果不入账

- **GIVEN** 用户已放弃等待第 8 步
- **WHEN** 该调用稍后返回
- **THEN** 不新增账本条目，后续步序号仍连续
