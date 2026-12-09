import { mkdir, readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AgentInterruptedError, PermissionBlockedError } from "../src/backend/errors.js";
import type { AgentBackend, AgentRunParams } from "../src/backend/types.js";
import { createClaudeBackend } from "../src/claude/adapter.js";
import type { ClaudeSdkModule } from "../src/claude/sdk-loader.js";
import { parseRolesConfig } from "../src/config/roles.js";
import { createSessionLog, type SessionLog } from "../src/logging/session-log.js";
import { runOrchestration } from "../src/orchestration/loop.js";
import { defaultRolesYaml } from "./helpers/default-roles.js";

type Call = { agent: string; task: string };

/**
 * 用默认角色配置构造 roles，只改 runtime 里本 change 关心的开关。
 */
function rolesWith(runtime: {
  contextMode?: "full" | "manifest";
  manifestRecentK?: number;
  requireUpstreamOutput?: boolean;
} = {}) {
  const yaml = defaultRolesYaml.replace(
    "  requireUpstreamOutput: false",
    [
      `  requireUpstreamOutput: ${runtime.requireUpstreamOutput ?? false}`,
      `  contextMode: ${runtime.contextMode ?? "full"}`,
      `  manifestRecentK: ${runtime.manifestRecentK ?? 3}`
    ].join("\n")
  );
  return parseRolesConfig(yaml);
}

async function createLog(name: string): Promise<{ workspace: string; log: SessionLog }> {
  const workspace = path.join("/private/tmp", `maspl-manifest-${name}-${process.pid}`);
  await mkdir(workspace, { recursive: true });
  const log = await createSessionLog({ workspace, goal: "test", runId: `manifest-${name}` });
  return { workspace, log };
}

type OutputEntry = { name: string; content: string; kind: string; status: string };

/**
 * 读取产出目录下的全部文件，按序号排序，并取出头部的 kind / status。
 */
async function readOutputEntries(log: SessionLog): Promise<OutputEntry[]> {
  const names = (await readdir(log.outputsDir))
    .filter((name) => name.endsWith(".md"))
    .sort((left, right) => Number.parseInt(left, 10) - Number.parseInt(right, 10));
  return Promise.all(
    names.map(async (name) => {
      const content = await readFile(path.join(log.outputsDir, name), "utf8");
      return {
        name,
        content,
        kind: headerField(content, "kind"),
        status: headerField(content, "status")
      };
    })
  );
}

function headerField(content: string, name: string): string {
  return content.match(new RegExp(`^- ${name}: (.*)$`, "m"))?.[1]?.trim() ?? "";
}

