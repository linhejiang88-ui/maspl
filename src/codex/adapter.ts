import { isRecord, toAgentName } from "../backend/agent-name.js";
import { AgentInterruptedError, normalizeBackendError } from "../backend/errors.js";
import { confirmedAbort, linkAbort, savedSession, withResumedSession } from "../backend/session.js";
import { startLongRunReminder } from "../backend/long-run-reminder.js";
import type { AgentBackend, AgentRunParams } from "../backend/types.js";
import { resolvePermissionMode } from "../config/roles.js";
import type { CodexSandboxMode } from "../types.js";
import { toCodexOutputSchema } from "./output-schema.js";
import { loadCodexSdk, type CodexSdkModule } from "./sdk-loader.js";

const codexSandboxEnvVar = "OREL_CODEX_SANDBOX";
/** Honouring the pre-rename name so hosts configured before it (DSW containers, K8s
 *  nodes that disable bwrap) keep working. Deprecated; warns once per process. */
const legacyCodexSandboxEnvVar = "MASPL_CODEX_SANDBOX";
let legacySandboxWarned = false;

type CodexAgentRunParams = AgentRunParams & {
  sdk?: CodexSdkModule;
};

type CodexThread = {
  id: string | null;
  runStreamed(
    input: string,
    turnOptions?: { signal?: AbortSignal; outputSchema?: unknown }
  ): Promise<{ events: AsyncIterable<unknown> }>;
};

type CodexThreadState = {
  thread: CodexThread;
  sandboxMode: CodexSandboxMode;
  networkAccessEnabled: boolean;
};

export function createCodexBackend(sdkOverride?: CodexSdkModule): AgentBackend {
  let sdkPromise: Promise<CodexSdkModule> | undefined;
  let codex: InstanceType<CodexSdkModule["Codex"]> | undefined;
  const threads = new Map<AgentRunParams["agent"], CodexThreadState>();

  async function getSdk(): Promise<CodexSdkModule> {
    sdkPromise ??= sdkOverride ? Promise.resolve(sdkOverride) : loadCodexSdk();
    return sdkPromise;
  }

  async function getThread(params: CodexAgentRunParams, resumeId?: string, replaceId?: string): Promise<CodexThread> {
    const sandboxMode = sandboxForAgent(params);
    if (replaceId) threads.delete(params.agent);
    const existing = threads.get(params.agent);
    const networkAccessEnabled = networkAccessForAgent(params);
    if (existing) {
      if (existing.sandboxMode === sandboxMode && existing.networkAccessEnabled === networkAccessEnabled) {
        return existing.thread;
      }

      if (existing.thread.id && codex?.resumeThread) {
        const resumed = codex.resumeThread(existing.thread.id, threadOptionsForAgent(params, sandboxMode));
        threads.set(params.agent, { thread: resumed, sandboxMode, networkAccessEnabled });
        return resumed;
      }

      return existing.thread;
    }

    const sdk = params.sdk ?? (await getSdk());
    codex ??= new sdk.Codex();
    const options = threadOptionsForAgent(params, sandboxMode);
    const thread = resumeId && codex.resumeThread ? codex.resumeThread(resumeId, options) : codex.startThread(options);
    threads.set(params.agent, { thread, sandboxMode, networkAccessEnabled });
    return thread;
  }

  return {
    name: "codex",
    async runAgent(params: AgentRunParams) {
      const resumeId = threads.has(params.agent) ? undefined : await savedSession(params, "codex");
      return runCodexAgent({ ...params, sdk: sdkOverride }, getThread, resumeId);
    }
  };
}

export const codexBackend: AgentBackend = createCodexBackend();

