import { toAgentName } from "../backend/agent-name.js";
import { AgentInterruptedError, BackendTransientError, PermissionBlockedError } from "../backend/errors.js";
import type { AgentBackend, AgentRoleName, AgentRunParams } from "../backend/types.js";
import { AttemptAborted, RunSignalled, callWithRetry } from "./invoke-agent.js";
import { createRunStore, hydrateLedgerOutputs, outputDigest, type RunStore } from "./run-state.js";
import { createRunState, extendBudget, isTerminal, waitingFor, type CallSite, type ExitReason, type Handoff, type LedgerEntry, type LoopCommand, type LoopEvent, type Pending, type Question } from "./state.js";
import { rejectCommand } from "../tools/shell-commands.js";
import type { RolesConfig } from "../types.js";
import {
  buildHumanJudgeRecord,
  checkJudgeStructuredPayload,
  dispatchJsonSchema,
  dispatchOutputSchema,
  jsonObjectSchema,
  judgeDecisionFields,
  judgeDecisionSpecArrays,
  judgeJsonSchema,
  parseHumanJudgeDecision,
  parseStructuredJson,
  stripCodeFence,
  type JudgeValidation
} from "./protocols.js";
import {
  buildAgentInterruptedOutput,
  buildAgentTask,
  buildDispatchRetryTask,
  buildDispatchTask,
  buildForcedFinalTask,
  buildHumanJudgeFields,
  buildJudgeEscalationQuestion,
  buildJudgeProtocolFailureFeedback,
  buildJudgeRetryTask,
  buildMissingUpstreamFeedback,
  buildPermissionBlockedOutput,
  expandedOutputs,
  hasOutputText,
  latestResultOutputs,
  summarizeOutputForManifest
} from "./prompts.js";
import {
  effectiveWorkingDirectory,
  type AgentOutput,
  type AgentOutputKind,
  type AgentOutputStatus,
  type JudgeDecisionRecord,
  type RunOrchestrationParams
} from "./types.js";

export type { RunOrchestrationParams } from "./types.js";

type Dispatch = Handoff;

type JudgeCheckResult = {
  record: JudgeDecisionRecord | undefined;
  error: string;
};

/**
 * 运行一次完整的 Supervisor 调度循环，返回最终结果文本。
 *
 * 每一步先向 Supervisor 请求调度：
 * - `done`：写 result.md 并结束；
 * - `human`：向 Human 提问，回答写入历史；
 * - builder / critic / judge：校验上游产出后调用对应 backend，产出写入历史；Judge 的裁决还要过协议校验。
 * 步数用完仍未 `done` 时，让 Supervisor 输出一份收尾总结作为结果。
 */
export async function runOrchestration(params: RunOrchestrationParams): Promise<string | undefined> {
  const steps = orchestrationSteps(params);
  let next = await steps.next();
  while (!next.done) next = await steps.next();
  return next.value;
}

