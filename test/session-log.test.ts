import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createSessionLog } from "../src/logging/session-log.js";

const workspace = path.join("/private/tmp", `maspl-test-${process.pid}`);

afterEach(async () => {
  // Left in place intentionally when cleanup fails; /private/tmp is ephemeral.
});

describe("createSessionLog", () => {
  it("records each step as input, output, and result", async () => {
    await mkdir(workspace, { recursive: true });
    const workingDirectory = path.join(workspace, "current-project");
    await mkdir(workingDirectory, { recursive: true });
    const finalResultPath = path.join(workspace, "result.md");
    const log = await createSessionLog({
      workspace,
      workingDirectory,
      finalResultPath,
      goal: "ship it",
      runId: "test-run"
    });

    await log.appendEvent("SDK Message", { type: "result" });
    const generatedSession = await log.registerAgentSession({
      agent: "builder",
      backend: "codex"
    });
    const backendSession = await log.registerAgentSession({
      agent: "critic",
      backend: "claude",
      sessionId: "claude-critic-session"
    });
    await log.writeResult("created app.js\n\nRun with `node app.js`.");
    await log.appendTrace({
      agent: "Judge Agent",
      phase: "handoff",
      status: "completed",
      summary: "Judge Agent returned output to Supervisor.",
      fromAgent: "Judge Agent",
      toAgent: "Supervisor Agent",
      input: `head-${"x".repeat(4_000)}-tail`,
      output: "critic done\n```ts\nconst ok = true;\n```",
      metadata: { judgeDecision: "SATISFIED", judgeFields: { reason: "ok" } }
    });
    await log.appendTrace({
      agent: "Runtime",
      phase: "error",
      status: "failed",
      summary: "Runtime blocked Judge approval.",
      input: "Judge the reviewed result"
    });

    const content = await readFile(log.path, "utf8");
    expect(content).toContain("# MASPL Session test-run");
    expect(content).toContain("ship it");
    expect(content).toContain("## Result Artifact");
    expect(content).toContain("## SDK Message");
    expect(content).toContain('"type": "result"');
    expect(content).not.toContain("Agent Session Registered");

    const [handoff, failure] = content.split("\n### ").slice(1);
    expect(handoff).toMatch(/^1\. Judge Agent\n/);
    expect(handoff).toContain("- result: completed");
    expect(handoff).toContain("- summary: Judge Agent returned output to Supervisor.");
    expect(handoff).toContain("- flow: Judge Agent -> Supervisor Agent");
    expect(handoff).toMatch(/- time: \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\+08:00/);
    expect(handoff).toContain("**Input**");
    expect(handoff).toContain("**Output**");
    expect(handoff).toContain("**Result detail**");
    expect(handoff).toContain(`head-${"x".repeat(4_000)}-tail`);
    expect(handoff).not.toContain("[compressed: omitted");
    expect(handoff).toContain("````");
    expect(handoff).toContain('"judgeDecision": "SATISFIED"');
    expect(handoff).not.toContain("]-[");

    expect(failure).toMatch(/^2\. Runtime\n/);
    expect(failure).toContain("- result: failed");
    expect(failure).toContain("- summary: Runtime blocked Judge approval.");
    expect(failure).toContain("Judge the reviewed result");
    expect(failure).not.toContain("**Output**");
    expect(failure).not.toContain("**Result detail**");

    const result = await readFile(log.resultPath, "utf8");
    const finalResult = await readFile(log.finalResultPath, "utf8");
    expect(finalResult).toBe(result);
    expect(log.finalResultPath).toBe(finalResultPath);
    expect(result).toContain("## Current Working Directory");
    expect(result).toContain(workingDirectory);
    expect(result).toContain("## MASPL Workspace");
    expect(result).toContain(workspace);
    expect(result).toContain("## Final Result Document");
    expect(result).toContain(finalResultPath);
    expect(result).toContain("## Internal Run Result Copy");
    expect(result).toContain(log.resultPath);
    expect(result).toContain("## Output And Usage");
    expect(result).toContain("created app.js");
    expect(result).toContain("## How To Use Or Verify");
    expect(result).toContain(".maspl/runs/test-run/result.md");

    const agentSessions = JSON.parse(await readFile(log.agentSessionsPath, "utf8"));
    expect(agentSessions.agents.builder.sessionId).toBe(generatedSession.sessionId);
    expect(agentSessions.agents.builder.source).toBe("generated");
    expect(agentSessions.agents.critic.sessionId).toBe(backendSession.sessionId);
    expect(agentSessions.agents.critic.source).toBe("backend");
  });

  it("compresses long input but prints the full output", async () => {
    await mkdir(workspace, { recursive: true });
    const log = await createSessionLog({ workspace, goal: "long values", runId: "long-values-test" });
    const longText = `head-${"y".repeat(5_000)}-tail`;

    await log.appendTrace({
      agent: "Supervisor Agent",
      phase: "input",
      status: "started",
      summary: "Runtime started the Supervisor loop.",
      input: longText
    });
    await log.appendTrace({
      agent: "Supervisor Agent",
      phase: "output",
      status: "completed",
      summary: "Supervisor Agent completed the run.",
      output: longText
    });

    const [input, output] = (await readFile(log.path, "utf8")).split("\n### ").slice(1);
    expect(input).toContain("[compressed: omitted");
    expect(output).toContain(longText);
    expect(output).not.toContain("[compressed: omitted");
  });

  it("prints backend session ids once and suppresses generated placeholders", async () => {
    await mkdir(workspace, { recursive: true });
    const log = await createSessionLog({
      workspace,
      goal: "session logging",
      runId: "session-print-test"
    });
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let sessionLines: string[] = [];

    try {
      await log.registerAgentSession({
        agent: "critic",
        backend: "claude"
      });
      await log.registerAgentSession({
        agent: "critic",
        backend: "claude",
        sessionId: "real-critic-session"
      });
      await log.registerAgentSession({
        agent: "critic",
        backend: "claude",
        sessionId: "real-critic-session"
      });
      sessionLines = consoleLog.mock.calls
        .map((call) => String(call[0]))
        .filter((line) => line.includes("]-[Critic Agent]-[session]-["));
    } finally {
      consoleLog.mockRestore();
    }

    expect(sessionLines).toEqual([expect.stringContaining("real-critic-session")]);
    expect(sessionLines[0]).not.toContain("maspl-session-print-test-critic");
  });

  it("skips SDK lifecycle events that carry neither input nor output", async () => {
    await mkdir(workspace, { recursive: true });
    const log = await createSessionLog({
      workspace,
      goal: "quiet progress",
      runId: "quiet-progress-test"
    });
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);

    try {
      await log.appendTrace({
        agent: "Builder Agent",
        phase: "progress",
        status: "started",
        summary: "Codex thread started.",
        metadata: { type: "thread.started", thread_id: "thread-1" }
      });
      await log.appendTrace({
        agent: "Builder Agent",
        phase: "progress",
        status: "completed",
        summary: "Codex item update: reasoning",
        metadata: { id: "item_1", type: "reasoning" }
      });
      await log.appendTrace({
        agent: "Claude SDK",
        phase: "progress",
        status: "running",
        summary: "Claude system event: init",
        metadata: { type: "system", subtype: "init" }
      });
      expect(consoleLog.mock.calls).toHaveLength(0);
    } finally {
      consoleLog.mockRestore();
    }

    const content = await readFile(log.path, "utf8");
    expect(content).not.toContain("Codex thread started.");
    expect(content).not.toContain("Codex item update: reasoning");
    expect(content).not.toContain("Claude system event: init");
  });

  it("records a command once it completes instead of while it is in progress", async () => {
    await mkdir(workspace, { recursive: true });
    const log = await createSessionLog({ workspace, goal: "commands", runId: "command-test" });
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let lines: string[] = [];

    try {
      await log.appendTrace({
        agent: "Builder Agent",
        phase: "progress",
        status: "running",
        summary: "Command in_progress: ls",
        input: "ls",
        output: "",
        metadata: { itemId: "item_1", exitCode: null }
      });
      await log.appendTrace({
        agent: "Builder Agent",
        phase: "progress",
        status: "completed",
        summary: "Command completed: ls",
        input: "ls",
        output: "app.js",
        metadata: { itemId: "item_1", exitCode: 0 }
      });
      lines = consoleLog.mock.calls.flatMap((call) => String(call[0]).split("\n"));
    } finally {
      consoleLog.mockRestore();
    }

    const content = await readFile(log.path, "utf8");
    expect(content.match(/\n### /g)).toHaveLength(1);
    expect(content).toContain("### 1. Builder Agent");
    expect(content).toContain("- result: completed");
    expect(content).toContain("ls");
    expect(content).toContain("app.js");
    expect(content).toContain('"exitCode": 0');
    expect(content).not.toContain("in_progress");
    expect(lines).toEqual([
      expect.stringContaining("]-[Builder Agent]-[input]-[ls]"),
      expect.stringContaining("]-[Builder Agent]-[output]-[app.js]"),
      expect.stringContaining("]-[Builder Agent]-[result]-[completed]")
    ]);
  });

  it("does not repeat a long input inside the summary", async () => {
    await mkdir(workspace, { recursive: true });
    const log = await createSessionLog({ workspace, goal: "short summary", runId: "short-summary-test" });
    const command = `python3 train.py --epochs ${"x".repeat(60)}`;

    await log.appendTrace({
      agent: "Builder Agent",
      phase: "progress",
      status: "failed",
      summary: `Command failed: ${command}`,
      input: command,
      output: "boom"
    });

    const content = await readFile(log.path, "utf8");
    expect(content).toContain("- summary: Command failed: …\n");
    expect(content).toContain(`\n${command}\n`);
    expect(content).toContain("boom");
  });

  it("keeps notices without input or output as result-only steps", async () => {
    await mkdir(workspace, { recursive: true });
    const log = await createSessionLog({ workspace, goal: "notices", runId: "notice-test" });
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let lines: string[] = [];
    const reminder = "Builder Agent has been running for 3 min (reminder every 20 ms from runtime.timeoutMs; the call is not stopped).";

    try {
      await log.appendTrace({
        agent: "Builder Agent",
        phase: "progress",
        status: "running",
        summary: reminder
      });
      lines = consoleLog.mock.calls.flatMap((call) => String(call[0]).split("\n"));
    } finally {
      consoleLog.mockRestore();
    }

    expect(lines).toEqual([expect.stringContaining(`]-[Builder Agent]-[result]-[${reminder}]`)]);
    const content = await readFile(log.path, "utf8");
    expect(content).toContain("- result: running");
    expect(content).toContain(`- summary: ${reminder}`);
  });

  it("prints input, output, and result lines in realtime output", async () => {
    await mkdir(workspace, { recursive: true });
    const log = await createSessionLog({
      workspace,
      goal: "realtime lines",
      runId: "realtime-lines-test"
    });
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let lines: string[] = [];

    try {
      await log.appendTrace({
        agent: "Builder Agent",
        phase: "output",
        status: "completed",
        summary: "Builder produced output.",
        output: "done"
      });
      lines = consoleLog.mock.calls.flatMap((call) => String(call[0]).split("\n"));
    } finally {
      consoleLog.mockRestore();
    }

    expect(lines).toEqual([
      expect.stringMatching(/^\- \[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\+08:00\]-\[Builder Agent\]-\[output\]-\[done\]$/),
      expect.stringMatching(/^\- \[\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\+08:00\]-\[Builder Agent\]-\[result\]-\[completed\]$/)
    ]);
  });

  it("prints failures as a failed result in realtime output", async () => {
    await mkdir(workspace, { recursive: true });
    const log = await createSessionLog({
      workspace,
      goal: "foreground errors",
      runId: "foreground-error-test"
    });
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    let lines: string[] = [];

    try {
      await log.appendTrace({
        agent: "Runtime",
        phase: "error",
        status: "failed",
        summary: "Runtime blocked Judge approval because Judge output did not satisfy the required protocol.",
        input: "Judge the reviewed result"
      });
      lines = consoleLog.mock.calls.flatMap((call) => String(call[0]).split("\n"));
    } finally {
      consoleLog.mockRestore();
    }

    expect(lines).toEqual([
      expect.stringContaining("]-[Runtime]-[input]-[Judge the reviewed result]"),
      expect.stringContaining(
        "]-[Runtime]-[result]-[failed: Runtime blocked Judge approval because Judge output did not satisfy the required protocol.]"
      )
    ]);

    const content = await readFile(log.path, "utf8");
    expect(content).toContain("Runtime blocked Judge approval");
    expect(content).toContain("Judge the reviewed result");
  });

  it("does not omit short realtime previews", async () => {
    await mkdir(workspace, { recursive: true });
    const log = await createSessionLog({
      workspace,
      goal: "short preview",
      runId: "short-preview-test"
    });
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const shortInput = `Critic output ${"x".repeat(134)} done.`;
    let lines: string[] = [];

    try {
      await log.appendTrace({
        agent: "Runtime",
        phase: "input",
        status: "running",
        summary: "Runtime received short input.",
        input: shortInput
      });
      lines = consoleLog.mock.calls.flatMap((call) => String(call[0]).split("\n"));
    } finally {
      consoleLog.mockRestore();
    }

    const inputLine = lines.find((line) => line.includes("]-[Runtime]-[input]-[")) ?? "";
    expect(inputLine).toContain(shortInput);
    expect(inputLine).not.toContain("[omitted");
  });

  it("prints handoff input and output in realtime without omission", async () => {
    await mkdir(workspace, { recursive: true });
    const log = await createSessionLog({
      workspace,
      goal: "full handoff",
      runId: "full-handoff-test"
    });
    const consoleLog = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const longInput = `head-${"x".repeat(4_000)}-tail`;
    const longOutput = `out-${"y".repeat(4_000)}-end`;
    let lines: string[] = [];
    try {
      await log.appendTrace({
        agent: "Supervisor Agent",
        phase: "handoff",
        status: "completed",
        summary: "Supervisor delegated to Builder Agent.",
        fromAgent: "Supervisor Agent",
        toAgent: "Builder Agent",
        input: longInput,
        output: longOutput
      });
      lines = consoleLog.mock.calls.flatMap((call) => String(call[0]).split("\n"));
    } finally {
      consoleLog.mockRestore();
    }
    expect(lines.some((line) => line.includes(`]-[Supervisor Agent]-[input]-[Supervisor Agent -> Builder Agent ${longInput}]`))).toBe(true);
    expect(lines.some((line) => line.includes(`]-[Supervisor Agent]-[output]-[${longOutput}]`))).toBe(true);
    expect(lines.some((line) => line.includes("]-[Supervisor Agent]-[result]-[completed]"))).toBe(true);
    expect(lines.some((line) => line.includes("[omitted"))).toBe(false);
  });
});
