import type { AgentRunParams } from "../backend/types.js";
import type { AgentOutput, JudgeDecisionRecord } from "./types.js";

export type CallSite = "dispatch" | "agent" | "judge_retry" | "forced_final";
export type Handoff = { nextAgent: AgentRunParams["agent"] | "human" | "done"; task: string };
export type Attempt = {
  attemptId: number;
  step: number;
  site: CallSite;
  agent: AgentRunParams["agent"];
  task: string;
};
export type Question = { id: number; text: string; source: "dispatch" | "judge"; step: number };
export type Pending = {
  kind: "error" | "human" | "budget" | "paused";
  code?: string;
  detail?: string;
  requiresForce?: boolean;
};
export type ExitReason = "done" | "stopped" | "quit" | "budget_exhausted" | "signal" | "fatal" | "backend_unavailable";
export type LedgerEntry = AgentOutput & { attemptId: number; step: number; summary: string; questionId?: number };
export type RunIdentity = {
  runId: string;
  goal: string;
  workingDirectory: string;
  rolesHash?: string;
  /** 只读诊断：本次运行读取的配置来源（相对引用值）。不参与恢复判定；旧快照缺省按空处理。 */
  rolesSources?: string[];
};
export type RunState = RunIdentity & {
  startedAt: string;
  revision: number;
  cursor: { step: number; phase: "running" | "dispatching" | "awaiting_human"; inflight?: Attempt };
  ledger: LedgerEntry[];
  budget: {
    maxTurns: number;
    stepsUsed: number;
    calls: { attempted: number; retried: number; failedByClass: Record<string, number> };
    overrides: { at: string; added: number; by: string }[];
  };
  breaker: { consecutiveDispatchFailures: number };
  decisions: Array<JudgeDecisionRecord & { round: number; step: number; attemptId: number; supersedes?: number }>;
  question?: Question;
  retryHandoff?: Handoff;
  returnedAttempt?: Attempt;
  pending?: Pending;
  exit?: { reason: ExitReason; code?: number; detail?: string; inflight?: Attempt };
  abandonedAttempt?: number;
  inconsistent?: { detectedAt: string; reason: string; rebuilt: number[] };
};
export type LoopCommand =
  | { type: "continue" | "stop" | "quit" }
  | { type: "retry"; limit?: number }
  | { type: "extend"; amount: number }
  | { type: "steer" | "answer"; text: string };
export type LoopEvent = { type: "step" | "pending" | "exit"; state: RunState };

export const abandonedAttemptNotice = "Previous agent may still be executing and writing to the working directory.";

export function createRunState(identity: RunIdentity, maxTurns: number): RunState {
  return {
    ...identity,
    startedAt: new Date().toISOString(),
    revision: 0,
    cursor: { step: 1, phase: "running" },
    ledger: [],
    budget: { maxTurns, stepsUsed: 0, calls: { attempted: 0, retried: 0, failedByClass: {} }, overrides: [] },
    breaker: { consecutiveDispatchFailures: 0 },
    decisions: []
  };
}

export function isTerminal(state: RunState): boolean {
  return state.exit?.reason === "done" || state.exit?.reason === "stopped";
}

export function waitingFor(state: RunState): Pending | undefined {
  if (state.exit) return undefined;
  if (state.question && !state.ledger.some(entry => entry.questionId === state.question?.id)) {
    return { kind: "human", detail: state.question.text };
  }
  return state.pending ?? (state.abandonedAttempt === undefined ? undefined
    : { kind: "error", code: "attempt_aborted", detail: abandonedAttemptNotice });
}

export function extendBudget(state: RunState, added: number, by: string): void {
  state.budget.maxTurns += added;
  state.budget.overrides.push({ at: new Date().toISOString(), added, by });
}