export async function* orchestrationSteps(
  params: RunOrchestrationParams
): AsyncGenerator<LoopEvent, string | undefined, LoopCommand | undefined> {
  const state = params.initialState ?? createRunState({
    runId: params.log.runId, goal: params.goal, workingDirectory: effectiveWorkingDirectory(params)
  }, params.maxTurns ?? params.roles.runtime.maxTurns);
  if (isTerminal(state)) return undefined;
  const store = createRunStore(params.log, state);
  const outputs = state.ledger;
  const policy = params.roles.runtime.retryPolicy;
  let limit = policy.maxAttemptsPerStep;
  let manualRetry = false;
  let dispatchAttempts = 0;
  let force = params.force;
  let interrupt: AbortSignal | undefined;

  const context: StepContext = {
    call: (site, agent, task, schema, recoveryTask = site) => {
      let tries = 0;
      const separateAttempt = site === "forced_final" || site === "judge_retry";
      return callWithRetry({
        store, site, backend: () => getAgentBackend(params, agent),
        args: buildRunParams(params, agent, task, schema), task: recoveryTask, interrupt, shutdown: params.shutdown
      }, {
        limit: separateAttempt || params.interactive && !manualRetry ? 1 : limit,
        next: () => site === "dispatch" ? ++dispatchAttempts : ++tries,
        backoff: params.interactive ? undefined : policy.backoffMs
      });
    },
    hydrateResults: () => hydrateLedgerOutputs(state, params.log.dir, latestResultOutputs(outputs)),
    record: (entry, questionId) => recordOutput(params, store, entry, { questionId }),
    ask: async (text, source) => {
      const question = { id: state.revision + 1, step: state.cursor.step, text, source };
      state.question = question;
      state.cursor.phase = "awaiting_human";
      await store.save();
      return answerQuestion(question, await params.askHuman(text));
    }
  };

  async function answerQuestion(question: Question, answer: string): Promise<LedgerEntry> {
    const entry = await context.record({
      agent: "Human", task: question.text, output: answer, kind: "human_answer", status: "completed"
    }, question.id);
    state.question = undefined;
    state.cursor.phase = "running";
    if (question.source === "judge") await addDecision(resolveHumanJudgeRecord(answer), entry);
    return entry;
  }

  async function addDecision(record: JudgeDecisionRecord | undefined, entry?: LedgerEntry): Promise<void> {
    if (!record) return;
    const previous = state.decisions.at(-1);
    const source = entry ?? outputs.find(output => output.index === record.outputIndex);
    if (source && state.decisions.some(decision => decision.outputIndex === source.index)) return;
    state.decisions.push({
      ...record, outputIndex: source?.index, round: state.decisions.length + 1, step: state.cursor.step,
      attemptId: source?.attemptId ?? state.budget.calls.attempted, supersedes: previous?.round
    });
    await store.save();
    if (previous?.source === "human" && record.source !== "human") {
      await params.log.appendEvent("Agent Event", { replacedHumanDecision: previous.round, step: state.cursor.step });
    }
  }

  async function closeStep(): Promise<void> {
    state.retryHandoff = undefined;
    state.returnedAttempt = undefined;
    state.budget.stepsUsed += 1;
    state.cursor.step += 1;
    await store.save({ type: "step_closed" }, true);
  }

  async function finish(reason: ExitReason, code: number, detail?: string): Promise<void> {
    state.exit = { reason, code, detail, inflight: state.cursor.inflight };
    state.pending = undefined;
    state.cursor = { step: state.cursor.step, phase: "running" };
    await store.save(undefined, true);
  }

  async function finalResult(reason: "budget_exhausted" | "stopped"): Promise<string | undefined> {
    await hydrateLedgerOutputs(state, params.log.dir, outputs);
    let result: string | undefined;
    try {
      result = await context.call("forced_final", "supervisor", buildForcedFinalTask(outputs));
    } catch (error) {
      if (error instanceof RunSignalled) throw error;
      result = ["Run summary", ...outputs.map(entry =>
        `- ${entry.index}. ${entry.agent}: ${entry.summary}${entry.outputPath ? ` (${entry.outputPath})` : ""}`)].join("\n");
    }
    await params.log.appendTrace({
      agent: "Supervisor Agent", phase: "output", status: "completed",
      summary: "Supervisor Agent returned a forced final summary after budget exhaustion.", output: result
    });
    await params.log.writeResult(result ?? "");
    await finish(reason, 0);
    return result;
  }

  async function applyCommand(command: LoopCommand, pending: Pending): Promise<"quit" | "stop" | "wait" | "run"> {
    switch (command.type) {
      case "quit":
        await finish("quit", 0, pending.code);
        return "quit";
      case "stop":
        state.question = undefined;
        state.pending = undefined;
        await store.save();
        interrupt = params.interrupt?.();
        return "stop";
      case "steer":
        await context.record({ agent: "Human", task: "User instruction", output: command.text,
          kind: "human_answer", status: "completed" });
        return "wait";
      case "answer":
        await answerQuestion(state.question!, command.text);
        await closeStep();
        return "wait";
      case "extend":
        extendBudget(state, command.amount, "shell");
        if (pending.kind === "budget") state.pending = undefined;
        await store.save(undefined, true);
        return "wait";
      case "continue":
      case "retry":
        if (pending.code === "attempt_aborted") console.warn(pending.detail);
        state.abandonedAttempt = undefined;
        manualRetry = command.type === "retry";
        if (command.type === "retry" && command.limit) limit = Math.max(policy.maxAttemptsPerStep, command.limit);
        state.pending = undefined;
        await store.save();
        return "run";
    }
  }

  async function handleDispatchFailure(error: unknown): Promise<"step" | "pending" | "exit"> {
    if (error instanceof RunSignalled) throw error;
    if (error instanceof AgentInterruptedError && error.reason === "aborted") {
      await context.record({ agent: "Supervisor Agent", task: "Dispatch", output: error.message,
        kind: "interrupted", status: "failed" });
    }
    const protocolFailure = error instanceof InvalidDispatchError;
    if (protocolFailure || error instanceof BackendTransientError) {
      state.breaker.consecutiveDispatchFailures += 1;
    }
    const requiresForce = state.breaker.consecutiveDispatchFailures >= policy.circuitThreshold;
    const detail = `Step ${state.cursor.step}, Supervisor Agent: ${String(error)}`;
    if (protocolFailure && !params.interactive && !requiresForce) {
      await context.record({ agent: "Runtime", task: "Dispatch", output: detail, kind: "runtime_block", status: "failed" });
      await closeStep();
      return "step";
    }
    // 交互模式下 fatal 也要有缓冲带：停在命令行把错误交给人判断，而不是直接结束整轮运行。
    if (params.interactive) {
      if (!(error instanceof AttemptAborted)) {
        const retryable = protocolFailure || error instanceof BackendTransientError || isUserInterruption(error);
        state.pending = { kind: "error",
          code: protocolFailure ? "protocol/dispatch_invalid" : retryable ? failureCode(error) : "backend-fatal",
          detail: retryable ? detail : `${detail} (unrecoverable; fix config or quit rather than retrying)`,
          requiresForce };
      }
      await store.save(undefined, true);
      force = false;
      manualRetry = false;
      limit = policy.maxAttemptsPerStep;
      return "pending";
    }
    if (error instanceof BackendTransientError || protocolFailure) {
      await finish("backend_unavailable", 1, detail);
      return "exit";
    }
    throw error;
  }

  async function recoverAtStartup(): Promise<void> {
    const inflight = state.cursor.inflight ?? state.exit?.inflight;
    state.exit = undefined;
    const question = state.question;
    const answered = question && outputs.find(entry => entry.questionId === question.id);
    if (answered) {
      await hydrateLedgerOutputs(state, params.log.dir, [answered]);
      if (question.source === "judge") await addDecision(resolveHumanJudgeRecord(answered.output), answered);
      state.question = undefined;
      state.cursor.phase = "running";
      await closeStep();
    }
    if (inflight) {
      state.cursor = { step: inflight.step, phase: "running" };
      if (!params.redoInflight) state.retryHandoff = undefined;
      if (!params.redoInflight && !outputs.some(entry => entry.attemptId === inflight.attemptId)) {
        await recordOutput(params, store, {
          agent: "Runtime", task: inflight.task, kind: "runtime_block", status: "failed",
          output: `${inflight.agent} attempt ${inflight.attemptId} did not finish. Verify any partial artifacts before redispatching.`
        }, { attemptId: inflight.attemptId });
      }
    }
    const returned = state.returnedAttempt;
    if (returned && !state.question && !state.pending && ["agent", "judge_retry"].includes(returned.site)) {
      const entry = outputs.find(item => item.attemptId === returned.attemptId && item.status === "completed");
      state.retryHandoff = undefined;
      state.returnedAttempt = undefined;
      let canClose = Boolean(entry);
      if (entry && returned.agent === "judge") {
        await hydrateLedgerOutputs(state, params.log.dir, [entry]);
        const record = checkJudgeOutput(entry.output).record;
        await addDecision(record, entry);
        canClose = Boolean(record);
      }
      if (canClose) await closeStep();
      else if (entry || !outputs.some(item => item.attemptId === returned.attemptId)) {
        await recordOutput(params, store, {
          agent: "Runtime", task: returned.task, kind: "runtime_block", status: "failed",
          output: `${returned.agent} returned before the step closed. Verify its artifacts before redispatching.`
        }, { attemptId: returned.attemptId });
      }
    }
  }

  try {
    await recoverAtStartup();
    if (!params.interactive && state.abandonedAttempt !== undefined && !params.redoInflight) {
      await finish("backend_unavailable", 1, "Previous call may still be active. Use --inflight redo to retry explicitly.");
      return;
    }
    if (!params.interactive) {
      if (state.abandonedAttempt !== undefined) console.warn(waitingFor(state)?.detail);
      state.abandonedAttempt = undefined;
      state.pending = undefined;
    }
    if (state.breaker.consecutiveDispatchFailures >= policy.circuitThreshold && !force) {
      if (!params.interactive) {
        await finish("backend_unavailable", 1, "Circuit breaker is open. Use --force.");
        return;
      }
      state.pending = { kind: "error", code: "backend-transient", requiresForce: true };
    } else if (state.pending?.requiresForce && force) state.pending = undefined;
    await store.save(undefined, true);

    const contextMode = params.roles.runtime.contextMode;
    await params.log.appendTrace({ agent: "Supervisor Agent", phase: "input", status: "started", summary: "Runtime started backend-agnostic Supervisor loop.", input: { goal: params.goal, workspace: params.workspace, workingDirectory: effectiveWorkingDirectory(params), backends: formatAgentBackendMap(params), contextMode, ...(contextMode === "manifest" ? { outputsDir: params.log.outputsDir } : {}) } });
    const ignoredSchemaRoles = ignoredRoleOutputSchemas(params.roles);
    if (ignoredSchemaRoles.length > 0) {
      await params.log.appendTrace({ agent: "Runtime", phase: "input", status: "started", summary: `Ignored outputSchema for ${ignoredSchemaRoles.join(", ")}: only the Judge verdict is machine-checked, against the built-in decision table.`, metadata: { ignoredOutputSchemaRoles: ignoredSchemaRoles } });
    }

    for (;;) {
      if (params.shutdown?.aborted) throw new RunSignalled(String(params.shutdown.reason));
      const pending = waitingFor(state);
      if (pending) {
        if (!params.interactive) {
          if (state.question) {
            await answerQuestion(state.question, await params.askHuman(state.question.text));
            await closeStep();
            continue;
          }
          await finish("backend_unavailable", 1, pending.detail);
          return;
        }
        const command = yield { type: "pending", state };
        if (params.shutdown?.aborted) throw new RunSignalled(String(params.shutdown.reason));
        if (!command) throw new Error("Interactive orchestration needs a command.");
        const rejection = rejectCommand(pending, command);
        if (rejection) {
          console.error(rejection);
          continue;
        }
        const action = await applyCommand(command, pending);
        if (action === "quit") return;
        if (action === "stop") return await finalResult("stopped");
        if (action === "wait") continue;
      }

      dispatchAttempts = 0;
      interrupt = params.interrupt?.();
      if (state.budget.stepsUsed >= state.budget.maxTurns) {
        if (!params.interactive) {
          yield { type: "step", state };
          return await finalResult("budget_exhausted");
        }
        state.pending = { kind: "budget" };
        await store.save();
        continue;
      }

      const latest = state.decisions.at(-1);
      await hydrateLedgerOutputs(state, params.log.dir, expandedOutputs(params, outputs, latest));
      let dispatch: Dispatch;
      try {
        dispatch = state.retryHandoff
          ?? await requestDispatch(params, context, outputs, state.cursor.step, latest,
            () => dispatchAttempts < limit && !interrupt?.aborted);
      } catch (error) {
        const outcome = await handleDispatchFailure(error);
        if (outcome === "exit") return;
        if (outcome === "step") yield { type: "step", state };
        continue;
      }

      force = false;
      state.breaker.consecutiveDispatchFailures = 0;
      if (dispatch.nextAgent === "done") {
        const result = dispatch.task;
        await params.log.appendTrace({ agent: "Supervisor Agent", phase: "output", status: "completed", summary: "Supervisor Agent completed the run.", output: result });
        await params.log.writeResult(result);
        await finish("done", 0);
        yield { type: "exit", state };
        return result;
      }

      let closed = true;
      if (dispatch.nextAgent === "human") {
        await context.ask(dispatch.task, "dispatch");
      } else {
        const missing = validateDispatchPrerequisites(params, dispatch, outputs);
        if (missing) {
          await params.log.appendTrace({ agent: "Runtime", phase: "error", status: "failed", summary: missing, input: dispatch.task });
          await context.record({ agent: "Runtime", task: dispatch.task, output: missing, kind: "runtime_block", status: "failed" });
        } else {
          try {
            state.retryHandoff = dispatch;
            closed = await executeHandoff(params, context, dispatch, outputs, latest, addDecision);
            state.retryHandoff = undefined;
          } catch (error) {
            if (!params.interactive || error instanceof RunSignalled) throw error;
            if (!(error instanceof AttemptAborted)) {
              const retryable = error instanceof BackendTransientError || isUserInterruption(error);
              state.pending = { kind: "error", code: retryable ? failureCode(error) : "backend-fatal",
                detail: `Step ${state.cursor.step}, ${toAgentName(dispatch.nextAgent)}: ${String(error)}${retryable ? "" : " (unrecoverable; fix config or quit rather than retrying)"}` };
            }
            await store.save(undefined, true);
            closed = false;
          }
        }
      }
      limit = policy.maxAttemptsPerStep;
      manualRetry = false;
      if (closed) await closeStep();
      if (interrupt?.aborted && !waitingFor(state) && params.interactive && state.budget.stepsUsed < state.budget.maxTurns) {
        state.pending = { kind: "paused", code: "interrupted_at_boundary" };
        await store.save();
      }
      if (!waitingFor(state)) yield { type: "step", state };
    }
  } catch (error) {
    if (error instanceof RunSignalled || params.shutdown?.aborted) {
      const signal = String(params.shutdown?.reason ?? String(error));
      const code = { SIGINT: 130, SIGTERM: 143, SIGHUP: 129 }[signal] ?? 130;
      await finish("signal", code, signal);
      return;
    }
    await finish("fatal", 1, String(error));
    throw error;
  }
}

