import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import YAML from "yaml";
import { afterAll, describe, expect, it } from "vitest";
import { builtinRolesDir, loadRolesConfig, parseRolesConfig } from "../src/config/roles.js";
import { createRunState } from "../src/orchestration/state.js";
import { replayRunState } from "../src/orchestration/run-state.js";
import { validateResume } from "../src/run.js";
import { describeState } from "../src/tools/interactive-shell.js";
import { defaultRolesRaw, defaultRolesYaml } from "./helpers/default-roles.js";
import type { RunOptions } from "../src/types.js";

const repoRoot = path.resolve(import.meta.dirname, "..");
const rootRolesPath = path.join(repoRoot, "agentroles.yaml");
const presetPath = path.join(repoRoot, "src/roles/agentroles/agentroles_simple_chinese_emo.yaml");

const tempDirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "maspl-roles-refs-"));
  tempDirs.push(dir);
  return dir;
}
afterAll(async () => {
  await Promise.all(tempDirs.map(dir => rm(dir, { recursive: true, force: true })));
});

/** 最小四角色内联配置，用于把某个角色块替换成待测形态。 */
function inlineConfig(overrides: Record<string, string> = {}): string {
  const block = (name: string) =>
    overrides[name] ?? `${name}:\n  description: ${name} desc\n  prompt: ${name} prompt\n`;
  return ["supervisor", "builder", "critic", "judge"].map(block).join("\n");
}

async function writeConfig(dir: string, yaml: string): Promise<string> {
  const file = path.join(dir, "agentroles.yaml");
  await writeFile(file, yaml);
  return file;
}

/** 在临时目录里搭一个最小角色库（rolesDir 显式指向它）。 */
async function makeLib(dir: string): Promise<string> {
  const lib = path.join(dir, "lib");
  for (const role of ["supervisor", "builder", "critic", "judge"]) {
    await mkdir(path.join(lib, role), { recursive: true });
    await writeFile(path.join(lib, role, "prompt.md"), `${role} base prompt\n`);
  }
  return lib;
}

function refConfig(overrides: Record<string, string> = {}): string {
  const block = (name: string) =>
    overrides[name] ?? `${name}:\n  description: ${name} desc\n  role: ${name}\n`;
  return `rolesDir: ./lib\n\n${["supervisor", "builder", "critic", "judge"].map(block).join("\n")}`;
}

describe("builtinRolesDir", () => {
  it("resolves next to the config module, independent of cwd", () => {
    const before = builtinRolesDir();
    expect(path.resolve(before)).toBe(path.join(repoRoot, "src/roles"));
    const cwd = process.cwd();
    try {
      process.chdir(os.tmpdir());
      expect(builtinRolesDir()).toBe(before);
    } finally {
      process.chdir(cwd);
    }
  });
});

