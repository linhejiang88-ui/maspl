import { isRecord, toAgentName } from "../backend/agent-name.js";
import { normalizeBackendError } from "../backend/errors.js";
import { startLongRunReminder } from "../backend/long-run-reminder.js";
import type { AgentBackend, AgentRunParams } from "../backend/types.js";
import { resolvePermissionMode } from "../config/roles.js";
import { loadClaudeSdk, type ClaudeSdkModule } from "./sdk-loader.js";

type ClaudeAgentRunParams = AgentRunParams & {
  sdk?: ClaudeSdkModule;
};

type ClaudeSessionState = {
  sessionIds: Map<AgentRunParams["agent"], string>;
  sessionOwners: Map<string, AgentRunParams["agent"]>;
};

export function createClaudeBackend(sdkOverride?: ClaudeSdkModule): AgentBackend {
  const state: ClaudeSessionState = {
    sessionIds: new Map(),
    sessionOwners: new Map()
  };
  let sdkPromise: Promise<ClaudeSdkModule> | undefined;

  async function getSdk(): Promise<ClaudeSdkModule> {
    sdkPromise ??= sdkOverride ? Promise.resolve(sdkOverride) : loadClaudeSdk();
    return sdkPromise;
  }

  return {
    name: "claude",
    async runAgent(params: AgentRunParams) {
      return runClaudeAgent({ ...params, sdk: sdkOverride ?? (await getSdk()) }, state);
    }
  };
}

export const claudeBackend: AgentBackend = createClaudeBackend();

async function runClaudeAgent(params: ClaudeAgentRunParams, state: ClaudeSessionState): Promise<string | undefined> {
  const sdk = params.sdk ?? (await loadClaudeSdk());
  const abortController = new AbortController();
  const role = params.roles[params.agent];
  const agentName = toAgentName(params.agent);
  const stopReminder = startLongRunReminder(params, agentName);

  try {
    const options = {
      cwd: params.workingDirectory,
      maxTurns: params.maxTurns ?? params.roles.runtime.maxTurns,
      abortController,
      model: normalizeClaudeModel(role.model),
      permissionMode: permissionModeForAgent(params),
      allowedTools: allowedToolsForAgent(params),
      disallowedTools: params.roles.runtime.disallowedTools,
      ...(readableOutputDirectories(params).length > 0
        ? { additionalDirectories: readableOutputDirectories(params) }
        : {}),
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        append: role.prompt
      },
      resume: state.sessionIds.get(params.agent)
    };

    await params.log.appendEvent("Claude Agent Options", {
      agent: params.agent,
      cwd: options.cwd,
      workspace: params.workspace,
      maxTurns: options.maxTurns,
      model: options.model,
      permissionMode: options.permissionMode,
      allowedTools: options.allowedTools,
      additionalDirectories: "additionalDirectories" in options ? options.additionalDirectories : undefined,
      resume: options.resume,
      structuredOutput: params.outputSchema !== undefined
    });

    await params.log.registerAgentSession({
      agent: params.agent,
      backend: "claude",
      sessionId: options.resume
    });

    let finalResult: string | undefined;
    for await (const message of sdk.query({
      prompt: buildPrompt(params),
      options
    })) {
      await captureSessionId(params, state, message);
      await appendClaudeTrace(params, message, agentName);
      const maybeResult = extractResult(message);
      if (maybeResult) {
        finalResult = maybeResult;
      }
    }

    return finalResult;
  } catch (error) {
    await params.log.appendTrace({
      agent: agentName,
      phase: "error",
      status: "failed",
      summary: `${agentName} failed in Claude backend.`,
      output: error instanceof Error ? error.message : String(error)
    });
    throw normalizeClaudeError(error);
  } finally {
    stopReminder();
  }
}

async function captureSessionId(
  params: ClaudeAgentRunParams,
  state: ClaudeSessionState,
  message: unknown
): Promise<void> {
  if (!isRecord(message)) return;
  const sessionId = message.session_id;
  if (typeof sessionId === "string" && sessionId) {
    assertUniqueAgentSession(state.sessionOwners, sessionId, params.agent);
    state.sessionIds.set(params.agent, sessionId);
    await params.log.registerAgentSession({
      agent: params.agent,
      backend: "claude",
      sessionId
    });
  }
}

function assertUniqueAgentSession(
  owners: Map<string, AgentRunParams["agent"]>,
  sessionId: string,
  agent: AgentRunParams["agent"]
): void {
  const owner = owners.get(sessionId);
  if (owner && owner !== agent) {
    throw new Error(`Claude session id ${sessionId} is already owned by ${owner}; ${agent} cannot reuse it.`);
  }
  owners.set(sessionId, agent);
}

/**
 * 构建发给 Claude 的单轮输入：直接使用 Runtime 给出的任务。
 *
 * 角色 prompt 已通过 `systemPrompt.append` 下发；Goal、工作目录和 workspace 已由
 * `orchestration/prompts.ts` 写进任务，这里不再重复。
 */
function buildPrompt(params: ClaudeAgentRunParams): string {
  return params.task;
}

