import { toAgentName } from "../backend/agent-name.js";
import type { AgentBackend, AgentRoleName, AgentRunParams } from "../backend/types.js";
import type { RolesConfig } from "../types.js";
import {
  checkJudgeStructuredPayload,
  dispatchJsonSchema,
  dispatchOutputSchema,
  formatSchemaIssues,
  judgeBaseSchema,
  judgeDecisionFields,
  judgeDecisionSpecArrays,
  judgeMirrorProblems,
  mergeJudgeSchema,
  parseStructuredJson,
  validateAgainstJsonSchema,
  type JudgeDecision,
  type JudgeValidation
} from "./protocols.js";
import {
  buildAgentTask,
  buildDispatchRetryTask,
  buildDispatchTask,
  buildForcedFinalTask,
  buildJudgeEscalationQuestion,
  buildJudgeRetryTask
} from "./prompts.js";
import {
  effectiveWorkingDirectory,
  type AgentOutput,
  type JudgeDecisionRecord,
  type RunOrchestrationParams
} from "./types.js";

export type { RunOrchestrationParams } from "./types.js";

type DispatchAgent = AgentRoleName | "human" | "done";

type Dispatch = {
  nextAgent: DispatchAgent;
  task: string;
};

type JudgeCheckResult = {
  record: JudgeDecisionRecord | undefined;
  error: string;
};

export async function runOrchestration(params: RunOrchestrationParams): Promise<string | undefined> {
  const outputs: AgentOutput[] = [];
  const maxTurns = params.maxTurns ?? params.roles.runtime.maxTurns;
  let latestJudgeDecision: JudgeDecisionRecord | undefined;

  await params.log.appendTrace({ agent: "Supervisor Agent", phase: "input", status: "started", summary: "Runtime started backend-agnostic Supervisor loop.", input: { goal: params.goal, workspace: params.workspace, workingDirectory: effectiveWorkingDirectory(params), backends: formatAgentBackendMap(params) } });

  const ignoredSchemaRoles = ignoredRoleOutputSchemas(params.roles);
  if (ignoredSchemaRoles.length > 0) {
    await params.log.appendTrace({ agent: "Runtime", phase: "input", status: "started", summary: `Ignored outputSchema for ${ignoredSchemaRoles.join(", ")}: only the Judge verdict is machine-checked.`, metadata: { ignoredOutputSchemaRoles: ignoredSchemaRoles } });
  }

  for (let step = 1; step <= maxTurns; step += 1) {
    const dispatch = await requestDispatch(params, outputs, step, latestJudgeDecision);

    if (dispatch.nextAgent === "done") {
      const finalResult = dispatch.task;
      await params.log.appendTrace({ agent: "Supervisor Agent", phase: "output", status: "completed", summary: "Supervisor Agent completed the run.", output: finalResult });
      await params.log.writeResult(finalResult ?? "");
      return finalResult;
    }

    if (dispatch.nextAgent === "human") {
      const answer = await params.askHuman(dispatch.task);
      outputs.push({
        agent: "Human",
        task: dispatch.task,
        output: answer
      });
      continue;
    }

    const missingUpstream = validateDispatchPrerequisites(params, dispatch, outputs);
    if (missingUpstream) {
      await params.log.appendTrace({ agent: "Runtime", phase: "error", status: "failed", summary: missingUpstream, input: dispatch.task });
      outputs.push({
        agent: "Runtime",
        task: dispatch.task,
        output: missingUpstream
      });
      continue;
    }

    const targetName = toAgentName(dispatch.nextAgent);
    await params.log.appendTrace({ agent: "Supervisor Agent", phase: "handoff", status: "started", summary: `Supervisor selected ${targetName}.`, fromAgent: "Supervisor Agent", toAgent: targetName, input: dispatch.task });

    let output: string | undefined;
    let handoffStatus: "completed" | "failed" = "completed";
    let handoffSummary = `${targetName} returned output to Supervisor.`;
    const backend = getAgentBackend(params, dispatch.nextAgent);
    try {
      output = await backend.runAgent(
        buildRunParams(
          params,
          dispatch.nextAgent,
          buildAgentTask(params, dispatch.nextAgent, dispatch.task, outputs),
          effectiveAgentOutputSchema(params, dispatch.nextAgent)
        )
      );
    } catch (error) {
      if (!isPermissionBlockedError(error)) {
        throw error;
      }
      output = formatPermissionBlockedOutput(targetName, dispatch.task, error);
      handoffStatus = "failed";
      handoffSummary = `${targetName} was blocked by permissions and returned control to Supervisor.`;
    }

    outputs.push({
      agent: targetName,
      task: dispatch.task,
      output
    });

    let judgeRecord: JudgeDecisionRecord | undefined;
    if (dispatch.nextAgent === "judge" && handoffStatus === "completed") {
      const settled = await settleJudgeDecision(params, dispatch, outputs, output);
      output = settled.output;
      judgeRecord = settled.record;
      if (judgeRecord) {
        latestJudgeDecision = judgeRecord;
      } else if (settled.humanRecord) {
        latestJudgeDecision = settled.humanRecord;
      }
    }

    await params.log.appendTrace({ agent: targetName, phase: "handoff", status: handoffStatus, summary: handoffSummary, fromAgent: targetName, toAgent: "Supervisor Agent", input: dispatch.task, output, ...(judgeRecord ? { metadata: judgeDecisionMetadata(judgeRecord) } : {}) });
  }

  const supervisorBackend = getAgentBackend(params, "supervisor");
  const forcedFinal = await supervisorBackend.runAgent(
    buildRunParams(params, "supervisor", buildForcedFinalTask(outputs))
  );

  await params.log.appendTrace({ agent: "Supervisor Agent", phase: "output", status: "completed", summary: "Supervisor Agent returned a forced final summary after budget exhaustion.", output: forcedFinal });
  await params.log.writeResult(forcedFinal ?? "");
  return forcedFinal;
}

