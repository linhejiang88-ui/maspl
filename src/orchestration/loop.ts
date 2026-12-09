import { toAgentName } from "../backend/agent-name.js";
import { AgentInterruptedError } from "../backend/errors.js";
import type { AgentBackend, AgentRoleName, AgentRunParams } from "../backend/types.js";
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
  buildPermissionBlockedOutput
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
  const outputs: AgentOutput[] = [];
  const maxTurns = params.maxTurns ?? params.roles.runtime.maxTurns;
  let latestJudgeDecision: JudgeDecisionRecord | undefined;

  await params.log.appendTrace({ agent: "Supervisor Agent", phase: "input", status: "started", summary: "Runtime started backend-agnostic Supervisor loop.", input: { goal: params.goal, workspace: params.workspace, workingDirectory: effectiveWorkingDirectory(params), backends: formatAgentBackendMap(params) } });

  const ignoredSchemaRoles = ignoredRoleOutputSchemas(params.roles);
  if (ignoredSchemaRoles.length > 0) {
    await params.log.appendTrace({ agent: "Runtime", phase: "input", status: "started", summary: `Ignored outputSchema for ${ignoredSchemaRoles.join(", ")}: only the Judge verdict is machine-checked, against the built-in decision table.`, metadata: { ignoredOutputSchemaRoles: ignoredSchemaRoles } });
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
      const recovered = recoverAgentFailure(targetName, dispatch.task, error);
      output = recovered.output;
      handoffStatus = "failed";
      handoffSummary = recovered.summary;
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
 * 没有上游产出的评审只能凭空编造结果，所以 Runtime 直接拒绝，不浪费一轮评审。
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
    outputs.some((entry) => entry.agent === name && (entry.output ?? "").trim().length > 0);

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
  dispatch: Dispatch,
  outputs: AgentOutput[],
  firstOutput: string | undefined
): Promise<{
  output: string | undefined;
  record: JudgeDecisionRecord | undefined;
  humanRecord?: JudgeDecisionRecord;
}> {
  const firstCheck = checkJudgeOutput(firstOutput);
  if (firstCheck.record) {
    return { output: firstOutput, record: firstCheck.record };
  }

  await recordJudgeProtocolFailure(params, dispatch, outputs, firstOutput, firstCheck.error);

  const retryTask = buildJudgeRetryTask(firstOutput, firstCheck.error);
  let retryOutput: string | undefined;
  try {
    retryOutput = await getAgentBackend(params, "judge").runAgent(
      buildRunParams(params, "judge", retryTask, judgeJsonSchema)
    );
  } catch (error) {
    retryOutput = recoverAgentFailure(toAgentName("judge"), retryTask, error).output;
  }

  outputs.push({
    agent: toAgentName("judge"),
    task: retryTask,
    output: retryOutput
  });

  const retryCheck = checkJudgeOutput(retryOutput);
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

  return { output: retryOutput, record: undefined, humanRecord: resolveHumanJudgeRecord(answer) };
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
  dispatch: Dispatch,
  outputs: AgentOutput[],
  output: string | undefined,
  protocolError: string
): Promise<void> {
  const feedback = buildJudgeProtocolFailureFeedback(protocolError);
  await params.log.appendTrace({ agent: "Runtime", phase: "error", status: "failed", summary: feedback, input: dispatch.task, output });
  outputs.push({
    agent: "Runtime",
    task: dispatch.task,
    output: feedback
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
  outputs: AgentOutput[],
  step: number,
  latestJudgeDecision: JudgeDecisionRecord | undefined
): Promise<Dispatch> {
  let task = buildDispatchTask(params, outputs, step, latestJudgeDecision);
  let lastOutput = "";

  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const backend = getAgentBackend(params, "supervisor");
    const dispatchText = await backend.runAgent(buildRunParams(params, "supervisor", task, dispatchJsonSchema));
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

  throw new Error(`Supervisor returned invalid dispatch format after retry. Output: ${lastOutput}`);
}

/**
 * 返回某个角色调用时下发给 backend 的输出 schema：只有 Judge 有，其余角色输出自由文本。
 */
function effectiveAgentOutputSchema(
  params: RunOrchestrationParams,
  agent: AgentRoleName
): unknown | undefined {
  return agent === "judge" ? judgeJsonSchema : undefined;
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

  return { nextAgent: agentLine[1].toLowerCase() as DispatchAgent, task };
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
 */
function recoverAgentFailure(agentName: string, task: string, error: unknown): { output: string; summary: string } {
  if (error instanceof AgentInterruptedError) {
    return {
      output: buildAgentInterruptedOutput(agentName, task, error.reason, error.limit),
      summary: `${agentName} was interrupted (${error.reason}) and returned control to Supervisor.`
    };
  }
  if (isPermissionBlockedError(error)) {
    return {
      output: buildPermissionBlockedOutput(agentName, task, error),
      summary: `${agentName} was blocked by permissions and returned control to Supervisor.`
    };
  }
  throw error;
}

/**
 * 按错误信息中的关键词判断 backend 调用是否因权限、审批或沙箱被阻塞。
 */
function isPermissionBlockedError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\b(permission|approval|denied|not allowed|disallowed|forbidden|sandbox|read-only|readonly|operation not permitted|eacces|eperm)\b/i.test(
    message
  );
}
