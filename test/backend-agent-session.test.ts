import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { AgentInterruptedError } from "../src/backend/errors.js";
import type { AgentRunParams } from "../src/backend/types.js";
import { createClaudeBackend } from "../src/claude/adapter.js";
import type { ClaudeSdkModule } from "../src/claude/sdk-loader.js";
import { createCodexBackend } from "../src/codex/adapter.js";
import type { CodexSdkModule } from "../src/codex/sdk-loader.js";
import { defaultRolesYaml } from "./helpers/default-roles.js";
import { parseRolesConfig } from "../src/config/roles.js";
import { createSessionLog } from "../src/logging/session-log.js";

describe("backend agent sessions", () => {
  it("reuses one Codex thread per agent during a backend instance", async () => {
    const workspace = path.join("/private/tmp", `orel-codex-session-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    const startedThreads: Array<{ id: string; options?: Record<string, unknown> }> = [];
    let threadIndex = 0;
    const sdk: CodexSdkModule = {
      Codex: class {
        startThread(options?: Record<string, unknown>) {
          threadIndex += 1;
          const id = `thread-${threadIndex}`;
          startedThreads.push({ id, options });
          return {
            id,
            async runStreamed(input: string) {
              return {
                events: asyncIterable([
                  { type: "thread.started", thread_id: id },
                  {
                    type: "item.completed",
                    item: {
                      id: `msg-${id}`,
                      type: "agent_message",
                      text: `ok:${id}:${input.slice(0, 8)}`
                    }
                  },
                  { type: "turn.completed" }
                ])
              };
            }
          };
        }
      }
    };

    const backend = createCodexBackend(sdk);
    const params = await createParams(workspace);

    await backend.runAgent({ ...params, agent: "builder", task: "first builder task" });
    await backend.runAgent({ ...params, agent: "builder", task: "second builder task" });
    await backend.runAgent({ ...params, agent: "critic", task: "critic task" });

    expect(startedThreads.map((thread) => thread.id)).toEqual(["thread-1", "thread-2"]);
    expect(startedThreads[0]?.options?.sandboxMode).toBe("workspace-write");
    expect(startedThreads[1]?.options?.sandboxMode).toBe("workspace-write");
    expect(startedThreads[1]?.options?.networkAccessEnabled).toBe(true);

    const agentSessions = JSON.parse(await readFile(params.log.agentSessionsPath, "utf8"));
    expect(agentSessions.agents.builder.sessionId).toBe("thread-1");
    expect(agentSessions.agents.builder.source).toBe("backend");
    expect(agentSessions.agents.critic.sessionId).toBe("thread-2");
    expect(agentSessions.agents.critic.source).toBe("backend");
  });

  it("generates and serializes a Codex agent session when the SDK has no thread id", async () => {
    const workspace = path.join("/private/tmp", `orel-codex-generated-session-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    const sdk: CodexSdkModule = {
      Codex: class {
        startThread() {
          return {
            id: null,
            async runStreamed() {
              return {
                events: asyncIterable([
                  {
                    type: "item.completed",
                    item: {
                      id: "msg",
                      type: "agent_message",
                      text: "ok"
                    }
                  }
                ])
              };
            }
          };
        }
      }
    };

    const backend = createCodexBackend(sdk);
    const params = await createParams(workspace);

    await backend.runAgent({ ...params, agent: "builder", task: "builder task" });
    await backend.runAgent({ ...params, agent: "builder", task: "second builder task" });

    const agentSessions = JSON.parse(await readFile(params.log.agentSessionsPath, "utf8"));
    expect(agentSessions.agents.builder.sessionId).toContain("orel-");
    expect(agentSessions.agents.builder.source).toBe("generated");
  });

  it("rejects a Codex thread id shared by different agents", async () => {
    const workspace = path.join("/private/tmp", `orel-codex-shared-session-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    const sdk: CodexSdkModule = {
      Codex: class {
        startThread() {
          return {
            id: "shared-thread",
            async runStreamed() {
              return {
                events: asyncIterable([
                  {
                    type: "item.completed",
                    item: {
                      id: "msg",
                      type: "agent_message",
                      text: "ok"
                    }
                  }
                ])
              };
            }
          };
        }
      }
    };

    const backend = createCodexBackend(sdk);
    const params = await createParams(workspace);

    await backend.runAgent({ ...params, agent: "builder", task: "builder task" });
    await expect(backend.runAgent({ ...params, agent: "critic", task: "critic task" })).rejects.toThrow(
      "already owned by builder"
    );
  });

  it("stops Codex when an agent exceeds its turn budget", async () => {
    const workspace = path.join("/private/tmp", `orel-codex-turn-budget-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    const sdk: CodexSdkModule = {
      Codex: class {
        startThread() {
          return {
            id: "budget-thread",
            async runStreamed() {
              return {
                events: asyncIterable([
                  { type: "turn.started" },
                  { type: "turn.completed" },
                  { type: "turn.started" }
                ])
              };
            }
          };
        }
      }
    };

    const backend = createCodexBackend(sdk);
    const params = await createParams(workspace);

    await expect(
      backend.runAgent({
        ...params,
        agent: "builder",
        task: "builder task",
        maxTurns: 1
      })
    ).rejects.toThrow("maxTurns");
  });

  it("runs Codex Builder tasks in workspace-write for any task text", async () => {
    const workspace = path.join("/private/tmp", `orel-codex-builder-sandbox-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    let options: Record<string, unknown> | undefined;
    const sdk: CodexSdkModule = {
      Codex: class {
        startThread(threadOptions?: Record<string, unknown>) {
          options = threadOptions;
          return codexThread("builder-thread", "implemented");
        }
      }
    };

    const backend = createCodexBackend(sdk);
    const params = await createParams(workspace);

    await backend.runAgent({ ...params, agent: "builder", task: "PLAN_ONLY: propose an implementation plan" });

    expect(options?.sandboxMode).toBe("workspace-write");
    expect(options?.networkAccessEnabled).toBe(true);
  });

  it("honors the role sandboxMode when starting a Codex thread", async () => {
    const workspace = path.join("/private/tmp", `orel-codex-role-sandbox-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    let options: Record<string, unknown> | undefined;
    const sdk: CodexSdkModule = {
      Codex: class {
        startThread(threadOptions?: Record<string, unknown>) {
          options = threadOptions;
          return codexThread("role-sandbox-thread", "implemented");
        }
      }
    };

    const backend = createCodexBackend(sdk);
    const params = await createParams(workspace);
    const roles = parseRolesConfig(
      defaultRolesYaml.replace("builder:\n  backend: codex", "builder:\n  backend: codex\n  sandboxMode: danger-full-access")
    );

    await backend.runAgent({ ...params, roles, agent: "builder", task: "builder task" });

    expect(options?.sandboxMode).toBe("danger-full-access");
    expect(options?.networkAccessEnabled).toBe(true);
  });

  it("applies OREL_CODEX_SANDBOX to every Codex agent and logs the override", async () => {
    const workspace = path.join("/private/tmp", `orel-codex-sandbox-env-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    const started: Array<Record<string, unknown>> = [];
    let threadIndex = 0;
    const sdk: CodexSdkModule = {
      Codex: class {
        startThread(threadOptions?: Record<string, unknown>) {
          started.push(threadOptions ?? {});
          threadIndex += 1;
          return codexThread(`sandbox-env-thread-${threadIndex}`, "ok");
        }
      }
    };

    const backend = createCodexBackend(sdk);
    const params = await createParams(workspace);
    process.env.OREL_CODEX_SANDBOX = "danger-full-access";

    try {
      await backend.runAgent({ ...params, agent: "supervisor", task: "dispatch" });
      await backend.runAgent({ ...params, agent: "builder", task: "builder task" });
    } finally {
      delete process.env.OREL_CODEX_SANDBOX;
    }

    expect(started.map((option) => option.sandboxMode)).toEqual([
      "danger-full-access",
      "danger-full-access"
    ]);

    const session = await readFile(params.log.path, "utf8");
    expect(session).toContain('"sandboxModeOverride": "danger-full-access"');
  });

  it("still honours the deprecated MASPL_CODEX_SANDBOX name", async () => {
    const workspace = path.join("/private/tmp", `orel-codex-legacy-env-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    const started: Array<Record<string, unknown>> = [];
    const sdk: CodexSdkModule = {
      Codex: class {
        startThread(threadOptions?: Record<string, unknown>) {
          started.push(threadOptions ?? {});
          return codexThread("legacy-env-thread", "ok");
        }
      }
    };

    const backend = createCodexBackend(sdk);
    const params = await createParams(workspace);
    process.env.MASPL_CODEX_SANDBOX = "danger-full-access";

    try {
      await backend.runAgent({ ...params, agent: "builder", task: "builder task" });
    } finally {
      delete process.env.MASPL_CODEX_SANDBOX;
    }

    expect(started.map((option) => option.sandboxMode)).toEqual(["danger-full-access"]);
  });

  it("rejects an invalid OREL_CODEX_SANDBOX value", async () => {
    const workspace = path.join("/private/tmp", `orel-codex-sandbox-bad-env-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    const sdk: CodexSdkModule = {
      Codex: class {
        startThread() {
          return codexThread("sandbox-bad-env-thread", "ok");
        }
      }
    };

    const backend = createCodexBackend(sdk);
    const params = await createParams(workspace);
    process.env.OREL_CODEX_SANDBOX = "no-sandbox";

    try {
      await expect(backend.runAgent({ ...params, agent: "builder", task: "builder task" })).rejects.toThrow(
        /OREL_CODEX_SANDBOX must be one of/
      );
    } finally {
      delete process.env.OREL_CODEX_SANDBOX;
    }
  });

  it("only logs a reminder when a Codex call runs past timeoutMs", async () => {
    const workspace = path.join("/private/tmp", `orel-codex-long-run-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    let aborted = false;
    const sdk: CodexSdkModule = {
      Codex: class {
        startThread() {
          return {
            id: "long-run-thread",
            async runStreamed(_input: string, options?: { signal?: AbortSignal }) {
              options?.signal?.addEventListener("abort", () => {
                aborted = true;
              });
              await new Promise((resolve) => setTimeout(resolve, 80));
              return {
                events: asyncIterable([
                  { type: "item.completed", item: { id: "msg", type: "agent_message", text: "training done" } }
                ])
              };
            }
          };
        }
      }
    };

    const backend = createCodexBackend(sdk);
    const params = await createParams(workspace);
    const output = await backend.runAgent({ ...params, agent: "builder", task: "train", timeoutMs: 20 });

    expect(output).toBe("training done");
    expect(aborted).toBe(false);
    const content = await readFile(params.log.path, "utf8");
    expect(content).toMatch(/Builder Agent has been running for \d+ min \(reminder every 20 ms from runtime\.timeoutMs; the call is not stopped\)\./);
  });

  it("turns a Codex turn-budget overrun into an AgentInterruptedError", async () => {
    const workspace = path.join("/private/tmp", `orel-codex-max-turns-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    const sdk: CodexSdkModule = {
      Codex: class {
        startThread() {
          return {
            id: "max-turns-thread",
            async runStreamed() {
              return { events: asyncIterable([{ type: "turn.started" }, { type: "turn.started" }]) };
            }
          };
        }
      }
    };

    const backend = createCodexBackend(sdk);
    const params = await createParams(workspace);
    const run = backend.runAgent({ ...params, agent: "builder", task: "train", maxTurns: 1 });

    await expect(run).rejects.toBeInstanceOf(AgentInterruptedError);
    await expect(run).rejects.toMatchObject({ reason: "max-turns", limit: 1 });
  });

  it("runs Codex agents from the provided working directory", async () => {
    const workspace = path.join("/private/tmp", `orel-codex-working-dir-${process.pid}`);
    const workingDirectory = path.join(workspace, "project");
    await mkdir(workingDirectory, { recursive: true });

    let options: Record<string, unknown> | undefined;
    let prompt = "";
    const sdk: CodexSdkModule = {
      Codex: class {
        startThread(threadOptions?: Record<string, unknown>) {
          options = threadOptions;
          return {
            id: "working-dir-thread",
            async runStreamed(input: string) {
              prompt = input;
              return {
                events: asyncIterable([
                  {
                    type: "item.completed",
                    item: {
                      id: "msg",
                      type: "agent_message",
                      text: "ok"
                    }
                  }
                ])
              };
            }
          };
        }
      }
    };

    const backend = createCodexBackend(sdk);
    const params = await createParams(workspace);

    await backend.runAgent({ ...params, workingDirectory, agent: "builder", task: "builder task" });

    expect(options?.workingDirectory).toBe(workingDirectory);
    // The Runtime task already carries Goal and both paths; the adapter only prepends the role prompt.
    expect(prompt).toBe(`${params.roles.builder.prompt}\n\nbuilder task`);
    expect(prompt).not.toContain("Goal:");
    expect(prompt).not.toContain("OREL workspace:");
  });

  it("does not treat prior PLAN_ONLY context as Codex plan-only mode", async () => {
    const workspace = path.join("/private/tmp", `orel-codex-current-task-mode-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    let options: Record<string, unknown> | undefined;
    const sdk: CodexSdkModule = {
      Codex: class {
        startThread(threadOptions?: Record<string, unknown>) {
          options = threadOptions;
          return {
            id: "execute-thread",
            async runStreamed() {
              return {
                events: asyncIterable([
                  {
                    type: "item.completed",
                    item: {
                      id: "msg",
                      type: "agent_message",
                      text: "implemented"
                    }
                  }
                ])
              };
            }
          };
        }
      }
    };

    const backend = createCodexBackend(sdk);
    const params = await createParams(workspace);

    await backend.runAgent({
      ...params,
      agent: "builder",
      task: "Task from Supervisor:\nEXECUTE_APPROVED_PLAN: implement.\n\nPrior output mentioned PLAN_ONLY.",
    });

    expect(options?.sandboxMode).toBe("workspace-write");
    expect(options?.networkAccessEnabled).toBe(true);
  });

  it("rebuilds the Codex Builder thread when the role permissionMode changes the sandbox", async () => {
    const workspace = path.join("/private/tmp", `orel-codex-permission-transition-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    const startedOptions: Array<{ sandboxMode: unknown; networkAccessEnabled: unknown }> = [];
    const resumed: Array<{ id: string; sandboxMode: unknown; networkAccessEnabled: unknown }> = [];
    const sdk: CodexSdkModule = {
      Codex: class {
        startThread(threadOptions?: Record<string, unknown>) {
          startedOptions.push({
            sandboxMode: threadOptions?.sandboxMode,
            networkAccessEnabled: threadOptions?.networkAccessEnabled
          });
          return codexThread("thread-1", "plan");
        }

        resumeThread(id: string, threadOptions?: Record<string, unknown>) {
          resumed.push({
            id,
            sandboxMode: threadOptions?.sandboxMode,
            networkAccessEnabled: threadOptions?.networkAccessEnabled
          });
          return codexThread(id, "implemented");
        }
      }
    };

    const backend = createCodexBackend(sdk);
    const params = await createParams(workspace);
    const readOnlyExec = { ...params.roles, builder: { ...params.roles.builder, permissionMode: "plan" as const } };

    await backend.runAgent({ ...params, roles: readOnlyExec, agent: "builder", task: "propose a plan" });
    await backend.runAgent({ ...params, roles: readOnlyExec, agent: "builder", task: "revise the plan" });
    await backend.runAgent({ ...params, agent: "builder", task: "implement the change" });

    expect(startedOptions).toEqual([{ sandboxMode: "read-only", networkAccessEnabled: false }]);
    expect(resumed).toEqual([{ id: "thread-1", sandboxMode: "workspace-write", networkAccessEnabled: true }]);

    const agentSessions = JSON.parse(await readFile(params.log.agentSessionsPath, "utf8"));
    expect(agentSessions.agents.builder.sessionId).toBe("thread-1");
  });

  it("resumes one Claude session per agent during a backend instance", async () => {
    const workspace = path.join("/private/tmp", `orel-claude-session-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    const resumes: unknown[] = [];
    const sdk: ClaudeSdkModule = {
      async *query(args: { prompt: string; options?: Record<string, unknown> }) {
        resumes.push(args.options?.resume);
        const sessionId = `session-${args.prompt.includes("critic") ? "critic" : "builder"}`;
        yield {
          type: "result",
          subtype: "success",
          session_id: sessionId,
          result: `ok:${sessionId}`
        };
      }
    };

    const backend = createClaudeBackend(sdk);
    const params = await createParams(workspace);

    await backend.runAgent({ ...params, agent: "builder", task: "first builder task" });
    await backend.runAgent({ ...params, agent: "builder", task: "second builder task" });
    await backend.runAgent({ ...params, agent: "critic", task: "critic task" });
    await backend.runAgent({ ...params, agent: "critic", task: "critic again" });

    expect(resumes).toEqual([undefined, "session-builder", undefined, "session-critic"]);

    const agentSessions = JSON.parse(await readFile(params.log.agentSessionsPath, "utf8"));
    expect(agentSessions.agents.builder.sessionId).toBe("session-builder");
    expect(agentSessions.agents.builder.source).toBe("backend");
    expect(agentSessions.agents.critic.sessionId).toBe("session-critic");
    expect(agentSessions.agents.critic.source).toBe("backend");
  });

  it("uses runtime.allowedTools as a hard allowlist for Claude role tools", async () => {
    const workspace = path.join("/private/tmp", `orel-claude-allowlist-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    let allowedTools: unknown;
    const sdk: ClaudeSdkModule = {
      async *query(args: { prompt: string; options?: Record<string, unknown> }) {
        allowedTools = args.options?.allowedTools;
        yield {
          type: "result",
          subtype: "success",
          session_id: "allowlist-session",
          result: "ok"
        };
      }
    };

    const backend = createClaudeBackend(sdk);
    const params = await createParams(workspace);
    params.roles.runtime.allowedTools = ["Read", "Grep"];

    await backend.runAgent({ ...params, agent: "builder", task: "builder task" });

    expect(allowedTools).toEqual(["Read", "Grep"]);
  });

  it("runs Claude Builder tasks with the role permissionMode and full role tools", async () => {
    const workspace = path.join("/private/tmp", `orel-claude-builder-permission-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    let permissionMode: unknown;
    let allowedTools: unknown;
    const sdk: ClaudeSdkModule = {
      async *query(args: { prompt: string; options?: Record<string, unknown> }) {
        permissionMode = args.options?.permissionMode;
        allowedTools = args.options?.allowedTools;
        yield {
          type: "result",
          subtype: "success",
          session_id: "builder-session",
          result: "implemented"
        };
      }
    };

    const backend = createClaudeBackend(sdk);
    const params = await createParams(workspace);

    await backend.runAgent({ ...params, agent: "builder", task: "PLAN_ONLY: propose an implementation plan" });

    expect(permissionMode).toBe("acceptEdits");
    expect(allowedTools).toEqual(["Read", "Grep", "Glob", "Bash", "Edit", "MultiEdit", "Write"]);
  });

  it("applies the Claude permissionMode declared on the role", async () => {
    const workspace = path.join("/private/tmp", `orel-claude-role-permission-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    let permissionMode: unknown;
    const sdk: ClaudeSdkModule = {
      async *query(args: { prompt: string; options?: Record<string, unknown> }) {
        permissionMode = args.options?.permissionMode;
        yield {
          type: "result",
          subtype: "success",
          session_id: "role-permission-session",
          result: "planned"
        };
      }
    };

    const backend = createClaudeBackend(sdk);
    const params = await createParams(workspace);
    const readOnlyExec = { ...params.roles, builder: { ...params.roles.builder, permissionMode: "plan" as const } };

    await backend.runAgent({ ...params, roles: readOnlyExec, agent: "builder", task: "propose a plan" });

    expect(permissionMode).toBe("plan");
  });

  it("runs Claude agents from the provided working directory", async () => {
    const workspace = path.join("/private/tmp", `orel-claude-working-dir-${process.pid}`);
    const workingDirectory = path.join(workspace, "project");
    await mkdir(workingDirectory, { recursive: true });

    let cwd: unknown;
    let permissionMode: unknown;
    let prompt = "";
    const sdk: ClaudeSdkModule = {
      async *query(args: { prompt: string; options?: Record<string, unknown> }) {
        cwd = args.options?.cwd;
        permissionMode = args.options?.permissionMode;
        prompt = args.prompt;
        yield {
          type: "result",
          subtype: "success",
          session_id: "working-dir-session",
          result: "ok"
        };
      }
    };

    const backend = createClaudeBackend(sdk);
    const params = await createParams(workspace);

    await backend.runAgent({ ...params, workingDirectory, agent: "critic", task: "critic task" });

    expect(cwd).toBe(workingDirectory);
    expect(permissionMode).toBe("acceptEdits");
    // The role prompt goes through systemPrompt.append, so the prompt is the Runtime task as-is.
    expect(prompt).toBe("critic task");
  });

  it("does not treat prior PLAN_ONLY context as Claude plan-only mode", async () => {
    const workspace = path.join("/private/tmp", `orel-claude-current-task-mode-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    let permissionMode: unknown;
    let allowedTools: unknown;
    const sdk: ClaudeSdkModule = {
      async *query(args: { prompt: string; options?: Record<string, unknown> }) {
        permissionMode = args.options?.permissionMode;
        allowedTools = args.options?.allowedTools;
        yield {
          type: "result",
          subtype: "success",
          session_id: "execute-session",
          result: "implemented"
        };
      }
    };

    const backend = createClaudeBackend(sdk);
    const params = await createParams(workspace);

    await backend.runAgent({
      ...params,
      agent: "builder",
      task: "Task from Supervisor:\nEXECUTE_APPROVED_PLAN: implement.\n\nPrior output mentioned PLAN_ONLY.",
    });

    expect(permissionMode).toBe("acceptEdits");
    expect(allowedTools).toEqual(["Read", "Grep", "Glob", "Bash", "Edit", "MultiEdit", "Write"]);
  });

  it("generates and serializes a Claude agent session when the SDK returns no session id", async () => {
    const workspace = path.join("/private/tmp", `orel-claude-generated-session-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    const sdk: ClaudeSdkModule = {
      async *query() {
        yield {
          type: "result",
          subtype: "success",
          result: "ok"
        };
      }
    };

    const backend = createClaudeBackend(sdk);
    const params = await createParams(workspace);

    await backend.runAgent({ ...params, agent: "builder", task: "builder task" });
    await backend.runAgent({ ...params, agent: "builder", task: "second builder task" });

    const agentSessions = JSON.parse(await readFile(params.log.agentSessionsPath, "utf8"));
    expect(agentSessions.agents.builder.sessionId).toContain("orel-");
    expect(agentSessions.agents.builder.source).toBe("generated");
  });

  it("rejects a Claude session id shared by different agents", async () => {
    const workspace = path.join("/private/tmp", `orel-claude-shared-session-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    const sdk: ClaudeSdkModule = {
      async *query() {
        yield {
          type: "result",
          subtype: "success",
          session_id: "shared-session",
          result: "ok"
        };
      }
    };

    const backend = createClaudeBackend(sdk);
    const params = await createParams(workspace);

    await backend.runAgent({ ...params, agent: "builder", task: "builder task" });
    await expect(backend.runAgent({ ...params, agent: "critic", task: "critic task" })).rejects.toThrow(
      "already owned by builder"
    );
  });

  it("does not duplicate successful Claude result output after assistant text", async () => {
    const workspace = path.join("/private/tmp", `orel-claude-result-log-${process.pid}`);
    await mkdir(workspace, { recursive: true });

    const finalText = "PROBLEM_FRAMING: critic result";
    const sdk: ClaudeSdkModule = {
      async *query() {
        yield {
          type: "assistant",
          session_id: "critic-session",
          message: {
            id: "msg-1",
            role: "assistant",
            content: [{ type: "text", text: finalText }]
          }
        };
        yield {
          type: "result",
          subtype: "success",
          session_id: "critic-session",
          result: finalText
        };
      }
    };

    const backend = createClaudeBackend(sdk);
    const params = await createParams(workspace);

    await expect(backend.runAgent({ ...params, agent: "critic", task: "critic task" })).resolves.toBe(finalText);

    const content = await readFile(params.log.path, "utf8");
    expect(content.match(/\*\*Output\*\*/g)).toHaveLength(1);
    expect(content.match(/PROBLEM_FRAMING: critic result/g)).toHaveLength(1);
    expect(content).toContain("Claude result received.");
    expect(content).not.toContain('"result": "PROBLEM_FRAMING: critic result"');
  });
});

async function createParams(workspace: string): Promise<Omit<AgentRunParams, "agent" | "task">> {
  const roles = parseRolesConfig(defaultRolesYaml);
  const log = await createSessionLog({
    workspace,
    goal: "test per-agent sessions",
    runId: `session-test-${Math.random().toString(36).slice(2, 8)}`
  });

  return {
    goal: "test per-agent sessions",
    workspace,
    workingDirectory: workspace,
    roles,
    log
  };
}

function asyncIterable<T>(items: T[]): AsyncIterable<T> {
  return {
    async *[Symbol.asyncIterator]() {
      yield* items;
    }
  };
}

function codexThread(id: string, text: string) {
  return {
    id,
    async runStreamed() {
      return {
        events: asyncIterable([
          {
            type: "item.completed",
            item: {
              id: `msg-${id}`,
              type: "agent_message",
              text
            }
          }
        ])
      };
    }
  };
}

describe("codex structured output", () => {
  it("passes a strict-mode outputSchema to the Codex turn options", async () => {
    const workspace = path.join("/private/tmp", `orel-codex-output-schema-${process.pid}`);
    await mkdir(workspace, { recursive: true });
    const turnOptions: Array<Record<string, unknown> | undefined> = [];
    const sdk: CodexSdkModule = {
      Codex: class {
        startThread() {
          return {
            id: "thread-schema",
            async runStreamed(_input: string, options?: Record<string, unknown>) {
              turnOptions.push(options);
              return {
                events: asyncIterable([
                  {
                    type: "item.completed",
                    item: {
                      id: "msg-schema",
                      type: "agent_message",
                      text: '{"nextAgent":"done","task":"ok"}'
                    }
                  }
                ])
              };
            }
          };
        }
      }
    };

    const backend = createCodexBackend(sdk);
    const params = await createParams(workspace);
    const outputSchema = {
      type: "object",
      properties: { nextAgent: { type: "string" }, note: { type: "string" } },
      required: ["nextAgent"]
    };

    const output = await backend.runAgent({
      ...params,
      agent: "supervisor",
      task: "dispatch",
      outputSchema
    });

    expect(output).toBe('{"nextAgent":"done","task":"ok"}');
    expect(turnOptions[0]?.outputSchema).toEqual({
      type: "object",
      properties: { nextAgent: { type: "string" }, note: { type: ["string", "null"] } },
      required: ["nextAgent", "note"],
      additionalProperties: false
    });
  });
});
