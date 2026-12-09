export type AgentInterruptReason = "max-turns";

/**
 * Agent 调用被 Runtime 的硬上限打断：目前只有超过 `maxTurns` 这一种。
 * 运行时长（`timeoutMs`）只做日志提醒，不会触发这个错误。
 *
 * adapter 抛出它，Runtime 据此把控制权交回 Supervisor，而不是结束整次运行。
 * Agent 的会话仍然保留；它在本次调用中启动的后台进程不会被结束。
 */
export class AgentInterruptedError extends Error {
  readonly reason: AgentInterruptReason;
  readonly limit: number;

  constructor(reason: AgentInterruptReason, limit: number, message: string) {
    super(message);
    this.name = "AgentInterruptedError";
    this.reason = reason;
    this.limit = limit;
  }
}