type StepContext = {
  call(site: CallSite, agent: AgentRoleName, task: string, schema?: unknown, recoveryTask?: string): Promise<string | undefined>;
  record(entry: Omit<AgentOutput, "index" | "outputPath">, questionId?: number): Promise<LedgerEntry>;
  ask(text: string, source: Question["source"]): Promise<LedgerEntry>;
  hydrateResults(): Promise<void>;
};

class InvalidDispatchError extends Error {}

function isUserInterruption(error: unknown): boolean {
  return error instanceof AttemptAborted || error instanceof AgentInterruptedError && error.reason === "aborted";
}

function failureCode(error: unknown): string {
  if (error instanceof AttemptAborted) return "attempt_aborted";
  if (error instanceof AgentInterruptedError) return "interrupted";
  return "backend-transient";
}

async function executeHandoff(
  params: RunOrchestrationParams, context: StepContext, dispatch: Dispatch,
  outputs: AgentOutput[], latest: JudgeDecisionRecord | undefined,
  addDecision: (record: JudgeDecisionRecord | undefined) => Promise<void>
): Promise<boolean> {
  const agent = dispatch.nextAgent as AgentRoleName;
  const targetName = toAgentName(agent);
  await params.log.appendTrace({ agent: "Supervisor Agent", phase: "handoff", status: "started", summary: `Supervisor selected ${targetName}.`, fromAgent: "Supervisor Agent", toAgent: targetName, input: dispatch.task });

  let output: string | undefined;
  let status: AgentOutputStatus = "completed";
  let summary = `${targetName} returned output to Supervisor.`;
  let kind: AgentOutputKind = "agent_output";
  try {
    output = await context.call("agent", agent, buildAgentTask(params, agent, dispatch.task, outputs, latest),
      agent === "judge" ? judgeJsonSchema : undefined, dispatch.task);
  } catch (error) {
    if (error instanceof AttemptAborted) throw error;
    const recovered = recoverAgentFailure(targetName, dispatch.task, error);
    ({ output, summary, kind } = recovered);
    status = "failed";
    if (error instanceof BackendTransientError || isUserInterruption(error)) {
      await context.record({ agent: targetName, task: dispatch.task, output, kind, status });
      if (params.interactive) throw error;
      return false;
    }
  }

  const entry = await context.record({ agent: targetName, task: dispatch.task, output, kind, status });
  let judgeRecord: JudgeDecisionRecord | undefined;
  if (agent === "judge" && status === "completed") {
    const settled = await settleJudgeDecision(params, context, dispatch, outputs, output, entry);
    output = settled.output;
    judgeRecord = settled.record;
    await addDecision(judgeRecord);
  }
  await params.log.appendTrace({ agent: targetName, phase: "handoff", status, summary, fromAgent: targetName, toAgent: "Supervisor Agent", input: dispatch.task, output, ...(judgeRecord ? { metadata: judgeDecisionMetadata(judgeRecord) } : {}) });
  return true;
}