function ignoredRoleOutputSchemas(roles: RolesConfig): string[] {
  return (["supervisor", "builder", "critic"] as AgentRoleName[]).filter((agent) => roles[agent].outputSchema);
}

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

// Every Runtime-initiated agent call shares the same envelope; only the agent, the task
// text and the optional output schema differ.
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

// A Critic/Judge dispatch without its upstream agent output can only be answered from
// invented results, so the Runtime rejects it instead of burning a review turn.
function validateDispatchPrerequisites(
  params: RunOrchestrationParams,
  dispatch: Dispatch,
  outputs: AgentOutput[]
): string | undefined {
  if (!params.roles.runtime.requireUpstreamOutput) {
    return undefined;
  }

  const hasAgent = (name: string) =>
    outputs.some((entry) => entry.agent === name && (entry.output ?? "").trim().length > 0);

  if (dispatch.nextAgent === "critic" && !hasAgent("Builder Agent")) {
    return "Runtime blocked the Critic dispatch because no Builder Agent output exists in this run yet: there is no version, ENTRY_COMMAND, or artifact to review. Dispatch builder first and do not invent upstream agent output in the task.";
  }

  if (dispatch.nextAgent === "judge" && !hasAgent("Builder Agent") && !hasAgent("Critic Agent")) {
    return "Runtime blocked the Judge dispatch because neither Builder Agent nor Critic Agent has produced output in this run yet: there is nothing to judge. Dispatch builder first and do not invent upstream agent output in the task.";
  }

  return undefined;
}

