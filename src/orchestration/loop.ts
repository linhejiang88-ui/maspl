import type { AgentBackend, AgentRoleName } from "../backend/types.js";
import type { SessionLog } from "../logging/session-log.js";
import type { AskHuman } from "../tools/ask-human.js";
import type { BackendName, RolesConfig } from "../types.js";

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

type JudgeDecision = "SATISFIED" | "NOT_SATISFIED" | "NEED_HUMAN";

type JudgeValidation = {
  decision: JudgeDecision | undefined;
  passed: boolean;
  missing: string[];
  empty: string[];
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
};

export async function runOrchestration(params: RunOrchestrationParams): Promise<string | undefined> {
  const outputs: AgentOutput[] = [];
  const maxTurns = params.maxTurns ?? params.roles.runtime.maxTurns;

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

  for (let step = 1; step <= maxTurns; step += 1) {
    const dispatch = await requestDispatch(params, outputs, step);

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
        timeoutMs: params.timeoutMs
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

    const runtimeFeedback = validateJudgeProtocol(dispatch, output) ?? validateMetricEvidenceClaim(dispatch, output);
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
      output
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

function validateJudgeProtocol(dispatch: Dispatch, output: string | undefined): string | undefined {
  if (dispatch.nextAgent !== "judge") {
    return undefined;
  }

  const validation = validateJudgeOutput(output);
  if (validation.passed) {
    return undefined;
  }

  return formatJudgeValidationFailure(validation);
}

function validateMetricEvidenceClaim(dispatch: Dispatch, output: string | undefined): string | undefined {
  if (
    dispatch.nextAgent !== "builder" &&
    dispatch.nextAgent !== "critic" &&
    dispatch.nextAgent !== "judge"
  ) {
    return undefined;
  }

  const text = output ?? "";
  if (
    !claimsMetricTarget(text) ||
    (!usesOfflineOrNoApiEvidence(text) && !usesUncomputedMetricEvidence(text)) ||
    explicitlyRejectsMetricEvidence(text)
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

function explicitlyRejectsMetricEvidence(text: string): boolean {
  return /\b(?:REVISE|NOT_SATISFIED|NEED_HUMAN|PERMISSION_BLOCKED|CLARIFICATION_BLOCKED|VALIDATION_BLOCKED)\b|不(?:应|能|可|可以)?(?:批准|通过|接受|完成|视为达标)|不能(?:批准|通过|接受|完成|视为达标)|未(?:达标|满足)|不可接受|需要人工|需要真实\s*API|必须(?:运行|调用).{0,20}真实\s*API/i.test(
    text
  );
}

async function requestDispatch(
  params: RunOrchestrationParams,
  outputs: AgentOutput[],
  step: number
): Promise<Dispatch> {
  let task = buildDispatchTask(params, outputs, step);
  let lastOutput = "";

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
      timeoutMs: params.timeoutMs
    });
    lastOutput = dispatchText ?? "";

    const dispatch = parseDispatch(dispatchText);
    if (dispatch) {
      return dispatch;
    }

    await params.log.appendTrace({
      agent: "Supervisor Agent",
      phase: "error",
      status: "failed",
      summary: "Supervisor dispatch output did not match the required protocol.",
      output: dispatchText
    });
    task = buildDispatchRetryTask(lastOutput);
  }

  throw new Error(`Supervisor returned invalid dispatch format after retry. Output: ${lastOutput}`);
}

function buildDispatchTask(params: RunOrchestrationParams, outputs: AgentOutput[], step: number): string {
  return `Dispatch step ${step}.

Goal:
${params.goal}

Current working directory:
${effectiveWorkingDirectory(params)}

MASPL workspace:
${params.workspace}

Agent outputs so far:
${formatAgentOutputs(outputs)}

Decide the next agent and the exact task it should run. When Human input is required, include the blocking question, numbered options with impact, and Default if blank.
Return only:
NEXT_AGENT: builder | critic | judge | human | done
TASK:
...`;
}

function buildAgentTask(
  params: RunOrchestrationParams,
  agent: AgentRoleName,
  task: string,
  outputs: AgentOutput[]
): string {
  const judgeProtocol = agent === "judge" ? `\n${buildJudgeProtocolInstruction()}\n` : "";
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
${judgeProtocol}

Follow your role prompt and return your result to Supervisor.`;
}

function buildJudgeProtocolInstruction(): string {
  return `Judge protocol for this turn:
- Return exactly one decision: SATISFIED, NOT_SATISFIED, or NEED_HUMAN.
- SATISFIED must include a non-empty Reason.
- NOT_SATISFIED must include non-empty Reason, Modification direction, and Instruction to Supervisor.
- NEED_HUMAN must include non-empty Reason, Question, Options with numbered choices and impacts,
  Default if blank, and Instruction to Supervisor.
- Do not return a bare decision without the required fields.`;
}

function buildForcedFinalTask(outputs: AgentOutput[]): string {
  return `The dispatch budget is exhausted. Summarize the current state for the user.
Include final output, where the output lives in the current working directory, and how to use or verify it.

Agent outputs:
${formatAgentOutputs(outputs)}`;
}

function buildDispatchRetryTask(invalidOutput: string): string {
  return `Your previous dispatch did not match the required protocol.

Previous output:
${invalidOutput || "(empty)"}

Return only this exact format:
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

function validateJudgeOutput(output: string | undefined): JudgeValidation {
  const text = output ?? "";
  const decision = parseJudgeDecision(text);
  const requiredFields = requiredJudgeFields(decision);
  const missing = requiredFields.filter((field) => extractLabeledField(text, field) === undefined);
  const empty = requiredFields.filter((field) => {
    const value = extractLabeledField(text, field);
    return value !== undefined && value.trim().length === 0;
  });

  return {
    decision,
    passed: decision !== undefined && missing.length === 0 && empty.length === 0,
    missing,
    empty
  };
}

function parseJudgeDecision(text: string): JudgeDecision | undefined {
  const match = text.match(/^\s*(SATISFIED|NOT_SATISFIED|NEED_HUMAN)\b/i);
  return match?.[1]?.toUpperCase() as JudgeDecision | undefined;
}

function requiredJudgeFields(decision: JudgeDecision | undefined): string[] {
  switch (decision) {
    case "SATISFIED":
      return ["Reason"];
    case "NOT_SATISFIED":
      return ["Reason", "Modification direction", "Instruction to Supervisor"];
    case "NEED_HUMAN":
      return ["Reason", "Question", "Options", "Default if blank", "Instruction to Supervisor"];
    default:
      return ["Decision"];
  }
}

function extractLabeledField(text: string, field: string): string | undefined {
  const fieldPattern = [
    "Reason",
    "Modification direction",
    "Instruction to Supervisor",
    "Question",
    "Options",
    "Default if blank"
  ]
    .map(escapeRegExp)
    .join("|");
  const pattern = new RegExp(`^${escapeRegExp(field)}:\\s*([\\s\\S]*?)(?=^(${fieldPattern}):\\s*|\\s*$)`, "im");
  const labeled = text.match(pattern)?.[1]?.trim();
  if (labeled !== undefined) {
    return labeled;
  }

  if (field === "Reason") {
    const inlineReason = text.match(
      /^\s*(?:SATISFIED|NOT_SATISFIED|NEED_HUMAN)\b\s+Reason:\s*([\s\S]*?)(?=^(${fieldPattern}):\s*|\s*$)/im
    )?.[1]?.trim();
    if (inlineReason !== undefined) {
      return inlineReason;
    }
  }

  return undefined;
}

function formatJudgeValidationFailure(validation: JudgeValidation): string {
  const parts = ["Runtime blocked Judge approval because Judge output did not satisfy the required protocol."];
  if (!validation.decision) {
    parts.push("Missing decision: SATISFIED, NOT_SATISFIED, or NEED_HUMAN.");
  }
  if (validation.missing.length > 0) {
    parts.push(`Missing fields: ${validation.missing.join(", ")}.`);
  }
  if (validation.empty.length > 0) {
    parts.push(`Empty fields: ${validation.empty.join(", ")}.`);
  }
  return parts.join(" ");
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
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
