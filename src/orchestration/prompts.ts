import type { AgentInterruptReason } from "../backend/errors.js";
import type { AgentRoleName } from "../backend/types.js";
import type { ContextMode } from "../types.js";
import {
  dispatchProtocolInstruction,
  humanJudgeChoiceArrays,
  judgeDecisionFields,
  judgeProtocolInstruction,
  type JudgeDecision
} from "./protocols.js";
import { effectiveWorkingDirectory, type AgentOutput, type JudgeDecisionRecord, type RunOrchestrationParams } from "./types.js";

// Runtime 写给 Agent 或 Human 的所有文本都放在这里：loop 只决定发什么，不决定怎么措辞。
// Goal、工作目录、workspace 这层上下文也只在这里拼，backend adapter 不再重复添加。

/**
 * 构建每轮发给 Supervisor 的调度任务。
 *
 * 依次包含：步数、目标、工作目录与 workspace、最近一次 Judge 裁决、全部历史产出，最后是调度协议说明。
 * 最近裁决排在历史之前，让 Supervisor 直接看到 NOT_SATISFIED，不必在历史里翻找；Runtime 本身仍不拦截 `done`。
 * `autoPassHuman` 开启时追加提示：human 派发会被自动作答，所以必须写 Default if blank。
 */
export function buildDispatchTask(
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

  const latestDecision = formatLatestJudgeDecision(latestJudgeDecision);
  if (latestDecision) {
    sections.push("", latestDecision);
  }

  sections.push(
    "",
    "Agent outputs so far:",
    formatAgentOutputs(outputs, contextOptions(params, latestJudgeDecision)),
    "",
    `Decide the next agent and the exact task it should run. ${humanInputNote}`,
    dispatchProtocolInstruction
  );

  return sections.join("\n");
}

/**
 * 构建 Supervisor 调度输出不合规后的重试任务。
 *
 * 重试发生在同一个 Supervisor 会话里，前文已有目标与历史，所以这里只回填上一次输出、协议错误和协议说明。
 * `legacyFormatTried` 为 true 表示输出不是 JSON、行格式兜底也解析失败，会在错误后注明这一点。
 */
export function buildDispatchRetryTask(invalidOutput: string, parseError: string, legacyFormatTried: boolean): string {
  const error = legacyFormatTried ? `${parseError}; the legacy NEXT_AGENT/TASK line format was also invalid` : parseError;
  return `Your previous dispatch did not match the required protocol.

Previous output:
${invalidOutput || "(empty)"}

Protocol error: ${error}

${dispatchProtocolInstruction}

If you cannot produce JSON, fall back to the exact legacy line format instead:
NEXT_AGENT: builder | critic | judge | human | done
TASK:
...`;
}

/**
 * 构建发给 Builder / Critic / Judge 的任务。
 *
 * 包含目标、工作目录与 workspace、Supervisor 派发的任务正文和全部历史产出。
 * 只有 Judge 额外附上裁决协议；Builder、Critic 输出自由文本。
 * `latestJudgeDecision` 只用于 manifest 模式定位要展开的裁决条目，缺省时按最近 K 条处理。
 */
export function buildAgentTask(
  params: RunOrchestrationParams,
  agent: AgentRoleName,
  task: string,
  outputs: AgentOutput[],
  latestJudgeDecision?: JudgeDecisionRecord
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
${formatAgentOutputs(outputs, contextOptions(params, latestJudgeDecision))}
${protocol ? `\n${protocol}\n` : ""}

Follow your role prompt and return your result to Supervisor.`;
}

/**
 * 构建调度轮数耗尽后让 Supervisor 收尾的任务：总结当前状态、产物位置以及使用或验证方法。
 *
 * 收尾必须基于完整历史，所以固定用 `full` 渲染，不受 `contextMode` 影响。
 */
export function buildForcedFinalTask(outputs: AgentOutput[]): string {
  return `The dispatch budget is exhausted. Summarize the current state for the user.
Include final output, where the output lives in the current working directory, and how to use or verify it.

Agent outputs:
${formatAgentOutputsFull(outputs)}`;
}

/**
 * 构建 Judge 裁决不合规后的加强重试任务。
 *
 * 重试在同一个 Judge 会话内进行，只回填上一次输出、协议错误和完整的裁决协议，不重复目标与历史。
 */
export function buildJudgeRetryTask(invalidOutput: string | undefined, protocolError: string): string {
  return `Your previous Judge output did not satisfy the required protocol.

Previous output:
${invalidOutput?.trim() ? invalidOutput.trim() : "(empty)"}

Protocol error: ${protocolError}

${judgeProtocolInstruction}`;
}

/**
 * 构建 Judge 重试后仍不合规时发给 Human 的问题。
 *
 * 附 Builder / Critic 最新产出的摘要、Judge 最后一次输出和协议错误，让 Human 代替 Judge 选择裁决。
 * 选项编号按 `humanJudgeChoiceArrays` 生成，和 `parseHumanJudgeDecision` 的解析顺序一致。
 */
export function buildJudgeEscalationQuestion(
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
${humanJudgeChoiceArrays.map((decision, index) => `${index + 1}. ${decision}: ${humanJudgeChoiceTexts[decision]}`).join("\n")}

Default if blank: ${formatHumanJudgeChoice(humanJudgeDefaultChoice)}`;
}