// The Judge is the only role whose output is machine-checked: parse once, then reuse
// the parsed decision for the schema check, the log, and the next
// dispatch prompt. A non-compliant verdict is re-requested once and then escalated.
async function settleJudgeDecision(
  params: RunOrchestrationParams,
  dispatch: Dispatch,
  outputs: AgentOutput[],
  firstOutput: string | undefined
): Promise<{
  output: string | undefined;
  record: JudgeDecisionRecord | undefined;
  humanRecord?: JudgeDecisionRecord;
}> {
  const schema = mergeJudgeSchema(params.roles.judge.outputSchema).schema;
  const firstCheck = checkJudgeOutput(firstOutput, schema);
  if (firstCheck.record) {
    return { output: firstOutput, record: firstCheck.record };
  }

  await recordJudgeProtocolFailure(params, dispatch, outputs, firstOutput, firstCheck.error);

  const retryTask = buildJudgeRetryTask(firstOutput, firstCheck.error, schema);
  let retryOutput: string | undefined;
  try {
    retryOutput = await getAgentBackend(params, "judge").runAgent(
      buildRunParams(params, "judge", retryTask, schema)
    );
  } catch (error) {
    if (!isPermissionBlockedError(error)) {
      throw error;
    }
    retryOutput = formatPermissionBlockedOutput(toAgentName("judge"), retryTask, error);
  }

  outputs.push({
    agent: toAgentName("judge"),
    task: retryTask,
    output: retryOutput
  });

  const retryCheck = checkJudgeOutput(retryOutput, schema);
  if (retryCheck.record) {
    return { output: retryOutput, record: retryCheck.record };
  }

  await recordJudgeProtocolFailure(params, dispatch, outputs, retryOutput, retryCheck.error);

  const question = buildJudgeEscalationQuestion(retryOutput, retryCheck.error, outputs);
  const answer = await params.askHuman(question);
  outputs.push({
    agent: "Human",
    task: question,
    output: answer
  });

  return { output: retryOutput, record: undefined, humanRecord: buildHumanJudgeRecord(answer) };
}

// The Human's pick stands in for the missing Judge verdict. It is kept apart from `record`
// so it is never logged as a Judge output. An auto-passed answer can
// never become SATISFIED, so unattended runs cannot approve a result by default.
function buildHumanJudgeRecord(answer: string | undefined): JudgeDecisionRecord | undefined {
  const text = answer ?? "";
  const decision = parseHumanJudgeDecision(text);
  if (!decision || (decision === "SATISFIED" && /^\s*AUTO-PASS/i.test(text))) {
    return undefined;
  }

  const reason = "Human decided after the Judge returned a non-compliant verdict twice.";
  const fields: Record<string, unknown> =
    decision === "SATISFIED"
      ? { reason }
      : decision === "NOT_SATISFIED"
        ? {
            reason,
            modificationDirection: "The Human judged the goal as not met; see the Human answer in the history.",
            instructionToSupervisor: "Continue iterating: dispatch Builder or Critic to close the gap the Human saw."
          }
        : {
            reason,
            question: "The Human could not decide from the result summary.",
            options: ["Ask the Human a follow-up question with a more specific result summary."],
            defaultIfBlank: "Ask the Human a follow-up question.",
            instructionToSupervisor: "Dispatch human with a follow-up question that includes the missing evidence."
          };
  return { decision, fields, source: "human" };
}

// NOT_SATISFIED contains "SATISFIED", so the longer names are matched first.
function parseHumanJudgeDecision(answer: string): JudgeDecision | undefined {
  const upper = answer.toUpperCase();
  if (/NOT[_ ]SATISFIED/.test(upper)) {
    return "NOT_SATISFIED";
  }
  if (/NEED[_ ]HUMAN/.test(upper)) {
    return "NEED_HUMAN";
  }
  if (/\bSATISFIED\b/.test(upper)) {
    return "SATISFIED";
  }
  const numbered = answer.match(/^\s*(?:AUTO-PASS\s*:\s*)?([123])\b/i);
  if (numbered) {
    return (["SATISFIED", "NOT_SATISFIED", "NEED_HUMAN"] as const)[Number(numbered[1]) - 1];
  }
  return undefined;
}

function checkJudgeOutput(output: string | undefined, schema: Record<string, unknown>): JudgeCheckResult {
  const structured = parseStructuredJson(judgeBaseSchema, output);
  if (!structured.ok) {
    return {
      record: undefined,
      error: structured.sawJson
        ? `Judge output was JSON that does not satisfy the required protocol: ${structured.error}`
        : `Judge output is not a single JSON object: ${structured.error}`
    };
  }

  const value = structured.data as Record<string, unknown>;
  const check = checkJudgeStructuredPayload(structured.data);
  if (!check.passed || !check.decision) {
    return { record: undefined, error: formatJudgeValidationFailure(check) };
  }

  const issues = validateAgainstJsonSchema(schema, value);
  if (issues.length > 0) {
    return {
      record: undefined,
      error: `Judge output did not match the judge outputSchema. ${formatSchemaIssues(issues)}`
    };
  }

  const contradictions = judgeMirrorProblems(value, schema);
  if (contradictions.length > 0) {
    return {
      record: undefined,
      error: `Judge output contradicts itself. ${contradictions.join("; ")}`
    };
  }

  return { record: { decision: check.decision, fields: value }, error: "" };
}

