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
    expect(config.critic.backend).toBe("claude");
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
    expect(config.supervisor.prompt).toContain("NEXT_AGENT: human");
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

    expect(config.judge.prompt).toContain("Modification direction");
    expect(config.judge.prompt).toContain("Default if blank");
    expect(config.judge.prompt).toContain("Instruction to Supervisor");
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
    expect(config.critic.backend).toBe("claude");
    expect(config.judge.backend).toBe("codex");
  });
});