/**
 * 列出配置了 `outputSchema` 但会被忽略的角色，用于启动时记警告。
 *
 * Runtime 不采用任何角色自带的 schema：Judge 裁决只按内置决策表校验，judge 的 `outputSchema` 至多是角色 prompt 里的提示。
 */
function ignoredRoleOutputSchemas(roles: RolesConfig): string[] {
  return (["supervisor", "builder", "critic", "judge"] as AgentRoleName[]).filter(
    (agent) => roles[agent].outputSchema
  );
}

/**
 * 取某个角色使用的 backend：测试注入的单一 backend 优先，否则按角色配置或 runtime 默认值查找，找不到就抛错。
 */
function getAgentBackend(params: RunOrchestrationParams, agent: AgentRoleName): AgentBackend {
  if (params.backend) {
    return params.backend;
  }

  const backendName = params.roles[agent].backend ?? params.roles.runtime.backend;
  const backend = params.backends?.[backendName];
  if (!backend) {
    throw new Error(`Backend ${backendName} is not available for ${toAgentName(agent)}.`);
  }
  return backend;
}

/**
 * 生成角色到 backend 名称的映射，只用于启动日志。
 */
function formatAgentBackendMap(params: RunOrchestrationParams): Record<AgentRoleName, string> | string {
  if (params.backend) {
    return params.backend.name;
  }

  return {
    supervisor: params.roles.supervisor.backend ?? params.roles.runtime.backend,
    builder: params.roles.builder.backend ?? params.roles.runtime.backend,
    critic: params.roles.critic.backend ?? params.roles.runtime.backend,
    judge: params.roles.judge.backend ?? params.roles.runtime.backend
  };
}

