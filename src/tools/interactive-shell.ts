import { createInterface } from "node:readline";
import { stdin, stdout } from "node:process";
import { waitingFor, type LoopCommand, type RunState } from "../orchestration/state.js";

export const commands = "status | steps [n] | tail [n] | budget | continue | retry [n] | answer <text> | steer <text> | extend <n> | stop | quit";

export function describeState(state: RunState): string {
  const pending = waitingFor(state);
  const status = state.exit?.reason ?? pending?.code ?? pending?.kind ?? state.cursor.phase;
  const base = `${state.runId} step ${state.cursor.step} ${status} | ${state.budget.stepsUsed}/${state.budget.maxTurns} steps | ${state.ledger.length} entries${state.inconsistent ? " | inconsistent" : ""}`;
  return state.rolesSources?.length ? `${base}\nroles sources: ${state.rolesSources.join(", ")}` : base;
}

export function parseCommand(input: string): LoopCommand | undefined {
  const [name, ...parts] = input.trim().split(/\s+/);
  const text = input.trim().slice(name.length).trimStart();
  if ((name === "answer" || name === "steer") && text) return { type: name, text };
  if (["continue", "stop", "quit"].includes(name) && !parts.length) return { type: name } as LoopCommand;
  if (name === "retry" && !parts.length) return { type: "retry" };
  const amount = Number(text);
  if (parts.length === 1 && /^\d+$/.test(text) && Number.isSafeInteger(amount) && amount > 0) {
    if (name === "extend") return { type: name, amount };
    if (name === "retry") return { type: name, limit: amount };
  }
}

export function printState(view: string, state: RunState): boolean {
  const [name, count, extra] = view.split(/\s+/);
  if (count && (extra || !["steps", "tail"].includes(name) || !/^[1-9]\d*$/.test(count)
    || !Number.isSafeInteger(Number(count)))) return false;
  switch (name) {
    case "status":
    case "show":
      console.log(describeState(state));
      console.log(JSON.stringify({
        runId: state.runId, step: state.cursor.step, pending: waitingFor(state), exit: state.exit,
        budget: state.budget, breaker: state.breaker, ledgerCount: state.ledger.length,
        rolesSources: state.rolesSources ?? [],
        inconsistent: state.inconsistent ?? false
      }, null, 2));
      break;
    case "budget":
      console.log(JSON.stringify(state.budget, null, 2));
      break;
    case "steps":
    case "tail":
      for (const entry of state.ledger.slice(-Number(count ?? (name === "tail" ? 10 : state.ledger.length)))) {
        console.log(`${entry.index}. step ${entry.step} ${entry.agent} ${entry.kind}/${entry.status} ${entry.summary}`);
      }
      break;
    default:
      return false;
  }
  return true;
}

function openTerminal(input = stdin, output = stdout) {
  const terminal = createInterface({ input, output });
  let interrupted = false;
  terminal.on("SIGINT", () => {
    interrupted = true;
    terminal.close();
  });
  const lines = terminal[Symbol.asyncIterator]();
  return {
    async read(prompt: string): Promise<string | undefined> {
      terminal.setPrompt(prompt);
      terminal.prompt();
      const line = await lines.next();
      return line.done ? undefined : line.value;
    },
    interrupted: () => interrupted,
    close: () => terminal.close()
  };
}

export async function terminalQuestion(text: string): Promise<string | undefined> {
  const terminal = openTerminal();
  try {
    return await terminal.read(text);
  } finally {
    terminal.close();
  }
}

export async function readCommand(
  state: RunState, signal: AbortSignal, input = stdin, output = stdout
): Promise<LoopCommand | undefined> {
  const pending = waitingFor(state);
  if (pending?.detail) console.log(pending.detail);
  const terminal = openTerminal(input, output);
  const close = terminal.close;
  signal.addEventListener("abort", close, { once: true });
  try {
    while (!signal.aborted) {
      const line = await terminal.read(`maspl(${describeState(state)})> `);
      if (terminal.interrupted() || signal.aborted) return undefined;
      if (line === undefined) return { type: "quit" };
      if (printState(line.trim(), state)) continue;
      const command = parseCommand(line);
      if (state.exit && command?.type !== "quit") console.log("This run has ended. Use status, steps, tail, budget, or quit.");
      else if (command) return command;
      else console.log(commands);
    }
  } finally {
    signal.removeEventListener("abort", close);
    terminal.close();
  }
}
