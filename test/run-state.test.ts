import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AgentInterruptedError, BackendTransientError } from "../src/backend/errors.js";
import type { AgentRunParams } from "../src/backend/types.js";
import { parseRolesConfig } from "../src/config/roles.js";
import { createSessionLog } from "../src/logging/session-log.js";
import { orchestrationSteps, runOrchestration } from "../src/orchestration/loop.js";
import { acquireRun, runOccupied } from "../src/orchestration/run-lock.js";
import { createRunStore, replayRunState } from "../src/orchestration/run-state.js";
import { createRunState, waitingFor } from "../src/orchestration/state.js";
import { defaultRolesYaml } from "./helpers/default-roles.js";

const workspaces: string[] = [];
afterEach(async () => {
  await Promise.all(workspaces.splice(0).map(dir => rm(dir, { recursive: true, force: true })));
});

async function fixture(runAgent: (params: AgentRunParams) => Promise<string | undefined>) {
  const workspace = await mkdtemp(path.join(os.tmpdir(), "maspl-state-"));
  workspaces.push(workspace);
  const log = await createSessionLog({ workspace, goal: "test" });
  const roles = parseRolesConfig(defaultRolesYaml);
  roles.runtime.retryPolicy = { maxAttemptsPerStep: 3, backoffMs: [0], circuitThreshold: 3 };
  return { workspace, log, roles, goal: "test", askHuman: async () => "", backend: { name: "fake", runAgent } };
}

