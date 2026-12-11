import type { LoopCommand, Pending } from "../orchestration/state.js";

export function rejectCommand(pending: Pending, command: LoopCommand): string | undefined {
  if (command.type === "answer") return pending.kind === "human" ? undefined : "No question is waiting.";
  if (pending.kind === "human" && ["continue", "retry", "steer"].includes(command.type)) return "Use answer <text> first.";
  if (command.type === "retry" || command.type === "continue") {
    if (pending.requiresForce) return "Restart the run with --force to authorize one dispatch.";
    if (pending.kind === "budget") return "Use extend <n> to continue.";
    if (pending.kind === "paused" && command.type === "retry") return "Use continue to start the next step.";
  }
}
