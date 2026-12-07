import type { AgentBackend } from "../backend/types.js";
import type { SessionLog } from "../logging/session-log.js";
import type { AskHuman } from "../tools/ask-human.js";
import type { BackendName, RolesConfig } from "../types.js";
import type { JudgeDecision } from "./protocols.js";

export type AgentOutput = {
  agent: string;
  task: string;
  output: string | undefined;
};

export type JudgeDecisionRecord = {
  decision: JudgeDecision;
  fields: Record<string, unknown>;
  // Set when the Human chose the verdict because the Judge never produced a valid one.
  source?: "human";
};

export type RunOrchestrationParams = {
  backend?: AgentBackend;
  backends?: Partial<Record<BackendName, AgentBackend>>;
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

export function effectiveWorkingDirectory(
  params: Pick<RunOrchestrationParams, "workingDirectory" | "workspace">
): string {
  return params.workingDirectory ?? params.workspace;
}
