import type { AgentBackend, AgentRoleName } from "../backend/types.js";
import type { SessionLog } from "../logging/session-log.js";
import type { AskHuman } from "../tools/ask-human.js";
import type { BackendName, RolesConfig } from "../types.js";
import {
  checkJudgeStructuredPayload,
  dispatchJsonSchema,
  dispatchOutputSchema,
  dispatchProtocolInstruction,
  formatSchemaIssues,
  judgeBaseSchema,
  judgeDecisionFields,
  judgeDecisionSpecs,
  judgeMirrorProblems,
  judgeProtocolInstructionFor,
  mergeJudgeSchema,
  parseStructuredJson,
  validateAgainstJsonSchema,
  type JudgeDecision,
  type JudgeValidation
} from "./protocols.js";

type DispatchAgent = AgentRoleName | "human" | "done";

type Dispatch = {
  nextAgent: DispatchAgent;
  task: string;
};

type AgentOutput = {
  agent: string;
  task: string;
  output: string | undefined;
};

type JudgeDecisionRecord = {
  decision: JudgeDecision;
  fields: Record<string, unknown>;
  // Set when the Human chose the verdict because the Judge never produced a valid one.
  source?: "human";
};

type JudgeCheckResult = {
  record: JudgeDecisionRecord | undefined;
  error: string;
};

export type RunOrchestrationParams = {
  backend?: AgentBackend;
  backends?: Partial<Record<BackendName, AgentBackend>>;
  backendOverride?: BackendName;
  goal: string;
  workspace: string;
  workingDirectory?: string;
  roles: RolesConfig;
  log: SessionLog;
  askHuman: AskHuman;
  maxTurns?: number;
  timeoutMs?: number;
  autoPassHuman?: boolean;
};

export async function runOrchestration(params: RunOrchestrationParams): Promise<string | undefined> {
  const outputs: AgentOutput[] = [];
  const maxTurns = params.maxTurns ?? params.roles.runtime.maxTurns;
  let latestJudgeDecision: JudgeDecisionRecord | undefined;

  await params.log.appendTrace({
    agent: "Supervisor Agent",
    phase: "input",
    status: "started",
    summary: "Runtime started backend-agnostic Supervisor loop.",
    input: {
      goal: params.goal,
      workspace: params.workspace,
      workingDirectory: effectiveWorkingDirectory(params),
      backends: formatAgentBackendMap(params)
    }
  });

  const ignoredSchemaRoles = ignoredRoleOutputSchemas(params.roles);
  if (ignoredSchemaRoles.length > 0) {
    await params.log.appendTrace({
      agent: "Runtime",
      phase: "input",
      status: "started",
      summary: `Ignored outputSchema for ${ignoredSchemaRoles.join(", ")}: only the Judge verdict is machine-checked.`,
      metadata: { ignoredOutputSchemaRoles: ignoredSchemaRoles }
    });
  }

  for (let step = 1; step <= maxTurns; step += 1) {
    const dispatch = await requestDispatch(params, outputs, step, latestJudgeDecision);

    if (dispatch.nextAgent === "done") {
      const finalResult = dispatch.task;
      await params.log.appendTrace({
        agent: "Supervisor Agent",
        phase: "output",
        status: "completed",
        summary: "Supervisor Agent completed the run.",
        output: finalResult
      });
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
      await params.log.appendTrace({
        agent: "Runtime",
        phase: "error",
        status: "failed",
        summary: missingUpstream,
        input: dispatch.task
      });
      outputs.push({
        agent: "Runtime",
        task: dispatch.task,
        output: missingUpstream
      });
      continue;
    }

    const targetName = toAgentName(dispatch.nextAgent);
    await params.log.appendTrace({
      agent: "Supervisor Agent",
      phase: "handoff",
      status: "started",
      summary: `Supervisor selected ${targetName}.`,
      fromAgent: "Supervisor Agent",
      toAgent: targetName,
      input: dispatch.task
    });

    let output: string | undefined;
    let handoffStatus: "completed" | "failed" = "completed";
    let handoffSummary = `${targetName} returned output to Supervisor.`;
    const backend = getAgentBackend(params, dispatch.nextAgent);
    try {
      output = await backend.runAgent({
        agent: dispatch.nextAgent,
        task: buildAgentTask(params, dispatch.nextAgent, dispatch.task, outputs),
        taskInstruction: dispatch.task,
        goal: params.goal,
        workspace: params.workspace,
        workingDirectory: effectiveWorkingDirectory(params),
        roles: params.roles,
        log: params.log,
        maxTurns: params.maxTurns,
        timeoutMs: params.timeoutMs,
        outputSchema: effectiveAgentOutputSchema(params, dispatch.nextAgent)
      });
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

    const runtimeFeedback = validateMetricEvidenceClaim(dispatch, judgeRecord, output);
    if (runtimeFeedback) {
      await params.log.appendTrace({
        agent: "Runtime",
        phase: "error",
        status: "failed",
        summary: runtimeFeedback,
        input: dispatch.task,
        output
      });
      outputs.push({
        agent: "Runtime",
        task: dispatch.task,
        output: runtimeFeedback
      });
    }

    await params.log.appendTrace({
      agent: targetName,
      phase: "handoff",
      status: handoffStatus,
      summary: handoffSummary,
      fromAgent: targetName,
      toAgent: "Supervisor Agent",
      input: dispatch.task,
      output,
      ...(judgeRecord ? { metadata: judgeDecisionMetadata(judgeRecord) } : {})
    });
  }

  const supervisorBackend = getAgentBackend(params, "supervisor");
  const forcedFinal = await supervisorBackend.runAgent({
    agent: "supervisor",
    task: buildForcedFinalTask(outputs),
    taskInstruction: buildForcedFinalTask(outputs),
    goal: params.goal,
    workspace: params.workspace,
    workingDirectory: effectiveWorkingDirectory(params),
    roles: params.roles,
    log: params.log,
    maxTurns: params.maxTurns,
    timeoutMs: params.timeoutMs
  });

  await params.log.appendTrace({
    agent: "Supervisor Agent",
    phase: "output",
    status: "completed",
    summary: "Supervisor Agent returned a forced final summary after budget exhaustion.",
    output: forcedFinal
  });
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

  const backendName = params.backendOverride ?? params.roles[agent].backend ?? params.roles.runtime.backend;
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
    supervisor: params.backendOverride ?? params.roles.supervisor.backend ?? params.roles.runtime.backend,
    builder: params.backendOverride ?? params.roles.builder.backend ?? params.roles.runtime.backend,
    critic: params.backendOverride ?? params.roles.critic.backend ?? params.roles.runtime.backend,
    judge: params.backendOverride ?? params.roles.judge.backend ?? params.roles.runtime.backend
  };
}