async function recordJudgeProtocolFailure(
  params: RunOrchestrationParams,
  dispatch: Dispatch,
  outputs: AgentOutput[],
  output: string | undefined,
  protocolError: string
): Promise<void> {
  const feedback = `Runtime blocked Judge approval because Judge output did not satisfy the required protocol. ${protocolError}`;
  await params.log.appendTrace({ agent: "Runtime", phase: "error", status: "failed", summary: feedback, input: dispatch.task, output });
  outputs.push({
    agent: "Runtime",
    task: dispatch.task,
    output: feedback
  });
}

function judgeDecisionMetadata(record: JudgeDecisionRecord): Record<string, unknown> {
  const fields: Record<string, unknown> = {};
  for (const { key } of judgeDecisionFields(record.decision)) {
    fields[key] = record.fields[key];
  }
  return { judgeDecision: record.decision, judgeFields: fields };
}

async function requestDispatch(
  params: RunOrchestrationParams,
  outputs: AgentOutput[],
  step: number,
  latestJudgeDecision: JudgeDecisionRecord | undefined
): Promise<Dispatch> {
  let task = buildDispatchTask(params, outputs, step, latestJudgeDecision);
  let lastOutput = "";
  let lastError = "";

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const backend = getAgentBackend(params, "supervisor");
    const dispatchText = await backend.runAgent(buildRunParams(params, "supervisor", task, dispatchJsonSchema));
    lastOutput = dispatchText ?? "";

    const structured = parseStructuredJson(dispatchOutputSchema, dispatchText);
    if (structured.ok) {
      return structured.data;
    }
    lastError = structured.error;

    const dispatch = parseDispatch(dispatchText);
    if (dispatch) {
      return dispatch;
    }
    lastError = structured.sawJson
      ? structured.error
      : `${structured.error}; the legacy NEXT_AGENT/TASK line format was also invalid`;

    await params.log.appendTrace({ agent: "Supervisor Agent", phase: "error", status: "failed", summary: "Supervisor dispatch output did not match the required protocol.", output: dispatchText });
    task = buildDispatchRetryTask(lastOutput, lastError);
  }

  throw new Error(`Supervisor returned invalid dispatch format after retry. Output: ${lastOutput}`);
}

function effectiveAgentOutputSchema(
  params: RunOrchestrationParams,
  agent: AgentRoleName
): unknown | undefined {
  if (agent !== "judge") {
    return undefined;
  }
  return mergeJudgeSchema(params.roles.judge.outputSchema).schema;
}

function parseDispatch(value: string | undefined): Dispatch | undefined {
  const text = value ?? "";
  const agentMatch = text.match(/NEXT_AGENT\s*:\s*(builder|critic|judge|human|done)/i);
  const taskMatch = text.match(/TASK\s*:\s*([\s\S]*)/i);
  if (!agentMatch || !taskMatch) {
    return undefined;
  }

  return {
    nextAgent: agentMatch[1].toLowerCase() as DispatchAgent,
    task: taskMatch?.[1]?.trim() || text.trim()
  };
}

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
  return parts.join(" ");
}

function isPermissionBlockedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b(permission|approval|denied|not allowed|disallowed|forbidden|sandbox|read-only|readonly|operation not permitted|eacces|eperm)\b/i.test(
    message
  );
}

function formatPermissionBlockedOutput(agentName: string, task: string, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return `PERMISSION_BLOCKED
Agent: ${agentName}
Task:
${task}

Reason:
${message}

Required handoff:
Return control to Supervisor. Supervisor must ask the human to approve, deny, or modify the blocked action before retrying.`;
}
