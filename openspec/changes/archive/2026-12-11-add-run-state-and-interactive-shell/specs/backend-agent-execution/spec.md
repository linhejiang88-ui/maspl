# backend-agent-execution Specification

## Purpose
定义 backend adapter 的执行边界：角色权限与沙箱如何推导、线程如何复用、provider 错误如何归一化交回 Runtime。

## MODIFIED Requirements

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
