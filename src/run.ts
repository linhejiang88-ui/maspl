import { createHash } from "node:crypto";
import { mkdir, readFile, readdir, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { getBackends } from "./backend/index.js";
import { parseRolesConfig } from "./config/roles.js";
import { createRunId, createSessionLog } from "./logging/session-log.js";
import { orchestrationSteps } from "./orchestration/loop.js";
import { acquireRun, runOccupied } from "./orchestration/run-lock.js";
import { repairJournal, replayRunState } from "./orchestration/run-state.js";
import { createRunState, extendBudget, isTerminal, type LoopCommand, type RunState } from "./orchestration/state.js";
import { createRuntimeAskHuman } from "./tools/ask-human.js";
import { describeState, readCommand, terminalQuestion } from "./tools/interactive-shell.js";
import type { RunOptions, RunResult } from "./types.js";

function runsDir(workspace: string): string {
  return path.join(workspace, ".maspl", "runs");
}

export async function listRuns(workspace: string) {
  const root = runsDir(workspace);
  const entries = await readdir(root, { withFileTypes: true }).catch(error => {
    if (error.code === "ENOENT") return [];
    throw error;
  });
  return Promise.all(entries.filter(entry => entry.isDirectory()).map(async entry => {
    const dir = path.join(root, entry.name);
    return { id: entry.name, occupied: await runOccupied(dir), state: await replayRunState(dir) };
  }));
}

async function selectRun(workspace: string, options: RunOptions, interactive: boolean): Promise<string | undefined> {
  const runs = await listRuns(workspace);
  for (const run of runs) {
    if (!run.state && !run.occupied) console.log(`Historical run ${run.id} has no recoverable state.`);
  }
  if (options.onExistingRun === "fresh") return;
  const candidates = runs.filter(run => run.occupied || run.state && !isTerminal(run.state));
  if (!candidates.length && !options.runId && options.onExistingRun !== "resume") return;
  const listing = candidates.map(run => (run.state ? describeState(run.state) : run.id) + (run.occupied ? " (occupied)" : "")).join("\n");
  if (listing) console.log(listing);
  const available = candidates.filter(run => !run.occupied && run.state);
  if (options.runId) {
    if (options.onExistingRun === "fail") throw new Error("--run-id requires selecting a resume policy.");
    if (available.some(run => run.id === options.runId)) return options.runId;
    throw new Error(`Run ${options.runId} cannot be resumed.`);
  }
  if (options.onExistingRun === "resume" && available.length === 1 && (interactive || candidates.length === 1)) {
    return available[0].id;
  }
  if (interactive && !options.onExistingRun) {
    const input = (await terminalQuestion("Enter a run ID to resume or 'fresh' to start a new run: "))?.trim();
    if (input === "fresh") return;
    if (available.some(run => run.id === input)) return input;
  }
  throw new Error("Specify --on-existing-run fresh or --on-existing-run resume with --run-id when multiple runs exist.");
}

export async function runMaspl(options: RunOptions): Promise<RunResult> {
  const { taskName, workspace } = resolveProjectWorkspace(options);
  const raw = await readFile(path.resolve(options.rolesPath), "utf8");
  const roles = parseRolesConfig(raw, options.rolesPath);
  const rolesHash = createHash("sha256").update(raw).digest("hex");
  const interactive = Boolean(process.stdin.isTTY && !options.autoPassHuman);
  const autoPassHuman = !interactive || (options.autoPassHuman ?? roles.runtime.autoPassHuman);
  const existing = await selectRun(workspace, options, interactive);
  const runId = existing ?? createRunId();
  const dir = path.join(runsDir(workspace), runId);
  const release = await acquireRun(dir);
  const shutdown = new AbortController();
  let interrupt = new AbortController();
  let prompting = false;
  const onSigint = () => {
    if (interactive && !prompting) interrupt.abort("SIGINT");
    else shutdown.abort("SIGINT");
  };
  const onSigterm = () => shutdown.abort("SIGTERM");
  const onSighup = () => shutdown.abort("SIGHUP");
  process.on("SIGINT", onSigint);
  process.on("SIGTERM", onSigterm);
  process.on("SIGHUP", onSighup);

  try {
    const recovered = existing ? await replayRunState(dir) : undefined;
    if (existing && (!recovered || isTerminal(recovered))) throw new Error(`Run ${runId} cannot be resumed.`);
    const goal = recovered?.goal ?? options.goal;
    if (!goal?.trim()) throw new Error("goal is required for a new run.");
    const workingDirectory = recovered?.workingDirectory ?? resolvePath(options.workingDirectory ?? process.cwd());
    if (recovered) {
      validateResume(recovered, options, rolesHash);
      if (!(await stat(workingDirectory).catch(() => undefined))?.isDirectory()) {
        throw new Error(`Original working directory is unavailable: ${workingDirectory}`);
      }
      const threshold = roles.runtime.retryPolicy.circuitThreshold;
      if (!options.force && recovered.breaker.consecutiveDispatchFailures >= threshold) {
        throw new Error("The circuit breaker is open. Use --force to authorize one dispatch.");
      }
      if (recovered.budget.stepsUsed >= recovered.budget.maxTurns && !options.extend) {
        throw new Error("The run has exhausted its budget. Use --extend <n>.");
      }
      await repairJournal(dir);
    } else {
      await ensureWorkspace(workingDirectory);
    }

    const state = recovered ?? createRunState({ runId, goal, workingDirectory, rolesHash }, options.maxTurns ?? roles.runtime.maxTurns);
    if (options.extend) {
      extendBudget(state, options.extend, "cli");
      if (state.pending?.kind === "budget") state.pending = undefined;
    }
    const log = await createSessionLog({ workspace, workingDirectory, finalResultPath: path.join(workspace, "result.md"), goal, runId });
    const steps = orchestrationSteps({
      backends: getBackends(), goal, workspace, workingDirectory, roles, log,
      initialState: state, maxTurns: options.maxTurns, timeoutMs: options.timeoutMs, autoPassHuman,
      interactive, force: options.force, redoInflight: options.inflight === "redo",
      shutdown: shutdown.signal, interrupt: interactive ? () => (interrupt = new AbortController()).signal : undefined,
      askHuman: askWithSignal(createRuntimeAskHuman({ autoPassHuman, log }), shutdown.signal)
    });

    let event = await steps.next();
    while (!event.done) {
      let command: LoopCommand | undefined;
      if (interactive && event.value.type !== "step") {
        prompting = true;
        try {
          command = await readCommand(state, shutdown.signal);
          if (!command && !shutdown.signal.aborted) shutdown.abort("SIGINT");
        } finally {
          prompting = false;
        }
      }
      event = await steps.next(command);
    }
    return {
      taskName, workspace, workingDirectory, runId,
      logPath: log.path, internalResultPath: log.resultPath, resultPath: log.finalResultPath,
      agentSessionsPath: log.agentSessionsPath, result: event.value, exitCode: state.exit?.code
    };
  } finally {
    process.off("SIGINT", onSigint);
    process.off("SIGTERM", onSigterm);
    process.off("SIGHUP", onSighup);
    await release();
  }
}

function askWithSignal(ask: (question: string) => Promise<string>, signal: AbortSignal) {
  return async (question: string): Promise<string> => {
    signal.throwIfAborted();
    let abort = () => {};
    const cancelled = new Promise<never>((_resolve, reject) => {
      abort = () => reject(signal.reason);
      signal.addEventListener("abort", abort, { once: true });
    });
    try {
      return await Promise.race([ask(question), cancelled]);
    } finally {
      signal.removeEventListener("abort", abort);
    }
  };
}

function validateResume(state: RunState, options: RunOptions, rolesHash: string): void {
  const differences = [];
  if (state.rolesHash !== rolesHash) differences.push("roles fingerprint");
  if (options.goal !== undefined && options.goal !== state.goal) differences.push("goal");
  if (options.workingDirectory && resolvePath(options.workingDirectory) !== state.workingDirectory) differences.push("working directory");
  if (differences.length) throw new Error(`Run identity differs (${differences.join(", ")}). Choose another run or start fresh.`);
}

export function resolveProjectWorkspace(options: Pick<RunOptions, "taskName">): {
  taskName: string;
  workspaceRoot: string;
  workspace: string;
} {
  const taskName = normalizeTaskName(options.taskName);
  const workspaceRoot = resolvePath("~/.maspl/project");
  return {
    taskName,
    workspaceRoot,
    workspace: path.join(workspaceRoot, taskName)
  };
}

async function ensureWorkspace(workspace: string): Promise<void> {
  await mkdir(workspace, { recursive: true });
  const info = await stat(workspace).catch(() => undefined);
  if (!info) {
    throw new Error(`Workspace does not exist: ${workspace}`);
  }
  if (!info.isDirectory()) {
    throw new Error(`Workspace is not a directory: ${workspace}`);
  }
}

function normalizeTaskName(taskName: string): string {
  const normalized = taskName.trim();
  if (!normalized) {
    throw new Error("task_name is required.");
  }
  if (normalized === "." || normalized === ".." || normalized.includes("/") || normalized.includes("\\")) {
    throw new Error(`task_name must be a single path segment, got: ${taskName}`);
  }
  if (!/^[A-Za-z0-9._-]+$/.test(normalized)) {
    throw new Error(`task_name may only contain letters, numbers, dot, underscore, and hyphen, got: ${taskName}`);
  }
  return normalized;
}

function resolvePath(value: string): string {
  if (value === "~") {
    return os.homedir();
  }
  if (value.startsWith("~/")) {
    return path.join(os.homedir(), value.slice(2));
  }
  return path.resolve(value);
}