/**
 * 组装一次 backend 调用的参数。所有 Runtime 发起的调用共用这套参数，只有角色、任务文本和可选的输出 schema 不同。
 */
function buildRunParams(
  params: RunOrchestrationParams,
  agent: AgentRoleName,
  task: string,
  outputSchema?: unknown
): AgentRunParams {
  return {
    agent,
    task,
    goal: params.goal,
    workspace: params.workspace,
    workingDirectory: effectiveWorkingDirectory(params),
    roles: params.roles,
    log: params.log,
    maxTurns: params.maxTurns,
    timeoutMs: params.timeoutMs,
    ...(outputSchema === undefined ? {} : { outputSchema })
  };
}

/**
 * 在 `runtime.requireUpstreamOutput` 开启时检查 Critic / Judge 派发是否有上游产出，缺失时返回拒绝反馈。
 *
 * 只有 `status === "completed"` 的产出才算有效上游：被阻塞或被中断的 Builder 没有可评审的内容，
 * 让它通过前置校验只会让 Critic 去评审一段阻塞说明。没有上游产出的评审只能凭空编造结果，
 * 所以 Runtime 直接拒绝，不浪费一轮评审。
 */
function validateDispatchPrerequisites(
  params: RunOrchestrationParams,
  dispatch: Dispatch,
  outputs: AgentOutput[]
): string | undefined {
  if (!params.roles.runtime.requireUpstreamOutput) {
    return undefined;
  }

  const hasAgent = (name: string) =>
    outputs.some(
      (entry) => entry.agent === name && entry.status === "completed" && hasOutputText(entry)
    );

  if (dispatch.nextAgent === "critic" && !hasAgent("Builder Agent")) {
    return buildMissingUpstreamFeedback("critic");
  }

  if (dispatch.nextAgent === "judge" && !hasAgent("Builder Agent") && !hasAgent("Critic Agent")) {
    return buildMissingUpstreamFeedback("judge");
  }

  return undefined;
}