describe("persistent orchestration", () => {
  it("replays a truncated journal and reconciles a missing middle index", async () => {
    let step = 0;
    const params = await fixture(async ({ agent }) => agent === "supervisor"
      ? ++step === 5 ? '{"nextAgent":"done","task":"finished"}' : '{"nextAgent":"builder","task":"write"}'
      : `body ${step}`);
    await runOrchestration(params);
    const journalPath = path.join(params.log.dir, "run-state.jsonl");
    const snapshotPath = path.join(params.log.dir, "run-state.json");
    const journal = await readFile(journalPath, "utf8");
    await writeFile(journalPath, journal.split("\n")
      .filter(line => !line || JSON.parse(line).entry?.index !== 2).join("\n") + '{"partial":');
    await rm(snapshotPath);
    const state = await replayRunState(params.log.dir);
    expect(state?.ledger.map(entry => entry.index)).toEqual([1, 2, 3, 4]);
    expect(state?.inconsistent?.rebuilt).toEqual([2]);
    expect(state?.exit?.reason).toBe("done");
    expect(state?.budget.calls.attempted).toBe(9);
    expect(journal).not.toContain('"output":');
  });

  it("preserves an unanswered question across quit and resumes without redispatching", async () => {
    const calls = vi.fn(async () => '{"nextAgent":"done","task":"finished"}');
    const params = await fixture(calls);
    const state = createRunState({ runId: params.log.runId, goal: params.goal, workingDirectory: params.workspace }, 5);
    state.question = { id: 1, step: 1, source: "dispatch", text: "Original question?" };
    state.cursor.phase = "awaiting_human";
    const first = orchestrationSteps({ ...params, interactive: true, initialState: state });
    expect((await first.next()).done).toBe(false);
    await first.next({ type: "quit" });
    const recovered = (await replayRunState(params.log.dir))!;
    expect(recovered.exit?.reason).toBe("quit");
    expect(waitingFor(recovered)).toBeUndefined();
    expect(recovered.question?.text).toBe("Original question?");
    const resumed = orchestrationSteps({ ...params, interactive: true, initialState: recovered });
    await resumed.next();
    expect(waitingFor(recovered)?.detail).toBe("Original question?");
    expect(calls).not.toHaveBeenCalled();
    await resumed.next({ type: "answer", text: "yes" });
    expect(recovered.ledger.map(entry => entry.kind)).toEqual(["human_answer"]);
    expect(recovered.budget.stepsUsed).toBe(1);
    await resumed.next();
  });

  it.each(["return", "abort", "late"] as const)("handles Ctrl-C when the backend responds with %s", async outcome => {
    const interrupt = new AbortController();
    let finishLate: ((text: string) => void) | undefined;
    const params = await fixture(async ({ agent, signal }) => {
      if (agent === "supervisor") return '{"nextAgent":"builder","task":"write"}';
      interrupt.abort();
      expect(signal?.aborted).toBe(true);
      if (outcome === "abort") throw new AgentInterruptedError("aborted", 0, "confirmed");
      if (outcome === "late") return new Promise(resolve => { finishLate = resolve; });
      return "completed";
    });
    const steps = orchestrationSteps({ ...params, interactive: true, interrupt: () => interrupt.signal });
    let event = await steps.next();
    if (!event.done && event.value.type === "step") event = await steps.next();
    if (event.done) throw new Error("Expected the command prompt");
    const { state } = event.value;
    expect(state.budget.stepsUsed).toBe(outcome === "return" ? 1 : 0);
    expect(state.ledger.map(entry => entry.kind)).toEqual(outcome === "late" ? [] :
      [outcome === "abort" ? "interrupted" : "agent_output"]);
    finishLate?.("too late");
    await steps.next({ type: "quit" });
    expect((await replayRunState(params.log.dir))?.ledger).toHaveLength(outcome === "late" ? 0 : 1);
  });

  it("shares protocol and transport retry limits and stops at a nonterminal exit", async () => {
    let calls = 0;
    const params = await fixture(async () => {
      if (++calls === 1) return "invalid protocol";
      throw new BackendTransientError("provider quota");
    });
    await runOrchestration(params);
    expect(calls).toBe(3);
    const state = await replayRunState(params.log.dir);
    expect(state?.exit?.reason).toBe("backend_unavailable");
    expect(state?.ledger).toEqual([]);
    expect(state?.budget.calls.retried).toBe(2);
  });

  it.each(["done", "stopped"] as const)("makes no backend calls for an already %s run", async reason => {
    const backend = vi.fn(async () => undefined);
    const params = await fixture(backend);
    const state = createRunState({ runId: params.log.runId, goal: params.goal, workingDirectory: params.workspace }, 5);
    state.exit = { reason, code: 0 };
    await expect(runOrchestration({ ...params, initialState: state })).resolves.toBeUndefined();
    expect(backend).not.toHaveBeenCalled();
    expect(state.exit.reason).toBe(reason);
    expect(state.revision).toBe(0);
  });

  it("keeps the circuit breaker across resumes and grants one retry budget with force", async () => {
    const calls = vi.fn(async () => { throw new BackendTransientError("rate limit"); });
    const params = await fixture(calls);
    let recovered = undefined;
    for (let index = 1; index <= 3; index += 1) {
      await runOrchestration({ ...params, initialState: recovered });
      recovered = (await replayRunState(params.log.dir))!;
      expect(recovered.breaker.consecutiveDispatchFailures).toBe(index);
    }
    expect(calls).toHaveBeenCalledTimes(9);
    await runOrchestration({ ...params, initialState: recovered });
    expect(calls).toHaveBeenCalledTimes(9);
    await runOrchestration({ ...params, initialState: recovered, force: true });
    expect(calls).toHaveBeenCalledTimes(12);
    expect((await replayRunState(params.log.dir))?.breaker.consecutiveDispatchFailures).toBe(4);
  });

  it("keeps state and writes a checkpoint when journal append fails with ENOSPC", async () => {
    const { log, workspace, goal } = await fixture(async () => undefined);
    const state = createRunState({ runId: log.runId, goal, workingDirectory: workspace }, 5);
    const append = vi.fn(async () => { throw Object.assign(new Error("disk full"), { code: "ENOSPC" }); });
    await createRunStore(log, state, append).save(undefined, true);
    expect(append).toHaveBeenCalledOnce();
    expect((await replayRunState(log.dir))?.revision).toBe(1);
    expect(await readFile(log.path, "utf8")).toContain("Run State Write Failed");
  });

  it("uses older manifest outputs for prerequisites and reproduces prompts after replay", async () => {
    const tasks: string[] = [];
    const params = await fixture(async ({ agent, task }) => {
      tasks.push(task);
      if (agent === "supervisor") {
        if (task.startsWith("Dispatch step 1.")) return '{"nextAgent":"builder","task":"build"}';
        if (task.startsWith("Dispatch step 2.")) return '{"nextAgent":"human","task":"ask"}';
        if (task.startsWith("Dispatch step 3.")) return '{"nextAgent":"critic","task":"review"}';
        return '{"nextAgent":"done","task":"finished"}';
      }
      return agent === "builder" ? "original Builder body\nsecond line" : "review";
    });
    params.roles.runtime.contextMode = "manifest";
    params.roles.runtime.manifestRecentK = 1;
    params.roles.runtime.requireUpstreamOutput = true;
    const steps = orchestrationSteps(params);
    await steps.next();
    await steps.next();
    const recovered = (await replayRunState(params.log.dir))!;
    expect(recovered.ledger[0].output).toBeUndefined();
    const before = tasks.length;
    await steps.next();
    const uninterrupted = tasks.slice(before);
    await steps.return(undefined);
    const resumedBefore = tasks.length;
    const resumed = orchestrationSteps({ ...params, initialState: recovered });
    await resumed.next();
    expect(tasks.slice(resumedBefore)).toEqual(uninterrupted);
    expect(recovered.ledger.at(-1)?.agent).toBe("Critic Agent");
    await resumed.return(undefined);
  });

  it("excludes another process and recovers a dead writer", async () => {
    const { workspace } = await fixture(async () => undefined);
    const child = spawn(process.execPath, ["--import", "tsx", "--input-type=module", "-e", [
      'import { acquireRun } from "./src/orchestration/run-lock.ts";',
      'await acquireRun(process.argv[1]);',
      'console.log("ready");',
      'setInterval(() => {}, 1000);'
    ].join("\n"), workspace]);
    try {
      await new Promise<void>((resolve, reject) => {
        child.once("error", reject);
        child.once("exit", code => reject(new Error(`Writer exited with ${code}`)));
        child.stdout.once("data", () => resolve());
      });
      expect(await runOccupied(workspace)).toBe(true);
      await expect(acquireRun(workspace)).rejects.toThrow("occupied");
    } finally {
      await new Promise<void>(resolve => {
        if (child.exitCode !== null || child.signalCode !== null) resolve();
        else {
          child.once("exit", () => resolve());
          child.kill("SIGKILL");
        }
      });
    }
    const release = await acquireRun(workspace);
    await release();
    expect(await runOccupied(workspace)).toBe(false);
  });
});
