import type { AgentRoleName } from "../backend/types.js";
import {
  dispatchProtocolInstruction,
  judgeDecisionFields,
  judgeProtocolInstructionFor,
  mergeJudgeSchema
} from "./protocols.js";
import { effectiveWorkingDirectory, type AgentOutput, type JudgeDecisionRecord, type RunOrchestrationParams } from "./types.js";

// Every piece of text the Runtime writes for an agent or the Human lives here, so the
// loop only decides what to send and never how it is worded.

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

export function buildDispatchRetryTask(invalidOutput: string, parseError: string): string {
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

export function buildAgentTask(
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

export function buildForcedFinalTask(outputs: AgentOutput[]): string {
  return `The dispatch budget is exhausted. Summarize the current state for the user.
Include final output, where the output lives in the current working directory, and how to use or verify it.

Agent outputs:
${formatAgentOutputs(outputs)}`;
}

export function buildJudgeRetryTask(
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
1. SATISFIED: accept the current result as meeting the goal; Supervisor can finish.
2. NOT_SATISFIED: the goal is not met; Supervisor keeps iterating with Builder / Critic.
3. NEED_HUMAN: not enough information to decide; Supervisor asks a follow-up question.

Default if blank: 2. NOT_SATISFIED`;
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