/**
 * 校验 Judge 的裁决，必要时在同一会话内重试一次，再不合规就升级给 Human。
 *
 * Judge 是唯一需要机器校验输出的角色：解析一次，结果同时用于日志和下一轮调度 prompt。
 * 返回值里 `record` 是 Judge 的合规裁决；`humanRecord` 是 Human 代裁的结果，单独返回，不会被记成 Judge 输出。
 */
async function settleJudgeDecision(
  params: RunOrchestrationParams,
  context: StepContext,
  dispatch: Dispatch,
  outputs: AgentOutput[],
  firstOutput: string | undefined,
  firstEntry: AgentOutput
): Promise<{
  output: string | undefined;
  record: JudgeDecisionRecord | undefined;
}> {
  const firstCheck = checkJudgeOutput(firstOutput);
  if (firstCheck.record) {
    return { output: firstOutput, record: { ...firstCheck.record, outputIndex: firstEntry.index } };
  }

  await recordJudgeProtocolFailure(params, context, dispatch, firstOutput, firstCheck.error);

  const retryTask = buildJudgeRetryTask(firstOutput, firstCheck.error);
  let retryOutput: string | undefined;
  let retryKind: AgentOutputKind = "judge_retry";
  try {
    retryOutput = await context.call("judge_retry", "judge", retryTask, judgeJsonSchema, dispatch.task);
  } catch (error) {
    if (error instanceof RunSignalled || error instanceof AttemptAborted) throw error;
    if (isUserInterruption(error)) {
      await context.record({
        agent: toAgentName("judge"), task: retryTask, output: String(error), kind: "interrupted", status: "failed"
      });
      throw error;
    }
    retryOutput = String(error);
    retryKind = "runtime_block";
    if (error instanceof PermissionBlockedError || error instanceof AgentInterruptedError) {
      const recovered = recoverAgentFailure(toAgentName("judge"), retryTask, error);
      retryOutput = recovered.output;
      retryKind = recovered.kind;
    }
  }

  const retryEntry = await context.record({
    agent: toAgentName("judge"),
    task: retryTask,
    output: retryOutput,
    kind: retryKind,
    status: retryKind === "judge_retry" ? "completed" : "failed"
  });

  const retryCheck = checkJudgeOutput(retryOutput);
  if (retryCheck.record) {
    return { output: retryOutput, record: { ...retryCheck.record, outputIndex: retryEntry.index } };
  }

  await recordJudgeProtocolFailure(params, context, dispatch, retryOutput, retryCheck.error);

  await context.hydrateResults();
  const question = buildJudgeEscalationQuestion(retryOutput, retryCheck.error, outputs);
  await context.ask(question, "judge");
  return { output: retryOutput, record: undefined };
}

/**
 * 把 Human 的回答转换成代替 Judge 的裁决记录；无法识别时返回 undefined。
 *
 * 自动作答（AUTO-PASS）永远不会变成 SATISFIED，避免无人值守的运行默认让结果通过。
 */
function resolveHumanJudgeRecord(answer: string | undefined): JudgeDecisionRecord | undefined {
  const text = answer ?? "";
  const decision = parseHumanJudgeDecision(text);
  if (!decision || (decision === "SATISFIED" && /^\s*AUTO-PASS/i.test(text))) {
    return undefined;
  }
  return buildHumanJudgeRecord(decision, buildHumanJudgeFields(decision));
}

/**
 * 解析并校验一次 Judge 输出：必须是单个 JSON 对象，且满足所选裁决在决策表中的必填字段。
 * 合规时返回裁决记录，否则返回可回填给 Judge 的错误说明。
 */