async function runCodexAgent(
  params: CodexAgentRunParams,
  getThread: (params: CodexAgentRunParams, resumeId?: string, replaceId?: string) => Promise<CodexThread>,
  resumeId?: string
): Promise<string | undefined> {
  const abortController = new AbortController();
  const unlink = linkAbort(abortController, params.signal);
  const agentName = toAgentName(params.agent);
  const stopReminder = startLongRunReminder(params, agentName);
  const maxTurns = effectiveMaxTurns(params);

  try {
    await params.log.appendEvent("Codex Agent Options", {
      agent: params.agent,
      workingDirectory: params.workingDirectory,
      workspace: params.workspace,
      skipGitRepoCheck: true,
      sandboxMode: sandboxForAgent(params),
      sandboxModeOverride: sandboxModeFromEnv() ?? null,
      approvalPolicy: "on-request",
      networkAccessEnabled: networkAccessForAgent(params),
      model: normalizeModel(roleFor(params).model),
      maxTurns,
      structuredOutput: params.outputSchema !== undefined
    });

    return await withResumedSession(resumeId, async (resume, markStarted, replaceId) => {
      const thread = await getThread(params, resume, replaceId);
      await params.log.registerAgentSession({
        agent: params.agent,
        backend: "codex",
        sessionId: thread.id,
        replaceSessionId: replaceId
      });

      let finalResult: string | undefined;
      let startedTurns = 0;
      const result = await thread.runStreamed(buildPrompt(params), {
        signal: abortController.signal,
        outputSchema: params.outputSchema === undefined ? undefined : toCodexOutputSchema(params.outputSchema)
      });

      for await (const event of result.events) {
        if (isRecord(event)) {
          if (event.type === "turn.failed" || event.type === "error") {
            const failure = isRecord(event.error) ? event.error : event;
            throw Object.assign(new Error(String(failure.message ?? "Codex turn failed.")), { code: failure.code });
          }
          markStarted();
          if (event.type === "thread.started" && typeof event.thread_id === "string") {
            await params.log.registerAgentSession({ agent: params.agent, backend: "codex",
              sessionId: event.thread_id, replaceSessionId: replaceId });
          }
        }
        await appendCodexTrace(params, event, agentName);
        const maybeFinal = extractAgentMessage(event);
        if (maybeFinal) {
          finalResult = maybeFinal;
        }
        if (isTurnStarted(event)) {
          startedTurns += 1;
          if (startedTurns > maxTurns) {
            abortController.abort();
            await params.log.appendTrace({
              agent: agentName,
              phase: "error",
              status: "failed",
              summary: `${agentName} reached the Codex turn budget.`,
              output: `Codex agent reached maxTurns (${maxTurns}).`
            });
            throw new AgentInterruptedError("max-turns", maxTurns, `Codex agent reached maxTurns (${maxTurns}).`);
          }
        }
      }

      return finalResult;
    });
  } catch (error) {
    await params.log.appendTrace({
      agent: agentName,
      phase: "error",
      status: "failed",
      summary: `${agentName} failed in Codex backend.`,
      output: error instanceof Error ? error.message : String(error)
    });
    throw confirmedAbort(error, params.signal) ?? normalizeBackendError(error);
  } finally {
    unlink();
    stopReminder();
  }
}

/**
 * 构建发给 Codex 的单轮输入：角色 prompt 加 Runtime 给出的任务。
 *
 * Codex 没有独立的 system prompt，所以角色 prompt 放在任务前面。
 * Goal、工作目录和 workspace 已由 `orchestration/prompts.ts` 写进任务，这里不再重复。
 */
function buildPrompt(params: CodexAgentRunParams): string {
  return `${roleFor(params).prompt}

${params.task}`;
}

async function appendCodexTrace(params: CodexAgentRunParams, event: unknown, agentName: string): Promise<void> {
  if (!isRecord(event)) {
    await params.log.appendTrace({
      agent: "Codex SDK",
      phase: "progress",
      status: "running",
      summary: "Codex emitted a non-object event.",
      metadata: event
    });
    return;
  }

  if (event.type === "thread.started") {
    await params.log.appendTrace({
      agent: agentName,
      phase: "progress",
      status: "started",
      summary: "Codex thread started.",
      metadata: event
    });
    return;
  }

  if (event.type === "turn.started") {
    await params.log.appendTrace({
      agent: agentName,
      phase: "progress",
      status: "running",
      summary: "Codex turn started.",
      metadata: event
    });
    return;
  }

  if (event.type === "turn.completed") {
    await params.log.appendTrace({
      agent: agentName,
      phase: "progress",
      status: "completed",
      summary: "Codex turn completed.",
      metadata: event
    });
    return;
  }

  if (event.type === "turn.failed" || event.type === "error") {
    await params.log.appendTrace({
      agent: agentName,
      phase: "error",
      status: "failed",
      summary: "Codex turn failed.",
      output: event
    });
    return;
  }

  if (event.type !== "item.started" && event.type !== "item.updated" && event.type !== "item.completed") {
    await params.log.appendTrace({
      agent: "Codex SDK",
      phase: "progress",
      status: "running",
      summary: `Codex emitted ${String(event.type)}.`,
      metadata: event
    });
    return;
  }

  const item = isRecord(event.item) ? event.item : undefined;
  const itemStatus = event.type === "item.completed" ? "completed" : "running";
  if (!item) return;

  switch (item.type) {
    case "agent_message":
      await params.log.appendTrace({
        agent: agentName,
        phase: event.type === "item.completed" ? "output" : "progress",
        status: itemStatus,
        summary: `${agentName} produced a message.`,
        output: item.text,
        metadata: { itemId: item.id }
      });
      return;
    case "command_execution":
      await params.log.appendTrace({
        agent: agentName,
        phase: "progress",
        status: normalizeItemStatus(item.status, itemStatus),
        summary: `Command ${String(item.status ?? itemStatus)}: ${String(item.command ?? "")}`,
        input: item.command,
        output: item.aggregated_output,
        metadata: {
          itemId: item.id,
          exitCode: item.exit_code
        }
      });
      return;
    case "file_change":
      await params.log.appendTrace({
        agent: agentName,
        phase: "progress",
        status: normalizeItemStatus(item.status, itemStatus),
        summary: "Workspace file changes reported.",
        output: item.changes,
        metadata: {
          itemId: item.id,
          status: item.status
        }
      });
      return;
    case "mcp_tool_call":
      await params.log.appendTrace({
        agent: agentName,
        phase: "handoff",
        status: normalizeItemStatus(item.status, itemStatus),
        summary: `MCP tool call: ${String(item.server ?? "unknown")}.${String(item.tool ?? "unknown")}`,
        fromAgent: agentName,
        toAgent: `MCP:${String(item.server ?? "unknown")}`,
        input: item.arguments,
        output: item.result ?? item.error,
        metadata: { itemId: item.id }
      });
      return;
    default:
      await params.log.appendTrace({
        agent: agentName,
        phase: "progress",
        status: itemStatus,
        summary: `Codex item update: ${String(item.type)}`,
        metadata: item
      });
  }
}