describe("agent output files", () => {
  it("writes one file per history entry with sequential indexes", async () => {
    const { workspace, log } = await createLog("files");
    const roles = rolesWith();

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        if (params.agent === "supervisor" && params.task.includes("Dispatch step 1.")) {
          return "NEXT_AGENT: builder\nTASK:\nBuild it.";
        }
        if (params.agent === "supervisor" && params.task.includes("Dispatch step 2.")) {
          return "NEXT_AGENT: human\nTASK:\nConfirm the scope.";
        }
        if (params.agent === "supervisor" && params.task.includes("Dispatch step 3.")) {
          return "NEXT_AGENT: builder\nTASK:\nApply the confirmed scope.";
        }
        if (params.agent === "supervisor") {
          return "NEXT_AGENT: done\nTASK:\nAll done.";
        }
        if (params.agent === "builder") return "Builder output.";
        return "unused";
      }
    };

    await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "Scope confirmed."
    });

    const entries = await readOutputEntries(log);
    expect(entries.map((entry) => entry.name)).toEqual(["1-builder.md", "2-human.md", "3-builder.md"]);
    expect(entries.map((entry) => entry.kind)).toEqual(["agent_output", "human_answer", "agent_output"]);
    expect(entries.map((entry) => entry.status)).toEqual(["completed", "completed", "completed"]);
    expect(entries[0]!.content).toContain("## Task\n\nBuild it.");
    expect(entries[0]!.content).toContain("## Output\n\nBuilder output.");
  });

  it("keeps long output verbatim and writes a placeholder for missing output", async () => {
    const { workspace, log } = await createLog("long");
    const roles = rolesWith();
    const longOutput = "x".repeat(200_000);

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        if (params.agent === "supervisor" && params.task.includes("Dispatch step 1.")) {
          return "NEXT_AGENT: builder\nTASK:\nWrite a long report.";
        }
        if (params.agent === "supervisor" && params.task.includes("Dispatch step 2.")) {
          return "NEXT_AGENT: critic\nTASK:\nReview nothing.";
        }
        if (params.agent === "supervisor") {
          return "NEXT_AGENT: done\nTASK:\nAll done.";
        }
        if (params.agent === "builder") return longOutput;
        return undefined;
      }
    };

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    const entries = await readOutputEntries(log);
    expect(entries).toHaveLength(2);
    expect(entries[0]!.content).toContain(longOutput);
    expect(entries[0]!.content).not.toContain("[compressed:");
    expect(entries[1]!.content).toContain("(no output)");
  });

  it("distinguishes interrupted and blocked entries without reading their text", async () => {
    const { workspace, log } = await createLog("kinds");
    const roles = rolesWith();
    const calls: Call[] = [];
    let builderCalls = 0;

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor") {
          const step = calls.filter((call) => call.agent === "supervisor").length;
          if (step === 1) return "NEXT_AGENT: builder\nTASK:\nStart the training run.";
          if (step === 2) return "NEXT_AGENT: builder\nTASK:\nContinue the training run.";
          if (step === 3) return "NEXT_AGENT: critic\nTASK:\nReview the artifact.";
          return "NEXT_AGENT: done\nTASK:\nAll done.";
        }
        if (params.agent === "critic") {
          throw new PermissionBlockedError("sandbox denied the write to /etc/hosts");
        }
        builderCalls += 1;
        if (builderCalls === 1) {
          throw new AgentInterruptedError("max-turns", 30, "Builder Agent reached maxTurns (30).");
        }
        return "Training finished.";
      }
    };

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    const entries = await readOutputEntries(log);
    expect(entries.map((entry) => entry.kind)).toEqual(["interrupted", "agent_output", "blocked"]);
    expect(entries.map((entry) => entry.status)).toEqual(["failed", "completed", "failed"]);
    expect(entries[0]!.content).toContain("AGENT_INTERRUPTED");
    expect(entries[2]!.content).toContain("PERMISSION_BLOCKED");
  });

  it("records the judge retry and the human answer as separate entries", async () => {
    const { workspace, log } = await createLog("judge-retry");
    const roles = rolesWith();
    const questions: string[] = [];
    let supervisorCalls = 0;

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        if (params.agent === "judge") return "not a json verdict";
        if (params.agent === "supervisor") {
          supervisorCalls += 1;
          if (supervisorCalls === 1) return "NEXT_AGENT: judge\nTASK:\nJudge the result.";
          return "NEXT_AGENT: done\nTASK:\nStopped after escalation.";
        }
        return "unused";
      }
    };

    await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async (question) => {
        questions.push(question);
        return "2. NOT_SATISFIED";
      }
    });

    const entries = await readOutputEntries(log);
    expect(entries.map((entry) => entry.kind)).toEqual([
      "agent_output",
      "runtime_block",
      "judge_retry",
      "runtime_block",
      "human_answer"
    ]);
    // 首次裁决不被重试覆盖。
    expect(entries[0]!.content).toContain("not a json verdict");
    expect(entries[2]!.content).toContain("Your previous Judge output did not satisfy");
    expect(questions[0]).toContain("Result summary:");
  });
});

