#!/usr/bin/env node
import { Command } from "commander";
import { runMaspl } from "./run.js";

const program = new Command();

program
  .name("maspl")
  .description("AI Native local self-play loop with Claude Agent SDK or Codex SDK")
  .version("0.1.0");

program
  .command("run")
  .description("Run one AI Native self-play session")
  .requiredOption("-t, --task-name <task_name>", "unique task name recorded in the MASPL run")
  .requiredOption("-g, --goal <goal>", "goal for the Supervisor Agent")
  .option("-r, --roles <path>", "agentroles.yaml path", "agentroles.yaml")
  .option("--max-turns <number>", "override runtime max turns", parsePositiveInt)
  .option(
    "--timeout-ms <number>",
    "override the long-run reminder interval in milliseconds (logs a reminder, never stops an agent)",
    parsePositiveInt
  )
  .option("--auto-pass-human", "do not interrupt for NEED_HUMAN: answer with the default assumption and keep running")
  .action(
    async (options: {
      taskName: string;
      goal: string;
      roles: string;
      maxTurns?: number;
      timeoutMs?: number;
      autoPassHuman?: boolean;
    }) => {
      const result = await runMaspl({
        taskName: options.taskName,
        goal: options.goal,
        rolesPath: options.roles,
        maxTurns: options.maxTurns,
        timeoutMs: options.timeoutMs,
        autoPassHuman: options.autoPassHuman
      });

      console.log(`Run ${result.runId} finished.`);
      console.log(`Task name: ${result.taskName}`);
      console.log(`Working directory: ${result.workingDirectory}`);
      console.log(`MASPL workspace: ${result.workspace}`);
      console.log(`Session log: ${result.logPath}`);
      console.log(`Agent sessions: ${result.agentSessionsPath}`);
      console.log(`Result document: ${result.resultPath}`);
      console.log(`Internal result copy: ${result.internalResultPath}`);
      if (result.result) {
        console.log("\nFinal result:\n");
        console.log(result.result);
      }
    }
  );

program.parseAsync(process.argv).catch((error) => {
  const message = error instanceof Error ? error.message : String(error);
  console.error(message);
  process.exitCode = 1;
});

function parsePositiveInt(value: string): number {
  const parsed = Number.parseInt(value, 10);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Expected a positive integer, got: ${value}`);
  }
  return parsed;
}