function checkJudgeOutput(output: string | undefined): JudgeCheckResult {
  const structured = parseStructuredJson(jsonObjectSchema, output);
  if (!structured.ok) {
    return {
      record: undefined,
      error: structured.sawJson
        ? `Judge output was JSON that does not satisfy the required protocol: ${structured.error}`
        : `Judge output is not a single JSON object: ${structured.error}`
    };
  }

  const check = checkJudgeStructuredPayload(structured.data);
  if (!check.passed || !check.decision || !check.value) {
    return { record: undefined, error: formatJudgeValidationFailure(check) };
  }

  return { record: { decision: check.decision, fields: check.value }, error: "" };
}

/**
 * 记录一次 Judge 协议失败：写入日志，并把 Runtime 反馈追加到历史，让 Supervisor 知道这次裁决未被采纳。
 */
async function recordJudgeProtocolFailure(
  params: RunOrchestrationParams,
  context: StepContext,
  dispatch: Dispatch,
  output: string | undefined,
  protocolError: string
): Promise<void> {
  const feedback = buildJudgeProtocolFailureFeedback(protocolError);
  await params.log.appendTrace({ agent: "Runtime", phase: "error", status: "failed", summary: feedback, input: dispatch.task, output });
  await context.record({
    agent: "Runtime",
    task: dispatch.task,
    output: feedback,
    kind: "runtime_block",
    status: "failed"
  });
}

/**
 * 从裁决记录中只取该裁决的必填字段，生成写入日志的 metadata。
 */
function judgeDecisionMetadata(record: JudgeDecisionRecord): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const { key } of judgeDecisionFields(record.decision)) {
    fields[key] = record.fields[key];
  }
  return { judgeDecision: record.decision, judgeFields: fields };
}

/**
 * 向 Supervisor 请求下一步调度，最多尝试两次。
 *
 * 先按 JSON 协议解析；整段都是 JSON 却不合规时直接视为失败，不再从中读取 NEXT_AGENT 行，
 * 避免误读 task 里引用的文本。只有散文输出才回退到旧的行格式。两次都失败则抛错，整轮运行失败。
 */
async function requestDispatch(
  params: RunOrchestrationParams,
  context: StepContext,
  outputs: AgentOutput[],
  step: number,
  latestJudgeDecision: JudgeDecisionRecord | undefined,
  canRetry: () => boolean
): Promise<Dispatch> {
  let task = buildDispatchTask(params, outputs, step, latestJudgeDecision);
  let lastOutput = "";

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    if (attempt > 1 && !canRetry()) break;
    const dispatchText = await context.call("dispatch", "supervisor", task, dispatchJsonSchema);
    lastOutput = dispatchText ?? "";

    const structured = parseStructuredJson(dispatchOutputSchema, dispatchText);
    if (structured.ok) {
      return structured.data;
    }
    const dispatch = structured.wholeJson ? undefined : parseDispatch(dispatchText);
    if (dispatch) {
      return dispatch;
    }

    await params.log.appendTrace({ agent: "Supervisor Agent", phase: "error", status: "failed", summary: "Supervisor dispatch output did not match the required protocol.", output: dispatchText });
    task = buildDispatchRetryTask(lastOutput, structured.error, !structured.sawJson);
  }

  throw new InvalidDispatchError(`Supervisor returned invalid dispatch format after retry. Output: ${lastOutput}`);
}

// NEXT_AGENT 必须独占一行，散文或回显的协议模板（如 `NEXT_AGENT: builder | critic | ...`）都不会匹配；有多行时取最后一行。
const legacyAgentLinePattern = /^[ \t]*NEXT_AGENT[ \t]*:[ \t]*(builder|critic|judge|human|done)[ \t]*$/gim;
// TASK 必须出现在选中的 NEXT_AGENT 行之后的第一个非空行。
const legacyTaskPattern = /^\s*TASK[ \t]*:([\s\S]*)$/i;

/**
 * 按旧的 `NEXT_AGENT:` / `TASK:` 行格式解析调度，只作 JSON 解析失败后的兜底；解析不出时返回 undefined。
 */
function parseDispatch(value: string | undefined): Dispatch | undefined {
  const text = stripCodeFence(value ?? "");
  const agentLine = [...text.matchAll(legacyAgentLinePattern)].at(-1);
  if (!agentLine) {
    return undefined;
  }

  const rest = text.slice(agentLine.index + agentLine[0].length);
  const task = rest.match(legacyTaskPattern)?.[1]?.trim();
  if (!task) {
    return undefined;
  }

  return { nextAgent: agentLine[1].toLowerCase() as Dispatch["nextAgent"], task };
}

/**
 * 把裁决校验结果整理成一句错误说明：缺 decision 时列出可选值，否则分别列出缺失、为空和非法的字段。
 */
