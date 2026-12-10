import type { AgentRoleName } from "./types.js";

const agentNames: Record<AgentRoleName, string> = {
  supervisor: "Supervisor Agent",
  builder: "Builder Agent",
  critic: "Critic Agent",
  judge: "Judge Agent"
};

// The display name used in traces, history entries and error messages.
export function toAgentName(agent: AgentRoleName): string {
  return agentNames[agent];
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}
