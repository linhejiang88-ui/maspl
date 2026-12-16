import os from "node:os";
import path from "node:path";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { resolveProjectWorkspace, runOrel } from "../src/run.js";
import { getBackends } from "../src/backend/index.js";
import { replayRunState } from "../src/orchestration/run-state.js";
import { defaultRolesYaml } from "./helpers/default-roles.js";

vi.mock("../src/backend/index.js", { spy: true });

describe("run options", () => {
  afterEach(() => vi.restoreAllMocks());

  it("requires an explicit resume and extension, and appends to the existing session", async () => {
    const home = await mkdtemp(path.join(os.tmpdir(), "orel-run-options-"));
    vi.spyOn(os, "homedir").mockReturnValue(home);
    const rolesPath = path.join(home, "roles.yaml");
    const backend = { name: "fake", runAgent: vi.fn(async ({ task }: { task: string }) =>
      task.startsWith("Dispatch step 1.") ? '{"nextAgent":"human","task":"confirm"}'
        : task.startsWith("Dispatch step 2.") ? '{"nextAgent":"done","task":"finished"}' : "partial") };
    vi.mocked(getBackends).mockReturnValue({ claude: backend, codex: backend });
    try {
      await writeFile(rolesPath, defaultRolesYaml);
      const options = { taskName: "smoke", rolesPath, workingDirectory: home, autoPassHuman: true };
      const first = await runOrel({ ...options, goal: "test", maxTurns: 1 });
      const before = await readFile(first.logPath, "utf8");
      backend.runAgent.mockClear();
      await expect(runOrel({ ...options, goal: "test" })).rejects.toThrow("--on-existing-run");
      await expect(runOrel({ ...options, onExistingRun: "resume" })).rejects.toThrow("--extend");
      expect(backend.runAgent).not.toHaveBeenCalled();
      const resumed = await runOrel({ ...options, onExistingRun: "resume", extend: 2 });
      expect(resumed.runId).toBe(first.runId);
      const after = await readFile(first.logPath, "utf8");
      expect(after.startsWith(before)).toBe(true);
      const indexes = [...after.matchAll(/^### (\d+)\./gm)].map(match => Number(match[1]));
      expect(indexes).toEqual(indexes.map((_, index) => index + 1));
      expect((await replayRunState(path.dirname(first.logPath)))?.budget.overrides[0]?.added).toBe(2);
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("resolveProjectWorkspace", () => {
  it("uses task_name as the default workspace under the OREL project root", () => {
    const resolved = resolveProjectWorkspace({
      taskName: "review_edu5"
    });

    expect(resolved).toEqual({
      taskName: "review_edu5",
      workspaceRoot: path.join(os.homedir(), ".orel", "project"),
      workspace: path.join(os.homedir(), ".orel", "project", "review_edu5")
    });
  });

  it("rejects task_name values that are not a single path segment", () => {
    expect(() =>
      resolveProjectWorkspace({
        taskName: "../demo"
      })
    ).toThrow("single path segment");
  });
});