describe("loadRolesConfig materialization", () => {
  it("reproduces the pre-change default config byte-for-byte (frozen fixture)", async () => {
    // prompt 正文有意的改动需同步重生成该 fixture：取 loadRolesConfig("agentroles.yaml") 的
    // 返回值覆盖 test/__fixtures__/default-roles.resolved.json，
    // 但 MUST NOT 用它掩盖调度行为变化。
    const fixture = JSON.parse(
      await readFile(path.join(repoRoot, "test/__fixtures__/default-roles.resolved.json"), "utf8")
    );
    const { roles, sources } = await loadRolesConfig(rootRolesPath);
    expect(roles).toStrictEqual(fixture);
    expect(sources.map(entry => entry.ref)).toEqual([
      "agentroles.yaml",
      "supervisor/prompt.md",
      "builder/prompt.md",
      "critic/prompt.md",
      "judge/prompt.md"
    ]);
  });

  it("matches the synchronous inline expansion used by legacy test call sites", async () => {
    const { roles } = await loadRolesConfig(rootRolesPath);
    expect(parseRolesConfig(defaultRolesYaml)).toStrictEqual(roles);
  });

  it("expands role shorthand exactly like promptFile", async () => {
    const viaRole = await loadRolesConfig(rootRolesPath);
    const dir = await tempDir();
    const file = await writeConfig(
      dir,
      inlineConfig({ judge: `judge:\n  description: judge desc\n  promptFile: judge/prompt.md\n` })
    );
    const viaFile = await loadRolesConfig(file);
    expect(viaFile.roles.judge.prompt).toBe(viaRole.roles.judge.prompt);
  });

  it("uses the base verbatim without fragments, including the trailing newline", async () => {
    const { roles } = await loadRolesConfig(rootRolesPath);
    const base = await readFile(path.join(repoRoot, "src/roles/judge/prompt.md"), "utf8");
    expect(roles.judge.prompt).toBe(base);
    expect(base.endsWith("\n")).toBe(true);
  });

  it("composes prepend, base, append in order with blank-line separators", async () => {
    const dir = await tempDir();
    await makeLib(dir);
    await mkdir(path.join(dir, "lib/fragments"), { recursive: true });
    await writeFile(path.join(dir, "lib/fragments/pre.md"), "  PRE fragment  \n");
    const file = await writeConfig(
      dir,
      refConfig({
        builder:
          "builder:\n  description: builder desc\n  role: builder\n" +
          "  promptPrependFile: fragments/pre.md\n  promptAppend: \"POST fragment\"\n"
      })
    );
    const { roles, sources } = await loadRolesConfig(file);
    expect(roles.builder.prompt).toBe("PRE fragment\n\nbuilder base prompt\n\nPOST fragment");
    expect(sources.map(entry => entry.ref)).toContain("fragments/pre.md");
  });

  it("loads the shipped preset as pure orchestration over the task variant prompts", async () => {
    const variants = {
      supervisor: "supervisor/train_bert_supervisor_prompt.md",
      builder: "builder/train_bert_builder_prompt.md",
      critic: "critic/eval_bert_critic_prompt.md",
      judge: "judge/eval_bert_judge_prompt.md"
    } as const;
    const { roles, sources } = await loadRolesConfig(presetPath);
    expect(sources.map(entry => entry.ref)).toEqual(["agentroles_simple_chinese_emo.yaml", ...Object.values(variants)]);
    for (const role of ["supervisor", "builder", "critic", "judge"] as const) {
      expect(roles[role].prompt).toBe(
        await readFile(path.join(repoRoot, "src/roles", variants[role]), "utf8")
      );
    }
    expect(roles.builder.sandboxMode).toBe("danger-full-access");
    expect(roles.supervisor.tools).toEqual([]);
    expect(roles.runtime.maxTurns).toBe(45);
    expect(roles.runtime.requireUpstreamOutput).toBe(true);
    expect(roles.supervisor.description).not.toMatch(/^(You are the|你是)/);
  });

  it("keeps the task variants byte-equal to the example prompts they were extracted from", async () => {
    // examples/ 不动；变体是它的逐字拆解。示例 prompt 有意演进时同步重拆并更新此断言。
    const example = YAML.parse(
      await readFile(path.join(repoRoot, "examples/simple_chinese_emo/agentroles.yaml"), "utf8")
    ) as Record<string, { prompt: string }>;
    const variants = {
      supervisor: "supervisor/train_bert_supervisor_prompt.md",
      builder: "builder/train_bert_builder_prompt.md",
      critic: "critic/eval_bert_critic_prompt.md",
      judge: "judge/eval_bert_judge_prompt.md"
    } as const;
    for (const role of ["supervisor", "builder", "critic", "judge"] as const) {
      expect(await readFile(path.join(repoRoot, "src/roles", variants[role]), "utf8")).toBe(example[role].prompt);
    }
  });
});

describe("reference validation", () => {
  it("rejects unknown role keys with the allowed list", async () => {
    const dir = await tempDir();
    const file = await writeConfig(
      dir,
      inlineConfig({ builder: "builder:\n  description: d\n  prompt: p\n  promptFlie: x.md\n" })
    );
    await expect(loadRolesConfig(file)).rejects.toThrow(/builder.*promptFlie/);
    await expect(loadRolesConfig(file)).rejects.toThrow(/promptFile/);
  });

  it("rejects conflicting base sources instead of silently picking one", async () => {
    const dir = await tempDir();
    const both = await writeConfig(
      dir,
      inlineConfig({ builder: "builder:\n  description: d\n  role: builder\n  prompt: inline\n" })
    );
    await expect(loadRolesConfig(both)).rejects.toThrow(/builder.*role, prompt|builder.*prompt, role/);
    const roleAndFile = path.join(dir, "b.yaml");
    await writeFile(
      roleAndFile,
      inlineConfig({ builder: "builder:\n  description: d\n  role: builder\n  promptFile: builder/prompt.md\n" })
    );
    await expect(loadRolesConfig(roleAndFile)).rejects.toThrow(/role, promptFile/);
  });

  it("requires one base source per role block", async () => {
    const dir = await tempDir();
    const file = await writeConfig(dir, inlineConfig({ critic: "critic:\n  description: d\n" }));
    await expect(loadRolesConfig(file)).rejects.toThrow(/critic requires one of prompt, role, promptFile/);
  });

  it("rejects absolute and home-relative reference paths", async () => {
    const dir = await tempDir();
    for (const value of ["/tmp/builder.md", "~/builder.md"]) {
      const file = path.join(dir, `abs-${Math.random().toString(36).slice(2)}.yaml`);
      await writeFile(
        file,
        inlineConfig({ builder: `builder:\n  description: d\n  promptFile: ${value}\n` })
      );
      await expect(loadRolesConfig(file)).rejects.toThrow(/must be a relative path/);
    }
  });

  it("fails with the resolved absolute path when a referenced file is missing", async () => {
    const dir = await tempDir();
    await makeLib(dir);
    const file = await writeConfig(
      dir,
      refConfig({ builder: "builder:\n  description: d\n  promptFile: builder/nope.md\n" })
    );
    await expect(loadRolesConfig(file)).rejects.toThrow(path.join(dir, "lib/builder/nope.md"));
  });

  it("fails when the composed prompt is blank", async () => {
    const dir = await tempDir();
    await makeLib(dir);
    await writeFile(path.join(dir, "lib/builder/prompt.md"), "  \n\n");
    const file = await writeConfig(dir, refConfig());
    await expect(loadRolesConfig(file)).rejects.toThrow(/builder resolves to an empty prompt/);
  });

  it("rejects inline and file variants of the same fragment together", async () => {
    const dir = await tempDir();
    await makeLib(dir);
    const file = await writeConfig(
      dir,
      refConfig({
        critic: "critic:\n  description: d\n  role: critic\n  promptAppend: a\n  promptAppendFile: x.md\n"
      })
    );
    await expect(loadRolesConfig(file)).rejects.toThrow(/promptAppend and promptAppendFile/);
  });

  it("parseRolesConfig refuses unresolved references with a pointed error", () => {
    expect(() => parseRolesConfig(defaultRolesRaw, "agentroles.yaml")).toThrow(
      /must be resolved by loadRolesConfig/
    );
    expect(() => parseRolesConfig(defaultRolesRaw, "agentroles.yaml")).not.toThrow(/prompt is required/);
  });

  it("keeps examples self-contained: inline configs never read the roles library", async () => {
    const example = path.join(repoRoot, "examples/simple_chinese_emo/agentroles.yaml");
    const { sources } = await loadRolesConfig(example);
    expect(sources.map(entry => entry.ref)).toEqual(["agentroles.yaml"]);
  });
});