describe("output persistence failures", () => {
  /**
   * 包一层 log，让指定序号的落盘失败，模拟 ENOSPC / EACCES 这类写日志失败。
   */
  function logFailingAt(log: SessionLog, indexes: number[]): SessionLog {
    return {
      ...log,
      writeAgentOutput: async (entry) => {
        if (indexes.includes(entry.index)) {
          throw new Error("ENOSPC: no space left on device, write");
        }
        return log.writeAgentOutput(entry);
      }
    };
  }

  it("keeps the run and the history entry when persisting fails", async () => {
    const { workspace, log } = await createLog("write-fail");
    const roles = rolesWith();
    const prompts: string[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        if (params.agent === "supervisor") {
          prompts.push(params.task);
          return prompts.length === 1
            ? "NEXT_AGENT: builder\nTASK:\nBuild it."
            : "NEXT_AGENT: done\nTASK:\nDone.";
        }
        return "Builder output one";
      }
    };

    await expect(
      runOrchestration({
        backend,
        goal: "test",
        workspace,
        roles,
        log: logFailingAt(log, [1]),
        askHuman: async () => "unused"
      })
    ).resolves.toBe("Done.");

    // 条目仍在账本里、序号连续，Supervisor 拿得到这一步的上下文。
    expect(prompts[1]).toContain("## 1. Builder Agent");
    expect(prompts[1]).toContain("Builder output one");
    // 文件确实没写出来，但运行没有因此中断。
    await expect(readOutputEntries(log)).resolves.toEqual([]);
    // 告警确实落到了会话日志里，说明走的是失败分支而不是没触发失败。
    expect(await readFile(log.path, "utf8")).toContain("Agent Output Write Failed");
  });

  it("falls back to full text in manifest mode when an entry has no path", async () => {
    const { workspace, log } = await createLog("write-fail-manifest");
    const roles = rolesWith({ contextMode: "manifest", manifestRecentK: 1 });
    const prompts: string[] = [];
    let supervisorCalls = 0;

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        if (params.agent === "supervisor") {
          supervisorCalls += 1;
          prompts.push(params.task);
          if (supervisorCalls === 1) return "NEXT_AGENT: builder\nTASK:\nBuild it.";
          if (supervisorCalls === 2) return "NEXT_AGENT: human\nTASK:\nConfirm the scope.";
          if (supervisorCalls === 3) return "NEXT_AGENT: builder\nTASK:\nBuild again.";
          return "NEXT_AGENT: done\nTASK:\nDone.";
        }
        if (params.agent === "builder") {
          return params.task.includes("again") ? "Builder output two" : "Builder output one";
        }
        return "unused";
      }
    };

    await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log: logFailingAt(log, [1]),
      askHuman: async () => "Scope confirmed."
    });

    const last = prompts.at(-1)!;
    // 第 1 条没有路径，必须展开全文，而不是给一行指向不存在文件的索引。
    expect(last).toContain("Builder output one");
    // 第 3 条在最近 K 条内，照常展开。
    expect(last).toContain("Builder output two");
    // 第 2 条有路径，仍走索引行。
    expect(last).toMatch(/- 2\. Human \| human_answer\/completed \|/);
    expect(last).not.toContain("(not persisted)");
  });
});

