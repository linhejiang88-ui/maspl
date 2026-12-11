import { mkdir } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getBackend } from "../src/backend/index.js";
import { BackendTransientError, normalizeBackendError, PermissionBlockedError } from "../src/backend/errors.js";
import type { AgentRunParams } from "../src/backend/types.js";
import { createClaudeBackend } from "../src/claude/adapter.js";
import type { ClaudeSdkModule } from "../src/claude/sdk-loader.js";
import { createCodexBackend } from "../src/codex/adapter.js";
import type { CodexSdkModule } from "../src/codex/sdk-loader.js";
import { parseRolesConfig } from "../src/config/roles.js";
import { createSessionLog } from "../src/logging/session-log.js";
import { defaultRolesYaml } from "./helpers/default-roles.js";

describe("getBackend", () => {
  it("resolves supported backends", () => {
    expect(getBackend("claude").name).toBe("claude");
    expect(getBackend("codex").name).toBe("codex");
  });
});

describe("provider error classification", () => {
  it.each([
    [401, "authentication required"],
    [403, "quota information is forbidden"],
    [undefined, "OAuth token expired"],
    [undefined, "API key not allowed for this workspace"]
  ])("keeps credential failure %j fatal", (status, message) => {
    const error = Object.assign(new Error(message), { status });
    expect(normalizeBackendError(error)).toBe(error);
  });

  it("distinguishes quota from an explicit sandbox denial", () => {
    const quota = Object.assign(new Error("access denied by quota"), { status: 429 });
    expect(normalizeBackendError(quota)).toBeInstanceOf(BackendTransientError);
    expect(normalizeBackendError(Object.assign(new Error("sandbox denied write"), { status: 403 })))
      .toBeInstanceOf(PermissionBlockedError);
  });

  // provider 过载/临时故障与网络抖动应归为可重试：交互模式停在命令行等待 retry，
  // 而不是被当作致命错误结束整轮运行。真实崩溃与鉴权错误仍保持 fatal。
  it("treats capacity, overload, and connection failures as transient", () => {
    const retryable = [
      new Error("We’re currently experiencing high demand, which may cause temporary errors."),
      new Error("HTTP 503 Service Unavailable: server is busy, try again later"),
      new Error("Reconnecting... 1/5 (stream disconnected before completion)"),
      Object.assign(new Error("socket closed"), { code: "ECONNREFUSED" })
    ];
    for (const error of retryable) {
      expect(normalizeBackendError(error)).toBeInstanceOf(BackendTransientError);
    }
    expect(normalizeBackendError(new Error("backend crashed"))).not.toBeInstanceOf(BackendTransientError);
  });

  // 即便被包在 stream disconnected 里，模型名不存在这类语义配置错误也必须保持 fatal，
  // 否则非交互模式会对一个永远修不好的原因空耗退避重试。
  it("keeps an unrecoverable model-config error fatal even when wrapped in a stream drop", () => {
    expect(normalizeBackendError(new Error(
      "Reconnecting... 1/5 (stream disconnected before completion: Model not found: qwen3-coder-plus)")))
      .not.toBeInstanceOf(BackendTransientError);
  });
});

describe("permission error normalization", () => {
  it("turns a Claude permission denial into PermissionBlockedError", async () => {
    const sdk: ClaudeSdkModule = {
      async *query() {
        throw new Error("permission denied: cannot edit files outside the workspace");
      }
    };

    await expect(
      createClaudeBackend(sdk).runAgent({
        ...(await createParams("claude-permission")),
        agent: "builder",
        task: "write"
      })
    ).rejects.toBeInstanceOf(PermissionBlockedError);
  });

  it("turns a Codex sandbox denial into PermissionBlockedError", async () => {
    const sdk: CodexSdkModule = {
      Codex: class {
        startThread() {
          return {
            id: "thread-1",
            async runStreamed() {
              throw new Error("operation not permitted: sandbox denied the write");
            }
          };
        }
      }
    };

    await expect(
      createCodexBackend(sdk).runAgent({
        ...(await createParams("codex-permission")),
        agent: "builder",
        task: "write"
      })
    ).rejects.toBeInstanceOf(PermissionBlockedError);
  });

  it("leaves unrelated failures as plain errors", async () => {
    const sdk: ClaudeSdkModule = {
      async *query() {
        throw new Error("connection reset by peer");
      }
    };

    const error = await createClaudeBackend(sdk)
      .runAgent({ ...(await createParams("claude-network")), agent: "builder", task: "write" })
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PermissionBlockedError);
  });

  // 配额、鉴权、计费错误与"沙箱拒绝"只共享 denied / not allowed 这类泛用词。
  // 误判会让 Runtime 把不可恢复的故障记成 blocked 继续运行，所以必须原样抛出。
  it.each([
    ["quota", "HTTP 429 Too Many Requests: access denied by quota"],
    ["api key", "API key not allowed for this workspace"],
    ["plan", "model claude-x not allowed on this plan"],
    ["forbidden", "Request forbidden by administrative rules"],
    ["approval", "OAuth token expired, approval required"],
    ["credit", "Your credit balance is too low"]
  ])("leaves a %s failure as a plain error", async (_label, message) => {
    const sdk: ClaudeSdkModule = {
      async *query() {
        throw new Error(message);
      }
    };

    const error = await createClaudeBackend(sdk)
      .runAgent({ ...(await createParams(`claude-${_label}`)), agent: "builder", task: "write" })
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(Error);
    expect(error).not.toBeInstanceOf(PermissionBlockedError);
  });

  it("keeps the original error as cause", async () => {
    class ProviderError extends Error {
      readonly status = 403;
      constructor(message: string) {
        super(message);
        this.name = "ProviderError";
      }
    }
    const sdk: ClaudeSdkModule = {
      async *query() {
        throw new ProviderError("operation not permitted: sandbox denied the write");
      }
    };

    const error = await createClaudeBackend(sdk)
      .runAgent({ ...(await createParams("claude-cause")), agent: "builder", task: "write" })
      .catch((thrown: unknown) => thrown);

    expect(error).toBeInstanceOf(PermissionBlockedError);
    const cause = (error as PermissionBlockedError).cause;
    expect(cause).toBeInstanceOf(ProviderError);
    expect((cause as ProviderError).status).toBe(403);
    expect((cause as Error).name).toBe("ProviderError");
  });
});

async function createParams(name: string): Promise<Omit<AgentRunParams, "agent" | "task">> {
  const workspace = path.join("/private/tmp", `maspl-backend-${name}-${process.pid}`);
  await mkdir(workspace, { recursive: true });
  const log = await createSessionLog({ workspace, goal: "test", runId: name });
  return {
    goal: "test",
    workspace,
    workingDirectory: workspace,
    roles: parseRolesConfig(defaultRolesYaml),
    log
  };
}
