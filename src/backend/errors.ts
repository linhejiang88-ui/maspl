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

/**
 * Agent 调用被权限或沙箱拒绝。
 *
 * 由 adapter 在错误归一化处抛出：provider 的措辞只有 adapter 知道，Runtime 不再靠匹配错误文本判断。
 * Runtime 收到它之后把控制权交回 Supervisor，并以 `blocked` 记录这条产出，而不是结束整次运行。
 *
 * `cause` 保留原始错误，便于追溯 provider 错误名、状态码与抛出位置。
 */
export class PermissionBlockedError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "PermissionBlockedError";
  }
}

/**
 * 强特征词表：只在 provider 没有给出结构化信号时兜底。
 *
 * 刻意不收 `denied` / `not allowed` / `forbidden` / `approval` 这些泛用词——它们在配额
 * （HTTP 429 "access denied by quota"）、鉴权（"API key not allowed"）、计费错误里同样高频。
 * 误判会把一个不可恢复的故障降级成"权限阻塞"并继续运行，最终把排查方向带偏到沙箱配置上。
 */
const strongPermissionBlockedPatterns: RegExp[] = [
  /\boperation not permitted\b/i,
  /\bEACCES\b/i,
  /\bEPERM\b/i,
  /\bpermissions?\s+denied\b/i,
  /\bread-only file system\b/i
];

/**
 * 判断一段 provider 报错是否属于权限或沙箱拒绝。
 *
 * 沙箱措辞随 provider 变化，所以要求 `sandbox` 与拒绝类动词同现才算强特征；
 * 单独出现 `sandbox`（例如选项回显）不构成阻塞。
 */
export function isPermissionBlockedMessage(message: string): boolean {
  if (strongPermissionBlockedPatterns.some((pattern) => pattern.test(message))) {
    return true;
  }
  return /\bsandbox(?:ed)?\b/i.test(message) && /\b(denied|rejected|blocked|refused)\b/i.test(message);
}

/**
 * 把任意错误归一化成 Runtime 认识的类型：中断与权限阻塞原样保留或转换，其余包装成 Error。
 *
 * 只做类型归一，不猜测未匹配的错误：配额、鉴权、网络类错误一律原样抛出，由 Runtime 结束运行。
 */
export function normalizeBackendError(error: unknown): Error {
  if (error instanceof AgentInterruptedError || error instanceof PermissionBlockedError) {
    return error;
  }

  const wrapped = error instanceof Error ? error : new Error(String(error));
  if (isPermissionBlockedMessage(wrapped.message)) {
    return new PermissionBlockedError(wrapped.message, { cause: wrapped });
  }
  return wrapped;
}