async function appendClaudeTrace(params: ClaudeAgentRunParams, message: unknown, agentName: string): Promise<void> {
  if (!isRecord(message)) {
    await params.log.appendTrace({
      agent: "Claude SDK",
      phase: "progress",
      status: "running",
      summary: "Claude emitted a non-object message.",
      metadata: message
    });
    return;
  }

  if (message.type === "system") {
    await params.log.appendTrace({
      agent: "Claude SDK",
      phase: "progress",
      status: "running",
      summary: `Claude system event: ${String(message.subtype ?? "unknown")}`,
      metadata: summarizeSdkMessage(message)
    });
    return;
  }

  if (message.type === "result") {
    const isError = typeof message.subtype === "string" && message.subtype.startsWith("error");
    await params.log.appendTrace({
      agent: agentName,
      phase: isError ? "error" : "output",
      status: isError ? "failed" : "completed",
      summary: isError ? "Claude result reported an error." : "Claude result received.",
      output: isError ? message.result : undefined,
      metadata: summarizeSdkMessage(message, { includeResult: isError })
    });
    return;
  }

  const nested = isRecord(message.message) ? message.message : undefined;
  if (!nested) {
    await params.log.appendTrace({
      agent: "Claude SDK",
      phase: "progress",
      status: "running",
      summary: `Claude message: ${String(message.type ?? "unknown")}`,
      metadata: summarizeSdkMessage(message)
    });
    return;
  }

  const content = Array.isArray(nested.content) ? nested.content : [];
  const text = extractTextContent(content);
  if (text) {
    await params.log.appendTrace({
      agent: agentName,
      phase: nested.role === "assistant" ? "output" : "input",
      status: "running",
      summary: `${agentName} ${nested.role === "assistant" ? "produced output" : "received input"}.`,
      input: nested.role === "assistant" ? undefined : text,
      output: nested.role === "assistant" ? text : undefined,
      metadata: {
        messageId: nested.id,
        stopReason: nested.stop_reason
      }
    });
  }
}

function summarizeSdkMessage(message: unknown, options?: { includeResult?: boolean }): unknown {
  if (typeof message !== "object" || message === null) return message;
  const record = message as Record<string, unknown>;

  return {
    type: record.type,
    subtype: record.subtype,
    session_id: record.session_id,
    parent_tool_use_id: record.parent_tool_use_id,
    result: options?.includeResult === false ? undefined : record.result,
    message: summarizeNestedMessage(record.message)
  };
}

function summarizeNestedMessage(value: unknown): unknown {
  if (typeof value !== "object" || value === null) return value;
  const record = value as Record<string, unknown>;
  return {
    id: record.id,
    role: record.role,
    stop_reason: record.stop_reason,
    content: record.content
  };
}

function extractTextContent(content: unknown[]): string {
  return content
    .map((block) => {
      if (!isRecord(block) || block.type !== "text") return "";
      return typeof block.text === "string" ? block.text : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

function extractResult(message: unknown): string | undefined {
  if (typeof message !== "object" || message === null) return undefined;
  if (!("result" in message)) return undefined;
  const result = (message as { result?: unknown }).result;
  return typeof result === "string" ? result : undefined;
}


function defaultToolsForAgent(agent: ClaudeAgentRunParams["agent"]): string[] {
  if (agent === "supervisor") {
    return [];
  }
  if (agent === "builder") {
    return ["Read", "Grep", "Glob", "Bash", "Edit", "MultiEdit", "Write"];
  }
  return ["Read", "Grep", "Glob"];
}

function allowedToolsForAgent(params: ClaudeAgentRunParams): string[] {
  const requested = roleFor(params).tools ?? defaultToolsForAgent(params.agent);
  const runtimeAllowed = new Set(params.roles.runtime.allowedTools);
  return requested.filter((tool) => runtimeAllowed.has(tool));
}

function permissionModeForAgent(params: ClaudeAgentRunParams): string {
  return resolvePermissionMode(roleFor(params), params.agent);
}

/**
 * manifest 模式下 Agent 要按清单里的路径读取历史产出，而产出目录在 cwd 之外。
 *
 * 用 `additionalDirectories` 单独放开这一个目录，不动 `permissionMode` 和 `allowedTools`：
 * 读得到历史，不等于放宽了写权限。
 */
function readableOutputDirectories(params: ClaudeAgentRunParams): string[] {
  return params.roles.runtime.contextMode === "manifest" ? [params.log.outputsDir] : [];
}

function roleFor(params: ClaudeAgentRunParams) {
  return params.roles[params.agent];
}

function normalizeClaudeModel(model: string | undefined): string | undefined {
  return model === "inherit" ? undefined : model;
}


/**
 * 归一化 Claude SDK 的错误：非 Error 值包装成 Error，权限或沙箱拒绝转成 PermissionBlockedError。
 *
 * 运行时长不会触发中止，所以这里不处理超时。
 */
function normalizeClaudeError(error: unknown): Error {
  return normalizeBackendError(error);
}