function effectiveWorkingDirectory(params: Pick<RunOrchestrationParams, "workingDirectory" | "workspace">): string {
  return params.workingDirectory ?? params.workspace;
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
// the parsed decision for the schema check, the evidence gate, the log, and the next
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
    retryOutput = await getAgentBackend(params, "judge").runAgent({
      agent: "judge",
      task: retryTask,
      taskInstruction: retryTask,
      goal: params.goal,
      workspace: params.workspace,
      workingDirectory: effectiveWorkingDirectory(params),
      roles: params.roles,
      log: params.log,
      maxTurns: params.maxTurns,
      timeoutMs: params.timeoutMs,
      outputSchema: schema
    });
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
// so it is never logged or evidence-checked as a Judge output. An auto-passed answer can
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
  await params.log.appendTrace({
    agent: "Runtime",
    phase: "error",
    status: "failed",
    summary: feedback,
    input: dispatch.task,
    output
  });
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

function formatLatestJudgeDecision(record: JudgeDecisionRecord | undefined): string {
  if (!record) {
    return "";
  }

  const lines = [
    record.source === "human"
      ? `Latest Judge decision: ${record.decision} (chosen by the Human after the Judge's output was non-compliant twice)`
      : `Latest Judge decision: ${record.decision}`
  ];
  for (const { key, label } of judgeDecisionFields(record.decision)) {
    const raw = record.fields[key];
    const value = Array.isArray(raw) ? raw.join(" | ") : String(raw ?? "");
    lines.push(`- ${label}: ${value.replace(/\s+/g, " ").trim().slice(0, 400)}`);
  }
  return lines.join("\n");
}

// Only an accepted SATISFIED verdict is an acceptance claim, so only that verdict is
// policed for offline or estimated evidence. Builder and Critic prose is left alone.
function validateMetricEvidenceClaim(
  dispatch: Dispatch,
  judgeRecord: JudgeDecisionRecord | undefined,
  output: string | undefined
): string | undefined {
  if (dispatch.nextAgent !== "judge" || judgeRecord?.decision !== "SATISFIED") {
    return undefined;
  }

  const text = output ?? "";
  if (
    !claimsMetricTarget(text) ||
    (!usesOfflineOrNoApiEvidence(text) && !usesUncomputedMetricEvidence(text))
  ) {
    return undefined;
  }

  return `VALIDATION_BLOCKED: Runtime rejected non-computed or non-production metric evidence for an acceptance threshold. An overall_metric/F1/eval target such as overall_metric >= 0.9 is valid only when it is actually computed by running the real external API against the full eval set. Analysis, estimates, predictions, expected scores, offline, dry-run, --no-api, local-rule, sampled, or fallback metrics may be reported as diagnostics, but they cannot justify completion, APPROVE, or SATISFIED. Re-dispatch Builder/Critic/Judge to run the real API full-eval command and cite the produced metric artifact/log, or ask the human to approve a reduced/offline acceptance standard.`;
}

function claimsMetricTarget(text: string): boolean {
  return /overall[_ -]?metric|f1|F1|metric\s*[=:>=]|eval(?:uation)?\s*(?:score|metric)?|指标|评测/i.test(text) && /(?:0\.\d+|[1-9]\d(?:\.\d+)?%)/.test(text);
}

function usesOfflineOrNoApiEvidence(text: string): boolean {
  return /--no-api|no api|no-api|dry[- ]?run|offline|离线|不要调用真实\s*API|未调用真实\s*API|不调用真实\s*API|本地规则|local rules?|fallback|降级|sampled?|抽样|部分 eval|partial eval/i.test(
    text
  );
}

function usesUncomputedMetricEvidence(text: string): boolean {
  return /分析(?:认为|估计|判断)?|估算|预估|预测|预计|预期|推测|大概|约(?:为|等于)?|理论上|应(?:该|能|可)|可能(?:达到|为)|expected|estimate[sd]?|estimated|predict(?:ed|ion)?|projected|approximately|around|about|should\s+(?:reach|be|pass)|likely\s+(?:reach|be|pass)/i.test(
    text
  );
}

function buildJudgeRetryTask(
  invalidOutput: string | undefined,
  protocolError: string,
  schema: Record<string, unknown>
): string {
  return `Your previous Judge output did not satisfy the required protocol.

Previous output:
${invalidOutput?.trim() ? invalidOutput.trim() : "(empty)"}

Protocol error: ${protocolError}

${judgeProtocolInstructionFor(schema)}`;
}

function buildJudgeEscalationQuestion(
  invalidOutput: string | undefined,
  protocolError: string,
  outputs: AgentOutput[]
): string {
  return `Judge Agent did not return a protocol-compliant decision after a strengthened retry, so this run has no machine-checked verdict. Please decide in its place.

Result summary:
${summarizeResultForHuman(outputs)}

Last Judge output:
${invalidOutput?.trim() ? truncateForSummary(invalidOutput.trim()) : "(empty)"}

Protocol error: ${protocolError}

Choose the verdict:
1. SATISFIED: accept the current result as meeting the goal; Supervisor can finish.
2. NOT_SATISFIED: the goal is not met; Supervisor keeps iterating with Builder / Critic.
3. NEED_HUMAN: not enough information to decide; Supervisor asks a follow-up question.

Default if blank: 2. NOT_SATISFIED`;
}

const summaryEntryLimit = 600;

function truncateForSummary(text: string): string {
  return text.length > summaryEntryLimit ? `${text.slice(0, summaryEntryLimit)}... (truncated)` : text;
}

// A deterministic digest for the Human: the latest non-empty output of each producer,
// without another model call. The full history stays in session.md.
function summarizeResultForHuman(outputs: AgentOutput[]): string {
  const lines: string[] = [];
  for (const agent of ["Builder Agent", "Critic Agent"]) {
    const latest = [...outputs].reverse().find((entry) => entry.agent === agent && (entry.output ?? "").trim());
    if (latest) {
      lines.push(`- ${agent}: ${truncateForSummary(latest.output!.trim().replace(/\s+/g, " "))}`);
    }
  }
  return lines.length > 0 ? lines.join("\n") : "(no Builder or Critic output yet)";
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
    const dispatchText = await backend.runAgent({
      agent: "supervisor",
      task,
      taskInstruction: task,
      goal: params.goal,
      workspace: params.workspace,
      workingDirectory: effectiveWorkingDirectory(params),
      roles: params.roles,
      log: params.log,
      maxTurns: params.maxTurns,
      timeoutMs: params.timeoutMs,
      outputSchema: dispatchJsonSchema
    });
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

    await params.log.appendTrace({
      agent: "Supervisor Agent",
      phase: "error",
      status: "failed",
      summary: "Supervisor dispatch output did not match the required protocol.",
      output: dispatchText
    });
    task = buildDispatchRetryTask(lastOutput, lastError);
  }

  throw new Error(`Supervisor returned invalid dispatch format after retry. Output: ${lastOutput}`);
}

