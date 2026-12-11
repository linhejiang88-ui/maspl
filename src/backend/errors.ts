export type AgentInterruptReason = "max-turns" | "aborted";

/**
 * Agent 调用超过 `maxTurns` 或 provider 确认取消。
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

export class BackendTransientError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = "BackendTransientError";
  }
}

export function classifyBackendError(error: unknown): "transient" | "permission" | "fatal" {
  if (error instanceof PermissionBlockedError) return "permission";
  if (error instanceof BackendTransientError) return "transient";
  const message = error instanceof Error ? error.message : String(error);
  const fields = error as { status?: number; statusCode?: number; code?: string } | undefined;
  const status = fields?.status ?? fields?.statusCode ?? 0;
  if (/(?:invalid|expired|revoked|missing) (?:API key|(?:access |OAuth )?token|credentials?)\b|\b(?:API key|(?:access |OAuth )?token|credentials?) (?:not allowed|(?:has )?expired|is (?:invalid|expired|revoked))\b/i.test(message)) return "fatal";
  if (status === 401 || /\bHTTP\s+401\b/i.test(message)) return "fatal";
  if (status === 403 || /\bHTTP\s+403\b/i.test(message)) {
    return isPermissionBlockedMessage(message) ? "permission" : "fatal";
  }
  // 语义配置错误（模型名不存在等）重试也不会自愈，即便被包进 `Reconnecting...` 或
  // 伴随 `stream disconnected` 也必须保持 fatal，避免非交互模式空耗退避重试。
  if (unrecoverableConfigPattern.test(message)) return "fatal";
  if (status === 429 || status >= 500 && status <= 599
    || transientConnectionCodes.has(fields?.code ?? "")
    || transientBackendPattern.test(message)) return "transient";
  return isPermissionBlockedMessage(message) ? "permission" : "fatal";
}

/**
 * 连接层可重试的 Node 错误码：网络抖动而非配置错误，交互模式应停在提示符等待重试。
 */
const transientConnectionCodes = new Set([
  "ETIMEDOUT", "ECONNRESET", "ECONNREFUSED", "ECONNABORTED", "EPIPE", "ENOTFOUND", "EAI_AGAIN"
]);

/**
 * 明确的、重试无法自愈的配置类错误：模型名不存在、未知模型等。
 *
 * 它们在 SDK 重连时被包成 `stream disconnected ...: Model not found: <x>` 这样的文本，
 * 若不显式判 fatal，就会因命中 transport 词表被误降级成 transient。
 */
const unrecoverableConfigPattern = /\b(?:model|engine|deployment)\s+(?:not found|does not exist|not supported)\b|\bunknown model\b|\bno such model\b/i;

/**
 * provider 容量、限流、临时故障与配额的措辞。
 *
 * 这些错误瞬时恢复后即可成功，因此归类为 `transient`：交互模式停在命令行等待 `retry`，
 * 非交互模式退避后重试，而不是被当成致命错误直接结束整轮运行。
 * 刻意不收 `crashed` 这类泛用词，避免把真实的后端崩溃误降级成可重试。
 */
const transientBackendPattern = /\b(?:HTTP\s+)?(?:429|5\d\d)\b|ETIMEDOUT|ECONNRESET|socket hang up|rate limit|quota|credit balance|high demand|temporar(?:y|ily)|server is busy|overload(?:ed)?|try again later|at capacity|\b(?:stream|connection)\s+(?:disconnected|closed|dropped)\b|before completion|premature close|unexpected end of (?:stream|response|body)|error sending request/i;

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
 * 保留已归一化的错误，并将明确的瞬时错误和本地权限阻塞转换为专用类型。
 * 鉴权失败和未识别错误交由 Runtime 按致命错误处理。
 */
export function normalizeBackendError(error: unknown): Error {
  if (error instanceof AgentInterruptedError || error instanceof PermissionBlockedError || error instanceof BackendTransientError) {
    return error;
  }

  const wrapped = error instanceof Error ? error : new Error(String(error));
  const kind = classifyBackendError(error);
  if (kind === "transient") {
    return new BackendTransientError(wrapped.message, { cause: error });
  }
  if (kind === "permission") {
    return new PermissionBlockedError(wrapped.message, { cause: error });
  }
  return wrapped;
}