// 留空时的默认裁决，绝不能是 SATISFIED：空回答不能让结果通过。
const humanJudgeDefaultChoice: JudgeDecision = "NOT_SATISFIED";

const humanJudgeChoiceTexts: Record<JudgeDecision, string> = {
  SATISFIED: "accept the current result as meeting the goal; Supervisor can finish.",
  NOT_SATISFIED: "the goal is not met; Supervisor keeps iterating with Builder / Critic.",
  NEED_HUMAN: "not enough information to decide; Supervisor asks a follow-up question."
};

/**
 * 把裁决格式化成带编号的选项，例如 `2. NOT_SATISFIED`。
 */
function formatHumanJudgeChoice(decision: JudgeDecision): string {
  return `${humanJudgeChoiceArrays.indexOf(decision) + 1}. ${decision}`;
}

/**
 * 生成 Human 代替 Judge 裁决时的字段文案。
 *
 * Supervisor 把它当作最新裁决读取；Human 的原始回答另外保留在共享历史里。
 * 每种裁决都必须带齐决策表要求的字段，`buildHumanJudgeRecord` 会再校验一次。
 */
export function buildHumanJudgeFields(decision: JudgeDecision): Record<string, unknown> {
  const reason = "Human decided after the Judge returned a non-compliant verdict twice.";
  switch (decision) {
    case "SATISFIED":
      return { reason };
    case "NOT_SATISFIED":
      return {
        reason,
        modificationDirection: "The Human judged the goal as not met; see the Human answer in the history.",
        instructionToSupervisor: "Continue iterating: dispatch Builder or Critic to close the gap the Human saw."
      };
    case "NEED_HUMAN":
      return {
        reason,
        question: "The Human could not decide from the result summary.",
        options: ["Ask the Human a follow-up question with a more specific result summary."],
        defaultIfBlank: "Ask the Human a follow-up question.",
        instructionToSupervisor: "Dispatch human with a follow-up question that includes the missing evidence."
      };
  }
}

/**
 * 构建缺少上游产出时 Runtime 拒绝派发的反馈，写入历史供 Supervisor 下一轮读取。
 *
 * Critic 需要 Builder 的产出；Judge 至少需要 Builder 或 Critic 之一的产出。
 * 反馈明确要求先派 Builder，并且不要在任务里编造上游结果。
 */
export function buildMissingUpstreamFeedback(agent: "critic" | "judge"): string {
  if (agent === "critic") {
    return "Runtime blocked the Critic dispatch because no Builder Agent output exists in this run yet: there is no version, ENTRY_COMMAND, or artifact to review. Dispatch builder first and do not invent upstream agent output in the task.";
  }
  return "Runtime blocked the Judge dispatch because neither Builder Agent nor Critic Agent has produced output in this run yet: there is nothing to judge. Dispatch builder first and do not invent upstream agent output in the task.";
}

/**
 * 构建 Judge 裁决不合规时的 Runtime 反馈，写入历史并记入日志，说明本次裁决没有被采纳及原因。
 */
export function buildJudgeProtocolFailureFeedback(protocolError: string): string {
  return `Runtime blocked Judge approval because Judge output did not satisfy the required protocol. ${protocolError}`;
}

/**
 * 构建 Agent 因权限或沙箱被阻塞时，代替其产出写入历史的 PERMISSION_BLOCKED 块。
 *
 * 包含被阻塞的 Agent、任务和原因，并要求 Supervisor 先请 Human 批准、拒绝或修改，再重试。
 */