function buildDispatchTask(
  params: RunOrchestrationParams,
  outputs: AgentOutput[],
  step: number,
  latestJudgeDecision: JudgeDecisionRecord | undefined
): string {
  const humanInputNote = params.autoPassHuman
    ? "Human input is auto-passed in this run: the Runtime answers a human dispatch with Default if blank (or the first option) instead of waiting for a person, so always include Default if blank and do not block on a real human answer."
    : "When Human input is required, include the blocking question, numbered options with impact, and Default if blank.";
  const sections = [
    `Dispatch step ${step}.`,
    "",
    "Goal:",
    params.goal,
    "",
    "Current working directory:",
    effectiveWorkingDirectory(params),
    "",
    "MASPL workspace:",
    params.workspace
  ];

  // The verdict is rendered ahead of the history so the Supervisor acts on a
  // NOT_SATISFIED instead of scrolling for it; the Runtime still does not gate `done`.
  const latestDecision = formatLatestJudgeDecision(latestJudgeDecision);
  if (latestDecision) {
    sections.push("", latestDecision);
  }

  sections.push(
    "",
    "Agent outputs so far:",
    formatAgentOutputs(outputs),
    "",
    `Decide the next agent and the exact task it should run. ${humanInputNote}`,
    dispatchProtocolInstruction
  );

  return sections.join("\n");
}