function roleFor(params: CodexAgentRunParams) {
  return params.roles[params.agent];
}

function effectiveMaxTurns(params: CodexAgentRunParams): number {
  return roleFor(params).maxTurns ?? params.maxTurns ?? params.roles.runtime.maxTurns;
}

function threadOptionsForAgent(
  params: CodexAgentRunParams,
  sandboxMode: CodexSandboxMode = sandboxForAgent(params)
): Record<string, unknown> {
  return {
    workingDirectory: params.workingDirectory,
    skipGitRepoCheck: true,
    sandboxMode,
    approvalPolicy: "on-request",
    model: normalizeModel(roleFor(params).model),
    networkAccessEnabled: networkAccessForAgent(params)
  };
}

function sandboxForAgent(params: Pick<CodexAgentRunParams, "agent" | "roles">): CodexSandboxMode {
  const role = params.roles[params.agent];
  return sandboxModeFromEnv() ?? role.sandboxMode ??
    sandboxModeForPermissionMode(resolvePermissionMode(role, params.agent));
}

/**
 * Codex 不需要像 Claude 那样额外放开产出目录。
 *
 * `read-only` 与 `workspace-write` 都只收窄**写**：前者 entries 为 `[Root: Read]`，后者为
 * `Root: Read` + 若干可写根，两种模式的 `has_full_disk_read_access` 都是 true。所以 manifest
 * 清单里 `<workspace>/.orel/runs/<run-id>/outputs/` 这类 cwd 之外的路径可以直接读。
 * 依据：`codex-rs/protocol/src/permissions.rs` 的 `read_only()` / `workspace_write_template()`。
 *
 * 唯一的例外是 `unreadable_roots` / `unreadable_globs`，但 Runtime 不会配置它们，`codex doctor`
 * 在默认配置下报 `denied-read rules 0`。
 */
function sandboxModeForPermissionMode(permissionMode: string): CodexSandboxMode {
  if (permissionMode === "plan") {
    return "read-only";
  }

  if (permissionMode === "bypassPermissions") {
    return "danger-full-access";
  }

  return "workspace-write";
}

// Hosts without unprivileged user namespaces (containers, some CI images) cannot
// create the Codex bwrap sandbox at all, so even a read-only role fails to run
// `cat`. OREL_CODEX_SANDBOX lets the operator pick a sandbox the host supports;
// it applies to every agent, so per-role sandbox isolation is reduced to the
// prompts and the runtime tool allowlist.
function readSandboxEnv(): string | undefined {
  const current = process.env[codexSandboxEnvVar]?.trim();
  if (current) {
    return current;
  }
  const legacy = process.env[legacyCodexSandboxEnvVar]?.trim();
  if (legacy && !legacySandboxWarned) {
    legacySandboxWarned = true;
    console.warn(`${legacyCodexSandboxEnvVar} is deprecated; set ${codexSandboxEnvVar} instead.`);
  }
  return legacy;
}

function sandboxModeFromEnv(): CodexSandboxMode | undefined {
  const raw = readSandboxEnv();
  if (!raw) {
    return undefined;
  }

  if (raw === "read-only" || raw === "workspace-write" || raw === "danger-full-access") {
    return raw;
  }

  throw new Error(
    `${codexSandboxEnvVar} must be one of read-only, workspace-write, danger-full-access, got: ${raw}`
  );
}

function networkAccessForAgent(params: Pick<CodexAgentRunParams, "agent" | "roles">): boolean {
  return params.agent === "critic" || sandboxForAgent(params) !== "read-only";
}


function normalizeItemStatus(status: unknown, fallback: "running" | "completed"): "running" | "completed" | "failed" {
  if (status === "completed") return "completed";
  if (status === "failed") return "failed";
  return fallback;
}

function normalizeModel(model: string | undefined): string | undefined {
  if (!model || model === "inherit" || model === "sonnet") {
    return undefined;
  }
  return model;
}

function extractAgentMessage(event: unknown): string | undefined {
  if (!isRecord(event) || event.type !== "item.completed") {
    return undefined;
  }

  const item = event.item;
  if (!isRecord(item) || item.type !== "agent_message") {
    return undefined;
  }

  return typeof item.text === "string" ? item.text : undefined;
}

function isTurnStarted(event: unknown): boolean {
  return isRecord(event) && event.type === "turn.started";
}


/**
 * 把 Codex SDK 抛出的非 Error 值包装成 Error；运行时长不会触发中止，所以这里不处理超时。
 */