describe("typed history semantics", () => {
  it("rejects a critic dispatch when the only builder entry was blocked", async () => {
    const { workspace, log } = await createLog("upstream");
    const roles = rolesWith({ requireUpstreamOutput: true });
    const calls: Call[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor") {
          const step = calls.filter((call) => call.agent === "supervisor").length;
          if (step === 1) return "NEXT_AGENT: builder\nTASK:\nWrite the artifact.";
          if (step === 2) return "NEXT_AGENT: critic\nTASK:\nReview the artifact.";
          return "NEXT_AGENT: done\nTASK:\nAll done.";
        }
        throw new PermissionBlockedError("permission denied: write the artifact");
      }
    };

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    expect(calls.map((call) => call.agent)).toEqual(["supervisor", "builder", "supervisor", "supervisor"]);
    const entries = await readOutputEntries(log);
    expect(entries.map((entry) => entry.kind)).toEqual(["blocked", "runtime_block"]);
    expect(entries[1]!.content).toContain("blocked the Critic dispatch");
  });

  it("dispatches the critic when the builder entry completed", async () => {
    const { workspace, log } = await createLog("upstream-ok");
    const roles = rolesWith({ requireUpstreamOutput: true });
    const calls: Call[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor") {
          const step = calls.filter((call) => call.agent === "supervisor").length;
          if (step === 1) return "NEXT_AGENT: builder\nTASK:\nWrite the artifact.";
          if (step === 2) return "NEXT_AGENT: critic\nTASK:\nReview the artifact.";
          return "NEXT_AGENT: done\nTASK:\nAll done.";
        }
        return `${params.agent} done`;
      }
    };

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    expect(calls.map((call) => call.agent)).toEqual([
      "supervisor",
      "builder",
      "supervisor",
      "critic",
      "supervisor"
    ]);
  });

  it("leaves blocked output out of the human result summary", async () => {
    const { workspace, log } = await createLog("human-summary");
    const roles = rolesWith();
    const questions: string[] = [];
    let supervisorCalls = 0;

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        if (params.agent === "supervisor") {
          supervisorCalls += 1;
          if (supervisorCalls === 1) return "NEXT_AGENT: builder\nTASK:\nWrite the artifact.";
          if (supervisorCalls === 2) return "NEXT_AGENT: judge\nTASK:\nJudge the result.";
          return "NEXT_AGENT: done\nTASK:\nStopped.";
        }
        if (params.agent === "builder") {
          throw new PermissionBlockedError("operation not permitted: sandbox denied the write");
        }
        return "not a json verdict";
      }
    };

    await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async (question) => {
        questions.push(question);
        return "2. NOT_SATISFIED";
      }
    });

    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain("(no Builder or Critic output yet)");
    expect(questions[0]).not.toContain("PERMISSION_BLOCKED");
  });
});