function formatJudgeValidationFailure(validation: JudgeValidation): string {
  if (!validation.decision) {
    const decisions = judgeDecisionSpecArrays.map((spec) => spec.decision).join(", ");
    return `Missing decision: expected one of ${decisions}. ${validation.missing.join("; ")}`;
  }

  const parts: string[] = [];
  if (validation.missing.length > 0) {
    parts.push(`Missing fields: ${validation.missing.join(", ")}.`);
  }
  if (validation.empty.length > 0) {
    parts.push(`Empty fields: ${validation.empty.join(", ")}.`);
  }
  if (validation.invalid.length > 0) {
    parts.push(`Invalid fields: ${validation.invalid.join("; ")}.`);
  }
  return parts.join(" ");
}

/**
 * 把可恢复的 backend 错误转换成写入历史的产出，让控制权回到 Supervisor；不可恢复的错误原样抛出，结束运行。
 *
 * 可恢复的有两类：超时或轮数上限导致的中断（AGENT_INTERRUPTED），以及权限、沙箱阻塞（PERMISSION_BLOCKED）。
 * 两者在账本里以不同 `kind` 区分，下游不必再读 output 文本判断。
 */
function recoverAgentFailure(
  agentName: string,
  task: string,
  error: unknown
): { output: string; summary: string; kind: Extract<AgentOutputKind, "blocked" | "interrupted" | "runtime_block"> } {
  if (error instanceof AgentInterruptedError) {
    return {
      output: buildAgentInterruptedOutput(agentName, task, error.reason, error.limit),
      summary: `${agentName} was interrupted (${error.reason}) and returned control to Supervisor.`,
      kind: "interrupted"
    };
  }
  if (isPermissionBlockedError(error)) {
    return {
      output: buildPermissionBlockedOutput(agentName, task, error),
      summary: `${agentName} was blocked by permissions and returned control to Supervisor.`,
      kind: "blocked"
    };
  }
  if (error instanceof BackendTransientError) {
    return { output: error.message, summary: `${agentName} did not deliver.`, kind: "runtime_block" };
  }
  throw error;
}

/**
 * 判定 backend 调用是否因权限、审批或沙箱被阻塞。
 *
 * 分类在 adapter 的错误归一化处完成，这里只按类型分支，不再匹配错误文本。
 */
function isPermissionBlockedError(error: unknown): boolean {
  return error instanceof PermissionBlockedError;
}

/**
 * 历史条目的唯一出口：分配序号、把全文落盘、写入共享历史。
 *
 * `kind` 只能在这里被赋值，6 处写入点各自传值必然漂移，所以都收敛到这一个函数。
 *
 * 落盘是**尽力而为**，不是运行的硬依赖：磁盘满或权限错误不能终止整次编排，也不能让这一步
 * 从账本里消失（那会让 Supervisor 丢掉一步上下文，序号还会断号）。写入失败时条目照常入账，
 * `outputPath` 留空，清单渲染据此退回全文。
 */
async function recordOutput(
  params: RunOrchestrationParams,
  store: RunStore,
  entry: Omit<AgentOutput, "index" | "outputPath">,
  options: { attemptId?: number; questionId?: number } = {}
): Promise<LedgerEntry> {
  const { state } = store;
  const index = (state.ledger.at(-1)?.index ?? 0) + 1;
  const metadata = {
    step: state.cursor.step, attemptId: options.attemptId ?? state.budget.calls.attempted,
    questionId: options.questionId, outputHash: outputDigest(entry.output),
    hasOutputText: Boolean(entry.output?.trim())
  };
  let outputPath: string | undefined;
  try {
    outputPath = await params.log.writeAgentOutput({ index, ...entry, state: metadata });
  } catch (error) {
    outputPath = undefined;
    await reportOutputWriteFailure(params, index, entry.agent, error);
  }

  const record: LedgerEntry = {
    index, ...entry, ...metadata, outputPath, summary: summarizeOutputForManifest({ index, ...entry }),
    ...(outputPath ? {} : { bodySource: "inline" as const })
  };
  state.ledger.push(record);
  await store.save({ type: "output_committed", entry: record });
  return record;
}

/**
 * 落盘失败只告警，不改变控制流。
 *
 * 告警本身也走日志系统，磁盘不可用时同样会失败，所以再包一层：告警是尽力而为，
 * 不能让"记录告警失败"成为新的崩溃点。
 */
async function reportOutputWriteFailure(
  params: RunOrchestrationParams,
  index: number,
  agent: string,
  error: unknown
): Promise<void> {
  const message = error instanceof Error ? error.message : String(error);
  try {
    await params.log.appendEvent("Agent Output Write Failed", { index, agent, error: message });
    await params.log.appendTrace({
      agent: "Runtime",
      phase: "error",
      status: "failed",
      summary: `Could not persist output ${index} for ${agent}; the entry stays in history and manifest rendering falls back to full text.`,
      output: message
    });
  } catch {
    // 日志系统本身不可用：已经无处可写，继续运行比在这里崩溃更安全。
  }
}
