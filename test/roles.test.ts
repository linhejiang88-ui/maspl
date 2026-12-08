import { readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { defaultRolesYaml } from "../src/config/default-roles.js";
import { parseRolesConfig } from "../src/config/roles.js";

describe("parseRolesConfig", () => {
  it("parses the default roles file", () => {
    const config = parseRolesConfig(defaultRolesYaml);

    expect(config.supervisor.prompt).toContain("Supervisor Agent");
    expect(config.builder.prompt).toContain("Builder Agent");
    expect(config.critic.description).toContain("Clarifies the user problem");
    expect(config.critic.prompt).toContain("problem clarifier");
    expect(config.critic.prompt).toContain("scope reducer");
    expect(config.critic.prompt).toContain("skeptic");
    expect(config.critic.prompt).toContain("case builder");
    expect(config.critic.permissionMode).toBe("acceptEdits");
    expect(config.critic.prompt).toContain("Output guidance");
    expect(config.critic.prompt).toContain("Write naturally");
    expect(config.critic.prompt).toContain("execute local scripts/tests");
    expect(config.critic.prompt).toContain("network access or external APIs");
    expect(config.critic.prompt).not.toContain("BLOCKING_FINDINGS");
    expect(config.judge.prompt).toContain("Normalize");
    expect(config.critic.prompt).toContain("real external API");
    expect(config.critic.prompt).toContain("full eval set");
    expect(config.critic.prompt).toContain("actual metric artifact or log");
    expect(config.judge.prompt).toContain("produced metric artifact/log");
    expect(config.judge.prompt).toContain("dry-run");
    expect(config.builder.prompt).toContain("CLARIFICATION_BLOCKED");
    expect(config.builder.prompt).toContain("there is no separate planning mode");
    expect(config.builder.prompt).toContain("Inspect what you need, make the changes the task requires");
    expect(config.builder.prompt).toContain("DNS/network access");
    expect(config.builder.prompt).toContain("Do not silently switch to a fallback such as --no-api");
    expect(config.supervisor.prompt).toContain("PERMISSION_BLOCKED");
    expect(config.supervisor.prompt).toContain("Human approval grants permission");
    expect(config.supervisor.prompt).toContain("do not silently downgrade");
    expect(config.judge.prompt).toContain("Judge Agent");
    expect(config.supervisor.tools).toEqual([]);
    expect(config.supervisor.backend).toBe("codex");
    expect(config.builder.backend).toBe("codex");
    expect(config.critic.backend).toBe("codex");
    expect(config.judge.backend).toBe("codex");
    expect(config.runtime.allowedTools).toContain("Read");
    expect(config.runtime.allowedTools).not.toContain("mcp__maspl__ask_human");
  });

  it("ships role prompts without planning-mode instructions", async () => {
    const sources = [
      ["defaultRolesYaml", defaultRolesYaml],
      ["agentroles.yaml", await readFile(path.resolve("agentroles.yaml"), "utf8")],
      ["examples/item_tagging/agentroles.yaml", await readFile(path.resolve("examples/item_tagging/agentroles.yaml"), "utf8")]
    ] as const;

    for (const [name, raw] of sources) {
      expect(raw, name).not.toMatch(/PLAN_ONLY|EXECUTE_APPROVED_PLAN/);
      expect(raw, name).not.toMatch(/Runtime approval gate|runtime Human approval gate/);
    }

    const config = parseRolesConfig(defaultRolesYaml);
    expect(config.supervisor.prompt).toContain("there is no separate planning mode");
    expect(config.supervisor.prompt).toContain('nextAgent "human"');
    expect(config.judge.prompt).not.toContain("PLAN_ONLY");
  });

  it("rejects unknown permissionMode values", () => {
    expect(() =>
      parseRolesConfig(`
supervisor:
  description: dispatch
  prompt: hello
  permissionMode: plan-mode
builder:
  description: execute
  prompt: hello
critic:
  description: critic
  prompt: hello
judge:
  description: judge
  prompt: hello
`)
    ).toThrow(/permissionMode/);
  });

  it("rejects missing required agents", () => {
    expect(() =>
      parseRolesConfig(`
supervisor:
  description: dispatch
  prompt: hello
`)
    ).toThrow(/builder/);
  });

  it("uses the strict Judge protocol for reviewer fallback configs", () => {
    const config = parseRolesConfig(`
main:
  prompt: main agent
reviewer:
  description: reviewer agent
  prompt: reviewer agent
`);

    expect(config.judge.prompt).toContain("modificationDirection");
    expect(config.judge.prompt).toContain("defaultIfBlank");
    expect(config.judge.prompt).toContain("instructionToSupervisor");
  });

  it("fills default per-agent backends when omitted", () => {
    const config = parseRolesConfig(`
supervisor:
  description: dispatch
  prompt: supervisor
builder:
  description: execute
  prompt: builder
critic:
  description: critic
  prompt: critic
judge:
  description: judge
  prompt: judge
`);

    expect(config.supervisor.backend).toBe("codex");
    expect(config.builder.backend).toBe("codex");
    expect(config.critic.backend).toBe("codex");
    expect(config.judge.backend).toBe("codex");
  });

  it("defaults the NEED_HUMAN auto-pass switch to off and parses runtime.autoPassHuman", () => {
    expect(parseRolesConfig(defaultRolesYaml).runtime.autoPassHuman).toBe(false);

    const config = parseRolesConfig(`
runtime:
  autoPassHuman: true
supervisor:
  description: dispatch
  prompt: supervisor
builder:
  description: execute
  prompt: builder
critic:
  description: critic
  prompt: critic
judge:
  description: judge
  prompt: judge
`);

    expect(config.runtime.autoPassHuman).toBe(true);
  });

  it("defaults the upstream-output gate to off and parses runtime.requireUpstreamOutput", () => {
    expect(parseRolesConfig(defaultRolesYaml).runtime.requireUpstreamOutput).toBe(false);

    const config = parseRolesConfig(`
runtime:
  requireUpstreamOutput: true
supervisor:
  description: dispatch
  prompt: supervisor
builder:
  description: execute
  prompt: builder
critic:
  description: critic
  prompt: critic
judge:
  description: judge
  prompt: judge
`);

    expect(config.runtime.requireUpstreamOutput).toBe(true);
  });

  it("parses an optional role sandboxMode", () => {
    const config = parseRolesConfig(`
supervisor:
  description: dispatch
  prompt: supervisor
builder:
  description: execute
  prompt: builder
  permissionMode: acceptEdits
  sandboxMode: danger-full-access
critic:
  description: critic
  prompt: critic
judge:
  description: judge
  prompt: judge
`);

    expect(config.builder.sandboxMode).toBe("danger-full-access");
    expect(config.critic.sandboxMode).toBeUndefined();

    expect(() =>
      parseRolesConfig(`
supervisor:
  description: dispatch
  prompt: supervisor
builder:
  description: execute
  prompt: builder
  sandboxMode: no-sandbox
critic:
  description: critic
  prompt: critic
judge:
  description: judge
  prompt: judge
`)
    ).toThrow(/sandboxMode/);
  });

    it("parses an optional role outputSchema", () => {
    const config = parseRolesConfig(`
supervisor:
  description: dispatch
  prompt: supervisor
builder:
  description: execute
  prompt: builder
  outputSchema:
    type: object
    properties:
      changed_files:
        type: array
        items:
          type: string
critic:
  description: critic
  prompt: critic
judge:
  description: judge
  prompt: judge
`);

    expect(config.builder.outputSchema).toMatchObject({ type: "object" });
    expect(config.critic.outputSchema).toBeUndefined();
    expect(config.judge.outputSchema).toBeUndefined();
  });

  it("rejects a non-object role outputSchema", () => {
    expect(() =>
      parseRolesConfig(`
supervisor:
  description: dispatch
  prompt: supervisor
builder:
  description: execute
  prompt: builder
  outputSchema: return json please
critic:
  description: critic
  prompt: critic
judge:
  description: judge
  prompt: judge
`)
    ).toThrow(/builder\.outputSchema/);
  });

  it("keeps eval example Critic output free-form and judge project facts inside reason", async () => {
    const evalExamples = [
      "examples/item_tagging/agentroles.yaml",
      "examples/simple_chinese_emo/agentroles.yaml"
    ] as const;

    for (const file of evalExamples) {
      const config = parseRolesConfig(await readFile(path.resolve(file), "utf8"));
      expect(config.builder.outputSchema, file).toBeUndefined();
      expect(config.critic.outputSchema, file).toBeUndefined();
      expect(config.critic.prompt, file).toMatch(/does not validate|\u4e0d\u6821\u9a8c/);
      expect(config.critic.prompt, file).toMatch(/evalStatus|not ready to judge/);
      expect(config.critic.prompt, file).toMatch(/error attribution|\u9519\u8bef\u5f52\u56e0/);
      expect(config.judge.prompt, file).toContain("NOT_SATISFIED");
    }

    const emo = parseRolesConfig(
      await readFile(path.resolve("examples/simple_chinese_emo/agentroles.yaml"), "utf8")
    );
    expect(emo.judge.outputSchema).toBeUndefined();
    for (const field of ["adoptedVersion:", "round:", "metrics:"]) {
      expect(emo.judge.prompt, field).toContain(`"reason":"metrics:`);
      expect(emo.judge.prompt, field).toContain(field);
    }
  });
});