describe("manifest context mode", () => {
  it("renders recent entries in full and older ones as index lines", async () => {
    const { workspace, log } = await createLog("manifest");
    const roles = rolesWith({ contextMode: "manifest", manifestRecentK: 3 });
    const supervisorTasks: string[] = [];
    let builderCalls = 0;

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        if (params.agent === "supervisor") {
          supervisorTasks.push(params.task);
          if (builderCalls < 5) return `NEXT_AGENT: builder\nTASK:\nRound ${builderCalls + 1}.`;
          return "NEXT_AGENT: done\nTASK:\nAll done.";
        }
        builderCalls += 1;
        return `Output of round ${builderCalls}.`;
      }
    };

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    const last = supervisorTasks.at(-1)!;
    expect(last).toContain("Context manifest:");
    expect(last).toContain("do not infer, summarize, or fabricate");
    expect(last).toContain("## 3. Builder Agent");
    expect(last).toContain("## 5. Builder Agent");
    expect(last).not.toContain("## 1. Builder Agent");
    expect(last).not.toContain("## 2. Builder Agent");
    expect(last).toContain(
      `- 1. Builder Agent | agent_output/completed | Output of round 1. | ${path.join(log.outputsDir, "1-builder.md")}`
    );
    expect(last).toContain(
      `- 2. Builder Agent | agent_output/completed | Output of round 2. | ${path.join(log.outputsDir, "2-builder.md")}`
    );
  });

  it("always expands a blocked entry that was never closed", async () => {
    const { workspace, log } = await createLog("manifest-unclosed");
    const roles = rolesWith({ contextMode: "manifest", manifestRecentK: 3 });
    const supervisorTasks: string[] = [];
    let criticCalls = 0;

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        if (params.agent === "supervisor") {
          supervisorTasks.push(params.task);
          if (supervisorTasks.length === 1) return "NEXT_AGENT: builder\nTASK:\nWrite the artifact.";
          if (criticCalls < 4) return `NEXT_AGENT: critic\nTASK:\nReview pass ${criticCalls + 1}.`;
          return "NEXT_AGENT: done\nTASK:\nAll done.";
        }
        if (params.agent === "builder") {
          throw new PermissionBlockedError("permission denied: write the artifact");
        }
        criticCalls += 1;
        return `Critic pass ${criticCalls}.`;
      }
    };

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    const last = supervisorTasks.at(-1)!;
    // 第 1 条是 blocked 且此后没有成功的 Builder 产出：即使超出最近 3 条也展开全文。
    expect(last).toContain("## 1. Builder Agent");
    expect(last).toContain("PERMISSION_BLOCKED");
    expect(last).not.toContain("- 1. Builder Agent |");
    // 第 2 条已超出最近 3 条且已闭合，收进索引。
    expect(last).toContain("- 2. Critic Agent | agent_output/completed | Critic pass 1.");
  });

  it("keeps the forced final summary on full rendering", async () => {
    const { workspace, log } = await createLog("manifest-forced");
    const roles = rolesWith({ contextMode: "manifest", manifestRecentK: 1 });
    const supervisorTasks: string[] = [];
    let builderCalls = 0;

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        if (params.agent === "supervisor") {
          supervisorTasks.push(params.task);
          if (params.task.includes("budget is exhausted")) return "Budget summary.";
          return "NEXT_AGENT: builder\nTASK:\nKeep working.";
        }
        builderCalls += 1;
        return `Round ${builderCalls} output.`;
      }
    };

    await runOrchestration({ backend, goal: "test", workspace, roles, log, maxTurns: 2, askHuman: async () => "unused" });

    const forced = supervisorTasks.at(-1)!;
    expect(forced).toContain("The dispatch budget is exhausted.");
    expect(forced).toContain("## 1. Builder Agent");
    expect(forced).not.toContain("Context manifest:");
  });
});

describe("runtime context config", () => {
  it("defaults to full context with three recent entries", () => {
    const roles = parseRolesConfig(defaultRolesYaml);
    expect(roles.runtime.contextMode).toBe("full");
    expect(roles.runtime.manifestRecentK).toBe(3);
  });

  it("rejects an unknown context mode", () => {
    const yaml = defaultRolesYaml.replace(
      "  requireUpstreamOutput: false",
      "  requireUpstreamOutput: false\n  contextMode: summary"
    );
    expect(() => parseRolesConfig(yaml)).toThrow(/contextMode/);
  });
});

describe("claude readable output directory", () => {
  it("adds the outputs directory only in manifest mode", async () => {
    const { workspace, log } = await createLog("claude-dir");
    const seen: Array<Record<string, unknown>> = [];
    let sessions = 0;
    const sdk: ClaudeSdkModule = {
      async *query(args: { prompt: string; options?: Record<string, unknown> }) {
        seen.push(args.options ?? {});
        sessions += 1;
        yield { type: "result", subtype: "success", session_id: `session-${sessions}`, result: "ok" };
      }
    };
    const backend = createClaudeBackend(sdk);

    await backend.runAgent({
      agent: "builder",
      task: "build",
      goal: "test",
      workspace,
      workingDirectory: workspace,
      roles: rolesWith({ contextMode: "manifest" }),
      log
    });
    await backend.runAgent({
      agent: "critic",
      task: "review",
      goal: "test",
      workspace,
      workingDirectory: workspace,
      roles: rolesWith({ contextMode: "full" }),
      log
    });

    expect(seen[0]?.additionalDirectories).toEqual([log.outputsDir]);
    expect(seen[0]?.permissionMode).toBe("acceptEdits");
    expect(seen[1]?.additionalDirectories).toBeUndefined();
  });
});
