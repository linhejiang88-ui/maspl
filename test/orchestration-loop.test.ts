import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentBackend, AgentRunParams } from "../src/backend/types.js";
import { defaultRolesYaml } from "../src/config/default-roles.js";
import { parseRolesConfig } from "../src/config/roles.js";
import { createSessionLog } from "../src/logging/session-log.js";
import { runOrchestration } from "../src/orchestration/loop.js";
import { createAutoPassAskHuman, createRuntimeAskHuman } from "../src/tools/ask-human.js";

type Call = { agent: string; task: string };

describe("runOrchestration", () => {
  it("uses per-agent backends from roles config", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-agent-backends-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(
      defaultRolesYaml.replace("critic:\n  backend: codex", "critic:\n  backend: claude")
    );
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-agent-backends-test" });
    const calls: Array<{ backend: string; agent: string }> = [];

    const codexBackend: AgentBackend = {
      name: "codex",
      async runAgent(params: AgentRunParams) {
        calls.push({ backend: "codex", agent: params.agent });
        if (params.agent === "supervisor" && calls.length === 1) {
          return "NEXT_AGENT: critic\nTASK:\nReview something.";
        }
        return "NEXT_AGENT: done\nTASK:\nAll done.";
      }
    };
    const claudeBackend: AgentBackend = {
      name: "claude",
      async runAgent() {
        calls.push({ backend: "claude", agent: "critic" });
        return "Critic: no blocking findings.";
      }
    };

    const result = await runOrchestration({
      backends: { claude: claudeBackend, codex: codexBackend },
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("All done.");
    expect(calls).toEqual([
      { backend: "codex", agent: "supervisor" },
      { backend: "claude", agent: "critic" },
      { backend: "codex", agent: "supervisor" }
    ]);
  });

  it("passes the current working directory to agents and includes it in prompts", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-working-dir-${process.pid}`);
    const workingDirectory = path.join(workspace, "project");
    await mkdir(workingDirectory, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-working-dir-test" });
    const calls: Call[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor" && calls.length === 1) {
          expect(params.task).toContain(`Current working directory:\n${workingDirectory}`);
          expect(params.task).toContain(`MASPL workspace:\n${workspace}`);
          return "NEXT_AGENT: builder\nTASK:\nImplement the goal.";
        }
        if (params.agent === "builder") {
          expect(params.task).toContain(`Current working directory:\n${workingDirectory}`);
          expect(params.task).toContain(`MASPL workspace:\n${workspace}`);
          return "Builder done";
        }
        return "NEXT_AGENT: done\nTASK:\nAll done.";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      workingDirectory,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("All done.");
    expect(calls).toHaveLength(3);
  });

  it("allows backend option to override per-agent backend config", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-backend-override-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-backend-override-test" });
    const calls: Array<{ backend: string; agent: string }> = [];

    const codexBackend: AgentBackend = {
      name: "codex",
      async runAgent(params: AgentRunParams) {
        calls.push({ backend: "codex", agent: params.agent });
        if (calls.length === 1) return "NEXT_AGENT: critic\nTASK:\nReview something.";
        return "NEXT_AGENT: done\nTASK:\nAll done.";
      }
    };
    const claudeBackend: AgentBackend = {
      name: "claude",
      async runAgent(params: AgentRunParams) {
        calls.push({ backend: "claude", agent: params.agent });
        return "unexpected";
      }
    };

    const result = await runOrchestration({
      backends: { claude: claudeBackend, codex: codexBackend },
      backendOverride: "codex",
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("All done.");
    expect(calls).toEqual([
      { backend: "codex", agent: "supervisor" },
      { backend: "codex", agent: "critic" },
      { backend: "codex", agent: "supervisor" }
    ]);
  });

  it("lets Supervisor choose each next agent and task", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-test" });
    const calls: Call[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor" && calls.length === 1) {
          return "NEXT_AGENT: builder\nTASK:\nImplement the goal.";
        }
        if (params.agent === "builder") return "Builder done";
        if (params.agent === "supervisor" && calls.length === 3) {
          return "NEXT_AGENT: critic\nTASK:\nReview Builder done.";
        }
        if (params.agent === "critic") return "Critic done";
        if (params.agent === "supervisor" && calls.length === 5) {
          return "NEXT_AGENT: judge\nTASK:\nJudge Builder and Critic.";
        }
        if (params.agent === "judge") return '{"decision":"SATISFIED","reason":"Builder and Critic outputs are complete."}';
        return "NEXT_AGENT: done\nTASK:\nAll done.";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("All done.");
    expect(calls.map((call) => call.agent)).toEqual([
      "supervisor",
      "builder",
      "supervisor",
      "critic",
      "supervisor",
      "judge",
      "supervisor"
    ]);

    const content = await readFile(log.path, "utf8");
    expect(content).toContain("Supervisor Agent -> Builder Agent");
    expect(content).toContain("Builder Agent -> Supervisor Agent");
    expect(content).toContain("Supervisor Agent -> Critic Agent");
    expect(content).toContain("Critic Agent -> Supervisor Agent");
    expect(content).toContain("Supervisor Agent -> Judge Agent");
    expect(content).toContain("Judge Agent -> Supervisor Agent");
  });

  it("retries invalid Supervisor dispatch instead of treating it as done", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-invalid-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-invalid-test" });
    const calls: Call[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (calls.length === 1) {
          return "I think we should start with implementation.";
        }
        return "NEXT_AGENT: done\nTASK:\nRecovered final result.";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("Recovered final result.");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.task).toContain("previous dispatch did not match");

    const content = await readFile(log.path, "utf8");
    expect(content).toContain("dispatch output did not match");
  });

  it("fails when Supervisor dispatch remains invalid after retry", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-invalid-fail-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-invalid-fail-test" });

    const backend: AgentBackend = {
      name: "fake",
      async runAgent() {
        return "still invalid";
      }
    };

    await expect(
      runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" })
    ).rejects.toThrow("invalid dispatch format");
  });

  it("dispatches Builder directly without a planning gate", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-direct-dispatch-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-direct-dispatch-test" });
    const calls: Call[] = [];
    const questions: string[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor" && calls.length === 1) {
          return "NEXT_AGENT: builder\nTASK:\nRename the CLI flag and update the README.";
        }
        if (params.agent === "builder") return "Renamed the flag and updated README.";
        return "NEXT_AGENT: done\nTASK:\nAll done.";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async (question) => {
        questions.push(question);
        return "unused";
      }
    });

    expect(result).toBe("All done.");
    expect(calls.map((call) => call.agent)).toEqual(["supervisor", "builder", "supervisor"]);
    expect(questions).toHaveLength(0);
    expect(calls[1]?.task).toContain("Task from Supervisor:\nRename the CLI flag and update the README.");

    const content = await readFile(log.path, "utf8");
    expect(content).not.toContain("Runtime blocked");
  });

  it("treats legacy PLAN_ONLY task text as an ordinary task", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-plan-text-inert-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-plan-text-inert-test" });
    const calls: Call[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor" && calls.length === 1) {
          return "NEXT_AGENT: builder\nTASK:\nPLAN_ONLY: draft the report outline.";
        }
        if (params.agent === "builder") return "Outlined the report.";
        if (params.agent === "supervisor" && calls.length === 3) {
          return "NEXT_AGENT: builder\nTASK:\nEXECUTE_APPROVED_PLAN: write the report.";
        }
        if (params.agent === "builder") return "Wrote the report.";
        return "NEXT_AGENT: done\nTASK:\nAll done.";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("All done.");
    expect(calls.filter((call) => call.agent === "builder")).toHaveLength(2);
    expect(calls[1]?.task).toContain("Task from Supervisor:\nPLAN_ONLY: draft the report outline.");
    expect(calls[3]?.task).toContain("Task from Supervisor:\nEXECUTE_APPROVED_PLAN: write the report.");

    const content = await readFile(log.path, "utf8");
    expect(content).not.toContain("Runtime blocked");
  });

  it("finishes after Judge returns SATISFIED without an execution approval question", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-no-approval-gate-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-no-approval-gate-test" });
    const questions: string[] = [];
    const calls: Call[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor" && calls.length === 1) {
          return "NEXT_AGENT: builder\nTASK:\nImplement the change.";
        }
        if (params.agent === "builder") return "Implemented.";
        if (params.agent === "supervisor" && calls.length === 3) {
          return "NEXT_AGENT: critic\nTASK:\nReview the change.";
        }
        if (params.agent === "critic") return "Change looks correct; verified the tests.";
        if (params.agent === "supervisor" && calls.length === 5) {
          return "NEXT_AGENT: judge\nTASK:\nJudge the result.";
        }
        if (params.agent === "judge") return '{"decision":"SATISFIED","reason":"Critic reported a passing verification run."}';
        return "NEXT_AGENT: done\nTASK:\nShipped the change.";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async (question) => {
        questions.push(question);
        return "unused";
      }
    });

    expect(result).toBe("Shipped the change.");
    expect(questions).toHaveLength(0);

    const content = await readFile(log.path, "utf8");
    expect(content).not.toContain("Confirm whether runtime should execute");
    expect(content).not.toContain("Runtime blocked");
  });

  it("still finalizes after a permission-blocked agent output", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-permission-finalize-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-permission-finalize-test" });

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        if (params.agent === "builder") {
          throw new Error("operation not permitted: sandbox denied the write");
        }
        if (params.task.includes("PERMISSION_BLOCKED")) {
          return "NEXT_AGENT: done\nTASK:\nFinished with the permission risk stated.";
        }
        return "NEXT_AGENT: builder\nTASK:\nWrite the protected file.";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("Finished with the permission risk stated.");

    const content = await readFile(log.path, "utf8");
    expect(content).toContain("PERMISSION_BLOCKED");
    expect(content).not.toContain("Runtime blocked finalization");
  });

  it("forwards the Supervisor human question to askHuman unchanged", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-human-forward-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-human-forward-test" });
    const questions: string[] = [];
    const calls: Call[] = [];
    let humanAsked = false;

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor" && !humanAsked && calls.length === 1) {
          humanAsked = true;
          return "NEXT_AGENT: human\nTASK:\nWhich target should this run optimize?\n1. web\n2. cli\nDefault if blank: cli";
        }
        if (params.agent === "supervisor" && params.task.includes("Human answered")) {
          return "NEXT_AGENT: done\nTASK:\nHuman chose the cli target.";
        }
        return "NEXT_AGENT: done\nTASK:\nFallback finish.";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async (question) => {
        questions.push(question);
        return "Human answered: cli";
      }
    });

    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain("Which target should this run optimize?");
    expect(calls.map((call) => call.agent)).toEqual(["supervisor", "supervisor"]);
    expect(calls[1]?.task).toContain("Human answered: cli");
    expect(result).toBe("Human chose the cli target.");
  });

  it("reports Judge SATISFIED without a Reason back to Supervisor", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-judge-no-reason-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-judge-no-reason-test" });
    const calls: Call[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor" && calls.length === 1) {
          return "NEXT_AGENT: judge\nTASK:\nJudge the result.";
        }
        if (params.agent === "judge") return '{"decision":"SATISFIED"}';
        return "NEXT_AGENT: done\nTASK:\nStopped after invalid Judge output.";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("Stopped after invalid Judge output.");
    expect(calls.filter((call) => call.agent === "judge")).toHaveLength(2);

    const content = await readFile(log.path, "utf8");
    expect(content).toContain("Runtime blocked Judge approval");
    expect(content).toContain("Missing fields: Reason");
  });

  it("reports incomplete NOT_SATISFIED and NEED_HUMAN Judge output", async () => {
    const cases: Array<{ name: string; output: string; missing: string }> = [
      {
        name: "not-satisfied",
        output: '{"decision":"NOT_SATISFIED","reason":"the metric run is missing."}',
        missing: "Modification direction"
      },
      {
        name: "need-human",
        output: '{"decision":"NEED_HUMAN","reason":"scope is unclear.","question":"Which dataset?"}',
        missing: "Options"
      }
    ];

    for (const testCase of cases) {
      const workspace = path.join("/private/tmp", `maspl-loop-judge-incomplete-${testCase.name}-${process.pid}`);
      await mkdir(workspace, { recursive: true });
      const roles = parseRolesConfig(defaultRolesYaml);
      const log = await createSessionLog({
        workspace,
        goal: "test",
        runId: `loop-judge-incomplete-${testCase.name}`
      });
      const calls: Call[] = [];

      const backend: AgentBackend = {
        name: "fake",
        async runAgent(params: AgentRunParams) {
          calls.push({ agent: params.agent, task: params.task });
          if (params.agent === "supervisor" && calls.length === 1) {
            return "NEXT_AGENT: judge\nTASK:\nJudge the result.";
          }
          if (params.agent === "judge") return testCase.output;
          return "NEXT_AGENT: done\nTASK:\nStopped after incomplete Judge output.";
        }
      };

      await runOrchestration({
        backend,
        goal: "test",
        workspace,
        roles,
        log,
        askHuman: async () => "unused"
      });

      const content = await readFile(log.path, "utf8");
      expect(content).toContain("Runtime blocked Judge approval");
      expect(content).toContain(`Missing fields: ${testCase.missing}`);
    }
  });

  it("passes complete NEED_HUMAN Judge output through Supervisor to askHuman", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-judge-need-human-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-judge-need-human-test" });
    const calls: Call[] = [];
    const questions: string[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor" && calls.length === 1) {
          return "NEXT_AGENT: judge\nTASK:\nJudge the result.";
        }
        if (params.agent === "judge") {
          return JSON.stringify({
            decision: "NEED_HUMAN",
            reason: "acceptance standard is unclear.",
            question: "Approve the offline eval standard?",
            options: [
              "1. Approve offline eval as final acceptance.",
              "2. Require the real API full eval."
            ],
            defaultIfBlank: "Require the real API full eval.",
            instructionToSupervisor: "Ask the human before continuing."
          });
        }
        if (params.agent === "supervisor" && calls.length === 3) {
          return "NEXT_AGENT: human\nTASK:\nThe Judge needs a decision.\n1. Approve offline eval as final acceptance.\n2. Require the real API full eval.\nDefault if blank: Require the real API full eval.";
        }
        return "NEXT_AGENT: done\nTASK:\nHuman decided the acceptance standard.";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async (question) => {
        questions.push(question);
        return "Require the real API full eval.";
      }
    });

    expect(result).toBe("Human decided the acceptance standard.");
    expect(questions).toHaveLength(1);
    expect(questions[0]).toContain("The Judge needs a decision.");
    expect(questions[0]).toContain("Default if blank:");

    const content = await readFile(log.path, "utf8");
    expect(content).not.toContain("Runtime blocked Judge approval");
  });

  it("auto-passes a human dispatch so NEED_HUMAN does not interrupt the run", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-auto-pass-human-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-auto-pass-human-test" });
    const calls: Call[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor" && calls.length === 1) {
          return "NEXT_AGENT: human\nTASK:\nThe Judge needs a decision.\n1. Approve offline eval as final acceptance.\n2. Require the real API full eval.\nDefault if blank: Require the real API full eval.";
        }
        if (params.agent === "supervisor") {
          return "NEXT_AGENT: done\nTASK:\nFinished with the auto-passed acceptance standard.";
        }
        return "agent output";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      autoPassHuman: true,
      askHuman: createAutoPassAskHuman()
    });

    expect(result).toBe("Finished with the auto-passed acceptance standard.");
    expect(calls.map((call) => call.agent)).toEqual(["supervisor", "supervisor"]);
    expect(calls[0]?.task).toContain("Human input is auto-passed in this run");
    expect(calls[1]?.task).toContain("AUTO-PASS: Require the real API full eval.");
  });

  it("keeps the interactive human wording when auto-pass is off", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-human-interactive-wording-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({
      workspace,
      goal: "test",
      runId: "loop-human-interactive-wording-test"
    });
    const tasks: string[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        tasks.push(params.task);
        return "NEXT_AGENT: done\nTASK:\nAll done.";
      }
    };

    await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: createAutoPassAskHuman()
    });

    expect(tasks[0]).toContain("When Human input is required, include the blocking question");
    expect(tasks[0]).not.toContain("auto-passed");
  });

  it("blocks a SATISFIED verdict that treats offline metrics as acceptance evidence", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-judge-offline-metric-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-judge-offline-metric-test" });
    const calls: Call[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor" && calls.length === 1) {
          return "NEXT_AGENT: judge\nTASK:\nJudge the eval result. 不要调用真实 API。";
        }
        if (params.agent === "judge") {
          return '{"decision":"SATISFIED","reason":"offline --no-api validation passes; 目标为 overall_metric >= 0.9。"}';
        }
        return "NEXT_AGENT: done\nTASK:\nStopped after invalid metric evidence.";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("Stopped after invalid metric evidence.");

    const content = await readFile(log.path, "utf8");
    expect(content).toContain("VALIDATION_BLOCKED");
    expect(content).toContain("real external API against the full eval set");
  });

  it("blocks a Critic dispatch that has no Builder output to review", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-critic-without-builder-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(
      defaultRolesYaml.replace("requireUpstreamOutput: false", "requireUpstreamOutput: true")
    );
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-critic-without-builder-test" });
    const calls: Call[] = [];
    const supervisorAnswers = [
      '{"nextAgent":"critic","task":"Review examples/demo/code/v1 ENTRY_COMMAND output."}',
      '{"nextAgent":"builder","task":"Build v1."}',
      '{"nextAgent":"critic","task":"Review examples/demo/code/v1 ENTRY_COMMAND output."}',
      '{"nextAgent":"done","task":"All done."}'
    ];
    const answered: Record<string, number> = {};

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor") {
          const index = answered.supervisor ?? 0;
          answered.supervisor = index + 1;
          return supervisorAnswers[index] ?? '{"nextAgent":"done","task":"All done."}';
        }
        if (params.agent === "builder") {
          return "VERSION: examples/demo/code/v1\nENTRY_COMMAND: python v1/predict.py";
        }
        return "Critic: no blocking findings.";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("All done.");
    expect(calls.map((call) => call.agent)).toEqual([
      "supervisor",
      "supervisor",
      "builder",
      "supervisor",
      "critic",
      "supervisor"
    ]);

    const blocked = await readFile(log.path, "utf8");
    expect(blocked).toContain("Runtime blocked the Critic dispatch");
    expect(blocked).toContain("do not invent upstream agent output");
    expect(calls[1]?.task).toContain("Runtime blocked the Critic dispatch");
  });

  it("dispatches Critic before Builder when requireUpstreamOutput is off", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-critic-upstream-off-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-critic-upstream-off-test" });
    const calls: Call[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor" && calls.length === 1) {
          return '{"nextAgent":"critic","task":"Review the existing repository state."}';
        }
        if (params.agent === "critic") {
          return "Critic: baseline findings.";
        }
        return '{"nextAgent":"done","task":"All done."}';
      }
    };

    await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(calls.map((call) => call.agent)).toEqual(["supervisor", "critic", "supervisor"]);
    expect(await readFile(log.path, "utf8")).not.toContain("Runtime blocked the Critic dispatch");
  });

  it("blocks a SATISFIED verdict that cites an offline fallback metric", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-judge-fallback-metric-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-judge-fallback-metric-test" });
    const calls: Call[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor" && calls.length === 1) {
          return "NEXT_AGENT: judge\nTASK:\nJudge whether overall_metric >= 0.9 was reached.";
        }
        if (params.agent === "judge") {
          return '{"decision":"SATISFIED","reason":"Ran the fallback --no-api eval and reported overall_metric=0.93."}';
        }
        return "NEXT_AGENT: done\nTASK:\nStopped after the offline metric claim.";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("Stopped after the offline metric claim.");

    const content = await readFile(log.path, "utf8");
    expect(content).toContain("VALIDATION_BLOCKED");
    expect(content).toContain("overall_metric=0.93");
  });

  it("blocks a SATISFIED verdict that is only estimated", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-judge-estimated-metric-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-judge-estimated-metric-test" });
    const calls: Call[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor" && calls.length === 1) {
          return "NEXT_AGENT: judge\nTASK:\nJudge whether overall_metric reached 0.9.";
        }
        if (params.agent === "judge") {
          return '{"decision":"SATISFIED","reason":"分析认为优化后 overall_metric=0.93，预计可以达到 0.9 目标。"}';
        }
        return "NEXT_AGENT: done\nTASK:\nStopped after estimated metric evidence.";
      }
    };

    await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    const content = await readFile(log.path, "utf8");
    expect(content).toContain("VALIDATION_BLOCKED");
    expect(content).toContain("分析认为优化后 overall_metric=0.93");
  });

  it("does not block output that rejects weak metric evidence", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-weak-metric-rejected-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-weak-metric-rejected-test" });
    const calls: Call[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor" && calls.length === 1) {
          return "NEXT_AGENT: critic\nTASK:\nReview the eval claim.";
        }
        if (params.agent === "critic") {
          return "抽样 F1=0.71 不能视为达标，必须调用真实 API 跑全量 eval 才能验收。";
        }
        return "NEXT_AGENT: done\nTASK:\nCritic rejected the weak evidence.";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("Critic rejected the weak evidence.");

    const content = await readFile(log.path, "utf8");
    expect(content).not.toContain("VALIDATION_BLOCKED");
  });

  it("hands clarification blocks back to Supervisor for human choice", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-clarification-block-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-clarification-block-test" });
    const calls: Call[] = [];
    const questions: string[] = [];
    let clarificationAsked = false;

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor" && calls.length === 1) {
          return "NEXT_AGENT: builder\nTASK:\nClarify the target scope before implementing.";
        }
        if (params.agent === "builder") {
          return `CLARIFICATION_BLOCKED
Question: Which target should this run optimize for?
Options:
1. web
2. cli
Default if blank: cli`;
        }
        if (
          params.agent === "supervisor" &&
          params.task.includes("CLARIFICATION_BLOCKED") &&
          !clarificationAsked
        ) {
          clarificationAsked = true;
          return "NEXT_AGENT: human\nTASK:\nClarification needed. Choose:\n1. web\n2. cli\nDefault if blank: cli";
        }
        return "NEXT_AGENT: done\nTASK:\nClarification handled.";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async (question) => {
        questions.push(question);
        return "cli";
      }
    });

    expect(result).toBe("Clarification handled.");
    expect(questions[0]).toContain("Clarification needed");
    expect(calls.map((call) => call.agent)).toEqual(["supervisor", "builder", "supervisor", "supervisor"]);

    const content = await readFile(log.path, "utf8");
    expect(content).toContain("CLARIFICATION_BLOCKED");
    expect(content).toContain("Builder Agent -> Supervisor Agent");
    expect(content).not.toContain("CLARIFICATION_REQUIRED");
  });

  it("hands permission blocked agent failures back to Supervisor for human confirmation", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-permission-block-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-permission-block-test" });
    const calls: Call[] = [];
    const questions: string[] = [];
    let permissionAsked = false;

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor" && calls.length === 1) {
          return "NEXT_AGENT: builder\nTASK:\nWrite protected file.";
        }
        if (params.agent === "builder") {
          throw new Error("permission denied: write protected file requires approval");
        }
        if (params.agent === "supervisor" && params.task.includes("PERMISSION_BLOCKED") && !permissionAsked) {
          permissionAsked = true;
          return "NEXT_AGENT: human\nTASK:\nPermission blocked. Choose:\n1. approve\n2. deny\n3. modify scope";
        }
        return "NEXT_AGENT: done\nTASK:\nPermission handled.";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async (question) => {
        questions.push(question);
        return "approve";
      }
    });

    expect(result).toBe("Permission handled.");
    expect(questions[0]).toContain("Permission blocked");
    expect(calls.map((call) => call.agent)).toEqual(["supervisor", "builder", "supervisor", "supervisor"]);

    const content = await readFile(log.path, "utf8");
    expect(content).toContain("PERMISSION_BLOCKED");
    expect(content).toContain("returned control to Supervisor");
  });

  it("builds a minimal dispatch prompt", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-minimal-dispatch-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-minimal-dispatch-test" });
    const calls: Call[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        return "NEXT_AGENT: done\nTASK:\nAll done.";
      }
    };

    await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    const dispatchTask = calls[0]?.task ?? "";
    expect(dispatchTask).toContain("Dispatch step 1.");
    expect(dispatchTask).toContain("Goal:\ntest");
    expect(dispatchTask).toContain(`MASPL workspace:\n${workspace}`);
    expect(dispatchTask).toContain("Agent outputs so far:\n(none)");
    expect(dispatchTask).toContain("Runtime dispatch protocol");
    expect(dispatchTask).toContain('"nextAgent"');
    expect(dispatchTask).toContain("builder");
    expect(dispatchTask).toContain("done");
    expect(dispatchTask).not.toContain("Planning gate");
    expect(dispatchTask).not.toContain("Blocking gates");
    expect(dispatchTask).not.toContain("PLAN_ONLY");
    expect(dispatchTask).not.toContain("EXECUTE_APPROVED_PLAN");
    expect(dispatchTask.split("\n").length).toBeLessThanOrEqual(20);
  });

  it("keeps the dispatch retry prompt minimal", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-retry-prompt-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-retry-prompt-test" });
    const calls: Call[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (calls.length === 1) return "plain prose without a protocol";
        return "NEXT_AGENT: done\nTASK:\nAll done.";
      }
    };

    await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    const retryTask = calls[1]?.task ?? "";
    expect(retryTask).toContain("Previous output:\nplain prose without a protocol");
    expect(retryTask).not.toContain("MASPL workspace:");
    expect(retryTask).not.toContain("Agent outputs so far:");
  });

  it("injects the Judge protocol only into Judge tasks", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-role-protocols-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-role-protocols-test" });
    const tasks = new Map<string, string>();

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        if (params.agent !== "supervisor" && !tasks.has(params.agent)) {
          tasks.set(params.agent, params.task);
        }
        if (params.agent === "supervisor") {
          if (params.task.includes("## 3.")) {
            return "NEXT_AGENT: judge\nTASK:\nJudge the result.";
          }
          if (params.task.includes("## 2.")) {
            return "NEXT_AGENT: critic\nTASK:\nReview the result.";
          }
          return "NEXT_AGENT: builder\nTASK:\nImplement the goal.";
        }
        if (params.agent === "judge") return '{"decision":"SATISFIED","reason":"verification output was cited."}';
        return "agent output";
      }
    };

    await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(tasks.get("builder")).toContain("Task from Supervisor:\nImplement the goal.");
    expect(tasks.get("builder")).not.toContain("protocol for this turn");
    expect(tasks.get("critic")).not.toContain("Critic guidance for this turn");
    expect(tasks.get("critic")).not.toContain("Judge protocol for this turn");
    expect(tasks.get("critic")).not.toContain("Runtime structured output protocol");
    expect(tasks.get("judge")).toContain("Judge protocol for this turn");
    expect(tasks.get("judge")).toContain("Return exactly one decision: NOT_SATISFIED, SATISFIED, or NEED_HUMAN.");
    expect(tasks.get("judge")).toContain("Examples:");
  });

  it("renders missing agent output as a placeholder in the history", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-history-placeholder-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-history-placeholder-test" });
    const calls: Call[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "supervisor" && calls.length === 1) {
          return "NEXT_AGENT: critic\nTASK:\nReview the result.";
        }
        if (params.agent === "critic") return undefined;
        return "NEXT_AGENT: done\nTASK:\nAll done.";
      }
    };

    await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(calls[2]?.task).toContain("## 1. Critic Agent");
    expect(calls[2]?.task).toContain("Output:\n(no output)");
  });

  it("writes the result artifact when Supervisor finishes", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-result-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-result-test" });

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        if (params.agent === "supervisor") {
          return "NEXT_AGENT: done\nTASK:\nreport.md holds the final answer; open it to verify.";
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
      askHuman: async () => "unused"
    });

    const resultFile = await readFile(log.resultPath, "utf8");
    expect(resultFile).toContain("report.md holds the final answer");
  });

  it("sends the same run envelope from every Runtime call site", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-envelope-${process.pid}`);
    const workingDirectory = path.join(workspace, "project");
    await mkdir(workingDirectory, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "envelope goal", runId: "loop-envelope-test" });
    const seen: AgentRunParams[] = [];
    let supervisorCalls = 0;
    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        seen.push(params);
        if (params.agent === "supervisor") {
          supervisorCalls += 1;
          if (supervisorCalls === 1) {
            return '{"nextAgent":"judge","task":"Judge it."}';
          }
          if (supervisorCalls === 2) {
            return '{"nextAgent":"builder","task":"Build it."}';
          }
          return "forced final";
        }
        return params.agent === "judge" ? "not json" : "built";
      }
    };
    await runOrchestration({
      backend,
      goal: "envelope goal",
      workspace,
      workingDirectory,
      roles,
      log,
      maxTurns: 2,
      timeoutMs: 1234,
      askHuman: async () => "2. NOT_SATISFIED"
    });
    // dispatch, judge, judge retry, dispatch, builder, forced final
    expect(seen.map((call) => call.agent)).toEqual([
      "supervisor",
      "judge",
      "judge",
      "supervisor",
      "builder",
      "supervisor"
    ]);
    for (const call of seen) {
      expect(call.goal).toBe("envelope goal");
      expect(call.workspace).toBe(workspace);
      expect(call.workingDirectory).toBe(workingDirectory);
      expect(call.roles).toBe(roles);
      expect(call.log).toBe(log);
      expect(call.timeoutMs).toBe(1234);
      expect(call.maxTurns).toBe(2);
    }
    const [dispatch, judge, judgeRetry, , builder, forcedFinal] = seen;
    expect(dispatch.outputSchema).toMatchObject({ properties: { nextAgent: expect.anything() } });
    expect(judge.outputSchema).toMatchObject({ properties: { decision: expect.anything() } });
    expect(judgeRetry.outputSchema).toMatchObject({ properties: { decision: expect.anything() } });
    expect(judgeRetry.task).toContain("Previous output:");
    expect(builder.outputSchema).toBeUndefined();
    expect(forcedFinal.outputSchema).toBeUndefined();
    expect(forcedFinal.task).toContain("The dispatch budget is exhausted.");
  });
  it("forces a final summary when the dispatch budget is exhausted", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-forced-final-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-forced-final-test" });
    const orchestratorTasks: string[] = [];

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        if (params.agent === "supervisor") {
          orchestratorTasks.push(params.task);
          if (params.task.includes("budget is exhausted")) {
            return "Budget summary: partial work landed, verification still pending.";
          }
          return "NEXT_AGENT: builder\nTASK:\nKeep working.";
        }
        return "Still working.";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      maxTurns: 2,
      askHuman: async () => "unused"
    });

    expect(result).toBe("Budget summary: partial work landed, verification still pending.");
    expect(orchestratorTasks.at(-1)).toContain("The dispatch budget is exhausted.");

    const content = await readFile(log.path, "utf8");
    expect(content).toContain("forced final summary after budget exhaustion");
  });

  const validNotSatisfied = JSON.stringify({
    decision: "NOT_SATISFIED",
    reason: "The full eval was never run.",
    modificationDirection: "Run the real API full eval and report macro-F1.",
    instructionToSupervisor: "Dispatch Critic to run the full eval."
  });

  async function runJudgeProtocolCase(options: {
    name: string;
    judgeOutputs: string[];
    askHuman?: (question: string) => Promise<string>;
    autoPassHuman?: boolean;
  }) {
    const workspace = path.join("/private/tmp", `maspl-loop-${options.name}-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: `loop-${options.name}` });
    const calls: Call[] = [];
    const questions: string[] = [];
    let judgeCalls = 0;
    let supervisorCalls = 0;

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        calls.push({ agent: params.agent, task: params.task });
        if (params.agent === "judge") {
          const output = options.judgeOutputs[Math.min(judgeCalls, options.judgeOutputs.length - 1)];
          judgeCalls += 1;
          return output;
        }
        if (params.agent === "supervisor") {
          supervisorCalls += 1;
          if (supervisorCalls === 1) {
            return "NEXT_AGENT: judge\nTASK:\nJudge the result.";
          }
          return "NEXT_AGENT: done\nTASK:\nRun finished.";
        }
        return "agent output";
      }
    };

    const answerQuestion = options.askHuman ?? (async () => "2. NOT_SATISFIED");
    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      autoPassHuman: options.autoPassHuman,
      askHuman: async (question) => {
        questions.push(question);
        return answerQuestion(question);
      }
    });

    const supervisorTasks = calls.filter((call) => call.agent === "supervisor").map((call) => call.task);
    return { result, calls, questions, judgeCalls, supervisorTasks, log, content: await readFile(log.path, "utf8") };
  }

  it("retries a non-JSON Judge verdict once and accepts the compliant retry", async () => {
    const run = await runJudgeProtocolCase({
      name: "judge-retry-accepted",
      judgeOutputs: ["I think the result looks fine overall.", validNotSatisfied]
    });

    expect(run.judgeCalls).toBe(2);
    expect(run.result).toBe("Run finished.");
    expect(run.questions).toHaveLength(0);
    expect(run.content).toContain("Runtime blocked Judge approval");
    expect(run.content).toContain("judgeDecision");

    const retryTask = run.calls.filter((call) => call.agent === "judge")[1]?.task ?? "";
    expect(retryTask).toContain("Previous output:");
    expect(retryTask).toContain("I think the result looks fine overall.");
    expect(retryTask).toContain("Protocol error:");
    expect(retryTask).toContain("Judge protocol for this turn");
    expect(retryTask).not.toContain("Goal:");
    expect(retryTask).not.toContain("Agent outputs so far:");
  });

  it("escalates to the human when Judge stays non-compliant after the retry", async () => {
    const run = await runJudgeProtocolCase({
      name: "judge-escalation",
      judgeOutputs: ["Looks good to me.", "Still only prose."]
    });

    expect(run.judgeCalls).toBe(2);
    expect(run.questions).toHaveLength(1);
    expect(run.questions[0]).toContain("Result summary:");
    expect(run.questions[0]).toContain("1. SATISFIED");
    expect(run.questions[0]).toContain("2. NOT_SATISFIED");
    expect(run.questions[0]).toContain("3. NEED_HUMAN");
    expect(run.questions[0]).toContain("Default if blank: 2. NOT_SATISFIED");
    expect(run.result).toBe("Run finished.");
    expect(run.content).toContain("Runtime blocked Judge approval");
    expect(run.content).not.toContain("judgeDecision");
  });
  it("summarizes the latest Builder and Critic output in the escalation question", async () => {
    const run = await runJudgeProtocolCase({
      name: "judge-escalation-summary",
      judgeOutputs: ["Prose one.", "Prose two."]
    });
    // The fake Supervisor goes straight to the Judge, so there is no producer output yet.
    expect(run.questions[0]).toContain("Result summary:\n(no Builder or Critic output yet)");
  });
  it("feeds the Human's verdict to the Supervisor as the latest decision", async () => {
    const run = await runJudgeProtocolCase({
      name: "judge-escalation-human-satisfied",
      judgeOutputs: ["Prose one.", "Prose two."],
      askHuman: async () => "1. SATISFIED"
    });
    expect(run.result).toBe("Run finished.");
    expect(run.supervisorTasks.at(-1)).toContain(
      "Latest Judge decision: SATISFIED (chosen by the Human after the Judge's output was non-compliant twice)"
    );
    expect(run.content).not.toContain("judgeDecision");
  });
  it("never turns an auto-passed answer into SATISFIED", async () => {
    const run = await runJudgeProtocolCase({
      name: "judge-escalation-auto-pass-satisfied",
      judgeOutputs: ["Prose one.", "Prose two."],
      askHuman: async () => "AUTO-PASS: 1. SATISFIED"
    });
    expect(run.supervisorTasks.at(-1)).not.toContain("Latest Judge decision");
  });

  it("auto-passes the Judge protocol escalation without recording a verdict", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-judge-auto-pass-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-judge-auto-pass" });
    const questions: string[] = [];
    let judgeCalls = 0;
    let supervisorCalls = 0;

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        if (params.agent === "judge") {
          judgeCalls += 1;
          return "No JSON here.";
        }
        if (params.agent === "supervisor") {
          supervisorCalls += 1;
          if (supervisorCalls === 1) {
            return "NEXT_AGENT: judge\nTASK:\nJudge the result.";
          }
          return "NEXT_AGENT: done\nTASK:\nRun finished.";
        }
        return "agent output";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      autoPassHuman: true,
      askHuman: createRuntimeAskHuman({ autoPassHuman: true, log })
    });

    expect(result).toBe("Run finished.");
    expect(judgeCalls).toBe(2);

    const content = await readFile(log.path, "utf8");
    expect(content).toContain("AUTO-PASS: NOT_SATISFIED");
    expect(content).toContain("autoPass");
    expect(content).not.toContain("judgeDecision");
    expect(questions).toHaveLength(0);
  });

  it("records the parsed Judge decision in the session log", async () => {
    const run = await runJudgeProtocolCase({
      name: "judge-decision-log",
      judgeOutputs: [validNotSatisfied]
    });

    expect(run.judgeCalls).toBe(1);
    expect(run.content).toContain("judgeDecision");
    expect(run.content).toContain("NOT_SATISFIED");
    expect(run.content).toContain("Run the real API full eval and report macro-F1.");
    expect(run.content).not.toContain("Runtime blocked Judge approval");
  });

  it("renders the latest Judge decision before the history in the next dispatch prompt", async () => {
    const run = await runJudgeProtocolCase({
      name: "judge-decision-prompt",
      judgeOutputs: [validNotSatisfied]
    });

    const supervisorTasks = run.calls.filter((call) => call.agent === "supervisor").map((call) => call.task);
    expect(supervisorTasks[0]).not.toContain("Latest Judge decision:");

    const nextDispatch = supervisorTasks[1] ?? "";
    const decisionAt = nextDispatch.indexOf("Latest Judge decision: NOT_SATISFIED");
    const historyAt = nextDispatch.indexOf("Agent outputs so far:");
    expect(decisionAt).toBeGreaterThan(-1);
    expect(historyAt).toBeGreaterThan(decisionAt);
    expect(nextDispatch).toContain("- Modification direction: Run the real API full eval and report macro-F1.");
    expect(nextDispatch).toContain("- Instruction to Supervisor: Dispatch Critic to run the full eval.");
  });

  it("does not block a NOT_SATISFIED verdict that cites offline metrics", async () => {
    const run = await runJudgeProtocolCase({
      name: "judge-not-satisfied-offline",
      judgeOutputs: [
        JSON.stringify({
          decision: "NOT_SATISFIED",
          reason: "只有 --no-api 的 offline 结果，overall_metric=0.93 不能作为验收证据。",
          modificationDirection: "Run the real API full eval.",
          instructionToSupervisor: "Dispatch Critic to run the real eval."
        })
      ]
    });

    expect(run.content).not.toContain("VALIDATION_BLOCKED");
  });

  it("leaves Critic prose with sampled error attribution unblocked", async () => {
    const workspace = path.join("/private/tmp", `maspl-loop-critic-sampled-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const roles = parseRolesConfig(defaultRolesYaml);
    const log = await createSessionLog({ workspace, goal: "test", runId: "loop-critic-sampled-test" });

    const backend: AgentBackend = {
      name: "fake",
      async runAgent(params: AgentRunParams) {
        if (params.agent === "supervisor") {
          if (params.task.includes("## 1.")) {
            return "NEXT_AGENT: done\nTASK:\nCritic reported the full eval.";
          }
          return "NEXT_AGENT: critic\nTASK:\nRun the full eval and attribute errors.";
        }
        return "全量 eval 已跑完：macro_f1=0.87，另抽样 300 条错例归因，最弱类为 疑问。";
      }
    };

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("Critic reported the full eval.");
    const content = await readFile(log.path, "utf8");
    expect(content).not.toContain("VALIDATION_BLOCKED");
    expect(content).not.toContain("Runtime blocked Critic Agent output");
  });
});