export function buildPermissionBlockedOutput(agentName: string, task: string, error: unknown): string {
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

/**
 * 构建 Agent 因轮数上限（maxTurns）被中断时，代替其产出写入历史的 AGENT_INTERRUPTED 块。
 *
 * 写明被中断的 Agent、触发的上限和任务，并提醒 Supervisor：该 Agent 的会话仍保留，
 * 它启动的后台进程（例如训练）可能还在运行。下一步应派同一 Agent 检查并接着这些工作继续，
 * 不要从头重启，也不要在它确认完成前派下一个 Agent；需要放宽上限时问 Human。
 */
export function buildAgentInterruptedOutput(
  agentName: string,
  task: string,
  reason: AgentInterruptReason,
  limit: number
): string {
  const limitText = reason === "max-turns" ? `reached the turn budget of ${limit} (maxTurns)` : reason;
  return `AGENT_INTERRUPTED
Agent: ${agentName}
Reason: ${limitText}
Task:
${task}

Required handoff:
Return control to Supervisor. The agent's session is kept, and processes it started in the background (for example training) may still be running. Re-dispatch the same agent to check the state of that work and continue from it instead of starting it over, and do not dispatch the next agent until it reports the work finished. If the limit itself has to change, ask the human.`;
}

/**
 * 返回附加在 Agent 任务末尾的回包协议。
 *
 * 只有 Judge 的裁决会被机器校验，所以只有 Judge 带协议；Builder、Critic 写自由文本，由 Judge 归一化。
 */
function buildAgentProtocolInstruction(
  params: RunOrchestrationParams,
  agent: AgentRoleName
): string | undefined {
  if (agent !== "judge") {
    return undefined;
  }
  return judgeProtocolInstruction;
}

/**
 * 把最近一次裁决格式化成给 Supervisor 看的摘要：裁决名加该裁决的必填字段，每个字段最多 400 字符。
 * Human 代裁的记录会注明来源。
 */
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

type ContextOptions = {
  mode: ContextMode;
  recentK: number;
  latestJudgeIndex?: number;
};

function contextOptions(
  params: RunOrchestrationParams,
  latestJudgeDecision: JudgeDecisionRecord | undefined
): ContextOptions {
  return {
    mode: params.roles.runtime.contextMode === "manifest" ? "manifest" : "full",
    recentK: params.roles.runtime.manifestRecentK ?? 3,
    latestJudgeIndex: latestJudgeDecision?.outputIndex
  };
}

/**
 * 按 `contextMode` 渲染历史产出：`full` 每条全文，`manifest` 只展开最近与未闭合的条目。
 */
export function expandedOutputs<T extends AgentOutput>(
  params: RunOrchestrationParams, outputs: T[], latest: JudgeDecisionRecord | undefined
): T[] {
  const options = contextOptions(params, latest);
  return options.mode === "full" ? outputs : outputs.filter((entry, index) => shouldExpand(entry, index, outputs, options));
}

function formatAgentOutputs(outputs: AgentOutput[], options: ContextOptions): string {
  return options.mode === "manifest" ? formatAgentOutputsManifest(outputs, options) : formatAgentOutputsFull(outputs);
}

/**
 * 全文渲染：每条一段，包含序号、Agent、任务和完整输出。`full` 模式的文本与引入清单模式之前逐字一致。
 */
function formatAgentOutputsFull(outputs: AgentOutput[]): string {
  if (outputs.length === 0) {
    return "(none)";
  }

  return outputs.map(formatAgentOutputFull).join("\n\n");
}

function formatAgentOutputFull(entry: AgentOutput): string {
  return `## ${entry.index}. ${entry.agent}
Task:
${entry.task}

Output:
${entry.bodyUnavailable ? `[Output body unavailable] ${entry.summary}` : entry.output ?? "(no output)"}`;
}

/**
 * 清单渲染：最近 K 条、最新一条合规裁决、以及未闭合的阻塞/中断条目展开全文，其余只留一行索引。
 *
 * 段落开头的约束是这条功能的前提：Agent 必须按路径读文件，不能拿摘要当产出。
 */
function formatAgentOutputsManifest(outputs: AgentOutput[], options: ContextOptions): string {
  if (outputs.length === 0) {
    return "(none)";
  }

  const blocks = [manifestConstraint];
  let indexRun: string[] = [];
  const flushIndexRun = () => {
    if (indexRun.length > 0) {
      blocks.push(indexRun.join("\n"));
      indexRun = [];
    }
  };

  for (let position = 0; position < outputs.length; position += 1) {
    const entry = outputs[position]!;
    if (shouldExpand(entry, position, outputs, options)) {
      flushIndexRun();
      blocks.push(formatAgentOutputFull(entry));
    } else {
      indexRun.push(formatAgentOutputIndex(entry));
    }
  }
  flushIndexRun();
  return blocks.join("\n\n");
}

const manifestConstraint =
  "Context manifest: full text is included only for the most recent entries and for entries that are still open (a blocked or interrupted entry with no later successful output from the same agent). Lines below marked with a file path are index entries, not the output itself: read that file before you rely on the entry, and do not infer, summarize, or fabricate its content from the one-line summary. If a path cannot be read, say so in your output instead of guessing.";

/**
 * 判定一条历史是否展开全文：没有落盘路径的条目、最近 K 条、最新合规裁决所在条目、以及未闭合的阻塞/中断条目。
 *
 * 没有路径必须展开：索引行的作用是让 Agent 按路径去读原文，路径不存在时给出索引行等于让它
 * 读一个不存在的文件，正好触发清单约束里"读不到就上报"的最坏分支。
 */
function shouldExpand(
  entry: AgentOutput,
  position: number,
  outputs: AgentOutput[],
  options: ContextOptions
): boolean {
  if (!entry.outputPath) {
    return true;
  }

  if (position >= outputs.length - options.recentK) {
    return true;
  }

  if (options.latestJudgeIndex !== undefined && entry.index === options.latestJudgeIndex) {
    return true;
  }

  return isUnclosedBlock(entry, position, outputs);
}

/**
 * 未闭合 = 这条是阻塞或中断，且此后没有同一角色 `completed` 的产出。
 * 重派成功后旧的阻塞条目就收进索引，只有还卡着的那条继续展开。
 */
function isUnclosedBlock(entry: AgentOutput, position: number, outputs: AgentOutput[]): boolean {
  if (entry.kind !== "blocked" && entry.kind !== "interrupted") {
    return false;
  }

  const closed = outputs
    .slice(position + 1)
    .some((later) => later.agent === entry.agent && later.status === "completed");
  return !closed;
}

/**
 * 索引行：序号、角色、分类、状态、单行摘要和产出文件的绝对路径。
 *
 * 正常情况下 `shouldExpand` 已把无路径条目挡在索引行之外；这里的占位文本只是防御，
 * 避免把字面 `undefined` 写进 prompt。
 */
function formatAgentOutputIndex(entry: AgentOutput): string {
  return `- ${entry.index}. ${entry.agent} | ${entry.kind}/${entry.status} | ${entry.summary ?? summarizeOutputForManifest(entry)} | ${entry.outputPath ?? "(not persisted)"}`;
}

const manifestSummaryLimit = 120;

/**
 * 为索引行生成确定性的一行摘要：不调用模型，只取输出里最有信息量的那一行。
 *
 * 阻塞与中断的 output 以哨兵开头，正文在 `Reason:` 之后，所以优先取它；
 * 其余取第一行有效文本。
 */
export function summarizeOutputForManifest(entry: AgentOutput): string {
  const raw = (entry.output ?? "").trim();
  if (!raw) {
    return "(no output)";
  }

  const lines = raw
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
  const reasonAt = lines.indexOf("Reason:");
  const picked = reasonAt >= 0 && lines[reasonAt + 1] ? lines[reasonAt + 1]! : lines[0]!;
  return truncateForManifest(picked.replace(/\s+/g, " "));
}

function truncateForManifest(text: string): string {
  return text.length > manifestSummaryLimit ? `${text.slice(0, manifestSummaryLimit)}...` : text;
}

const summaryEntryLimit = 600;

/**
 * 把文本截断到 `summaryEntryLimit` 字符，超出时注明 truncated。只用于给 Human 的摘要。
 */
function truncateForSummary(text: string): string {
  return text.length > summaryEntryLimit ? `${text.slice(0, summaryEntryLimit)}... (truncated)` : text;
}

/**
 * 为 Human 生成确定性的结果摘要：取 Builder 和 Critic 各自最新的已完成产出，不额外调用模型。
 * 被阻塞、被中断或 Runtime 拦截的条目不是结果，不进入摘要；完整历史仍在 session.md 里。
 */
export function latestResultOutputs<T extends AgentOutput>(outputs: T[]): T[] {
  return ["Builder Agent", "Critic Agent"].flatMap(agent => {
    const latest = [...outputs].reverse().find(entry => entry.agent === agent && entry.kind === "agent_output"
      && entry.status === "completed" && hasOutputText(entry));
    return latest ? [latest] : [];
  });
}

export function hasOutputText(entry: AgentOutput): boolean {
  return entry.hasOutputText ?? (entry.output !== undefined ? Boolean(entry.output.trim())
    : entry.summary !== undefined && entry.summary !== "(no output)");
}

function summarizeResultForHuman(outputs: AgentOutput[]): string {
  const lines = latestResultOutputs(outputs).map(entry => {
    const text = entry.output?.trim().replace(/\s+/g, " ") ?? entry.summary ?? "";
    return `- ${entry.agent}: ${entry.bodyUnavailable ? "[Output body unavailable] " : ""}${truncateForSummary(text)}`;
  });
  return lines.join("\n") || "(no Builder or Critic output yet)";
}