describe("roles fingerprint", () => {
  it("is machine-independent: same config, different cwd, same hash", async () => {
    const dir = await tempDir();
    await makeLib(dir);
    const file = await writeConfig(dir, refConfig());
    const first = await loadRolesConfig(file);
    const cwd = process.cwd();
    try {
      process.chdir(dir);
      const second = await loadRolesConfig("agentroles.yaml");
      expect(second.rolesHash).toBe(first.rolesHash);
    } finally {
      process.chdir(cwd);
    }
  });

  it("changes when the reference changes even if the content is identical", async () => {
    const dir = await tempDir();
    await makeLib(dir);
    await writeFile(
      path.join(dir, "lib/judge/loose.md"),
      await readFile(path.join(dir, "lib/judge/prompt.md"), "utf8")
    );
    const a = await loadRolesConfig(await writeConfig(dir, refConfig()));
    const bFile = path.join(dir, "b.yaml");
    await writeFile(
      bFile,
      refConfig({ judge: "judge:\n  description: judge desc\n  promptFile: judge/loose.md\n" })
    );
    const b = await loadRolesConfig(bFile);
    expect(b.roles.judge.prompt).toBe(a.roles.judge.prompt);
    expect(b.rolesHash).not.toBe(a.rolesHash);
  });

  it("changes when a referenced prompt file changes, and resume reports the difference", async () => {
    const dir = await tempDir();
    await makeLib(dir);
    const file = await writeConfig(dir, refConfig());
    const before = await loadRolesConfig(file);
    const state = createRunState(
      {
        runId: "r1",
        goal: "g",
        workingDirectory: dir,
        rolesHash: before.rolesHash,
        rolesSources: before.sources.map(entry => entry.ref)
      },
      30
    );
    const entryBytes = await readFile(file, "utf8");
    await writeFile(path.join(dir, "lib/critic/prompt.md"), "critic base prompt\nextra discipline\n");
    const after = await loadRolesConfig(file);
    expect(await readFile(file, "utf8")).toBe(entryBytes); // 入口一个字节没动
    expect(after.rolesHash).not.toBe(before.rolesHash);
    const options = { taskName: "t", rolesPath: file } as RunOptions;
    expect(() => validateResume(state, options, after.rolesHash)).toThrow(/roles fingerprint/);
    expect(() => validateResume(state, options, before.rolesHash)).not.toThrow();
  });
});

describe("run state roles sources", () => {
  it("replays a legacy snapshot without rolesSources and describes it safely", async () => {
    const dir = await tempDir();
    const legacy = createRunState({ runId: "legacy", goal: "g", workingDirectory: dir, rolesHash: "h" }, 30);
    await writeFile(path.join(dir, "run-state.json"), JSON.stringify(legacy));
    const replayed = await replayRunState(dir);
    expect(replayed?.runId).toBe("legacy");
    expect(replayed?.rolesSources).toBeUndefined();
    expect(replayed?.inconsistent).toBeUndefined();
    expect(() => describeState(replayed!)).not.toThrow();
    expect(describeState(replayed!)).not.toContain("roles sources:");
  });

  it("shows the five config sources for a reference-based run", async () => {
    const { sources } = await loadRolesConfig(rootRolesPath);
    const state = createRunState(
      { runId: "r2", goal: "g", workingDirectory: repoRoot, rolesHash: "h", rolesSources: sources.map(s => s.ref) },
      30
    );
    const text = describeState(state);
    expect(text).toContain("roles sources: agentroles.yaml, supervisor/prompt.md");
    expect(state.rolesSources).toHaveLength(5);
  });
});