function buildAgentTask(
  params: RunOrchestrationParams,
  agent: AgentRoleName,
  task: string,
  outputs: AgentOutput[]
): string {
  const protocol = buildAgentProtocolInstruction(params, agent);
  return `Goal:
${params.goal}

Current working directory:
${effectiveWorkingDirectory(params)}

MASPL workspace:
${params.workspace}

Task from Supervisor:
${task}

Agent outputs so far:
${formatAgentOutputs(outputs)}
${protocol ? `\n${protocol}\n` : ""}

Follow your role prompt and return your result to Supervisor.`;
}

// Only the Judge verdict is machine-checked, so only the Judge task carries a return
// protocol. Builder and Critic write freely and are normalized by the Judge.
function buildAgentProtocolInstruction(
  params: RunOrchestrationParams,
  agent: AgentRoleName
): string | undefined {
  if (agent !== "judge") {
    return undefined;
  }
  return judgeProtocolInstructionFor(mergeJudgeSchema(params.roles.judge.outputSchema).schema);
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

function buildForcedFinalTask(outputs: AgentOutput[]): string {
  return `The dispatch budget is exhausted. Summarize the current state for the user.
Include final output, where the output lives in the current working directory, and how to use or verify it.

Agent outputs:
${formatAgentOutputs(outputs)}`;
}

function buildDispatchRetryTask(invalidOutput: string, parseError: string): string {
  return `Your previous dispatch did not match the required protocol.

Previous output:
${invalidOutput || "(empty)"}

Protocol error: ${parseError}

${dispatchProtocolInstruction}

If you cannot produce JSON, fall back to the exact legacy line format instead:
NEXT_AGENT: builder | critic | judge | human | done
TASK:
...`;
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
    const decisions = judgeDecisionSpecs.map((spec) => spec.decision).join(", ");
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

function toAgentName(agent: AgentRoleName): string {
  switch (agent) {
    case "supervisor":
      return "Supervisor Agent";
    case "builder":
      return "Builder Agent";
    case "critic":
      return "Critic Agent";
    case "judge":
      return "Judge Agent";
  }
}

function formatAgentOutputs(outputs: AgentOutput[]): string {
  if (outputs.length === 0) {
    return "(none)";
  }

  return outputs
    .map(
      (entry, index) => `## ${index + 1}. ${entry.agent}
Task:
${entry.task}

Output:
${entry.output ?? "(no output)"}`
    )
    .join("\n\n");
}
