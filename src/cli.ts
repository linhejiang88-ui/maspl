#!/usr/bin/env node
import { Command, Option } from "commander";
import { listRuns, resolveProjectWorkspace, runOrel } from "./run.js";
import { describeState, printState } from "./tools/interactive-shell.js";
import type { RunOptions } from "./types.js";

const program = new Command();

program
  .name("orel")
  .description("Local orchestration of recursive execution loops with Claude Agent SDK or Codex SDK")
  .version("0.1.0");

program
  .command("run")
  .description("Run one recursive execution loop session")
  .requiredOption("-t, --task-name <task_name>", "unique task name recorded in the OREL run")
  .option("-g, --goal <goal>", "goal for the Supervisor Agent")
  .option("-r, --roles <path>", "agentroles.yaml path", "agentroles.yaml")
  .option("--max-turns <number>", "override runtime max turns", parsePositiveInt)
  .addOption(new Option("--on-existing-run <policy>", "headless default: fail").choices(["fail", "resume", "fresh"]))
  .option("--run-id <id>", "select a run explicitly when resuming")
  .option("--extend <n>", "add steps to the run budget", parsePositiveInt)
  .option("--force", "allow one dispatch through the circuit breaker")
  .addOption(new Option("--inflight <policy>", "redo an unfinished attempt").choices(["redo"]))
  .option(
    "--timeout-ms <number>",
    "override the long-run reminder interval in milliseconds (logs a reminder, never stops an agent)",
    parsePositiveInt
  )
  .option("--auto-pass-human", "do not interrupt for NEED_HUMAN: answer with the default assumption and keep running")
  .action(
    async ({ roles, ...options }: Omit<RunOptions, "rolesPath"> & { roles: string }) => {
      const result = await runOrel({ ...options, rolesPath: roles });
      process.exitCode = result.exitCode;

      console.log(`Run ${result.runId} finished.`);
      console.log(`Task name: ${result.taskName}`);
      console.log(`Working directory: ${result.workingDirectory}`);
      console.log(`OREL workspace: ${result.workspace}`);
      console.log(`Session log: ${result.logPath}`);
      console.log(`Agent sessions: ${result.agentSessionsPath}`);
      if (result.result !== undefined) {
        console.log(`Result document: ${result.resultPath}`);
        console.log(`Internal result copy: ${result.internalResultPath}`);
        console.log("\nFinal result:\n");
        console.log(result.result);
      }
    }
  );

const state = program.command("state").description("Inspect persisted runs");
for (const view of ["show", "list", "tail"]) {
  state.command(view)
    .requiredOption("-t, --task-name <task_name>", "OREL task name")
    .option("-r, --run-id <id>", "run ID")
    .action(async (options: { taskName: string; runId?: string }) => {
      const runs = (await listRuns(resolveProjectWorkspace(options).workspace))
        .filter(run => !options.runId || run.id === options.runId);
      if (view === "list") {
        for (const run of runs) {
          console.log((run.state ? describeState(run.state) : `${run.id} historical`) + (run.occupied ? " (occupied)" : ""));
        }
        return;
      }
      const available = runs.filter(run => run.state);
      if (available.length !== 1) throw new Error("Choose one run with --run-id. Use state list to see run IDs.");
      printState(view, available[0].state!);
    });
}

program.parseAsync(process.argv).catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exitCode = 1;
});

function parsePositiveInt(value: string): number {
  const parsed = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(parsed) || parsed <= 0) {
    throw new Error(`Expected a positive integer, got: ${value}`);
  }
  return parsed;
}

