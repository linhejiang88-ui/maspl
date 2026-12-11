import { readFile } from "node:fs/promises";
import YAML from "yaml";
import { z } from "zod";
import type { AgentRoleName } from "../backend/types.js";
import type { AgentRole, PermissionMode, RolesConfig } from "../types.js";

const defaultRetryPolicy = {
  maxAttemptsPerStep: 3,
  backoffMs: [30_000, 120_000, 300_000],
  circuitThreshold: 3
};

export function resolvePermissionMode(role: AgentRole, agent: AgentRoleName): PermissionMode {
  return role.permissionMode ?? defaultPermissionModeForAgent(agent);
}

function defaultPermissionModeForAgent(agent: AgentRoleName): PermissionMode {
  return agent === "builder" || agent === "critic" ? "acceptEdits" : "plan";
}

const permissionModeSchema = z.enum([
  "default",
  "dontAsk",
  "acceptEdits",
  "bypassPermissions",
  "plan"
]);

const codexSandboxModeSchema = z.enum(["read-only", "workspace-write", "danger-full-access"]);

const agentRoleSchema = z.object({
  prompt: z.string().min(1, "prompt is required"),
  backend: z.enum(["claude", "codex"]).optional(),
  model: z.string().min(1).optional(),
  maxTurns: z.number().int().positive().optional(),
  tools: z.array(z.string().min(1)).optional(),
  permissionMode: permissionModeSchema.optional(),
  sandboxMode: codexSandboxModeSchema.optional(),
  outputSchema: z.record(z.string(), z.unknown()).optional()
});

const rolesConfigSchema = z.object({
  version: z.number().int().positive().default(1),
  supervisor: agentRoleSchema
    .extend({
      description: z.string().min(1, "supervisor.description is required")
    })
    .optional(),
  builder: agentRoleSchema
    .extend({
      description: z.string().min(1, "builder.description is required")
    })
    .optional(),
  critic: agentRoleSchema
    .extend({
      description: z.string().min(1, "critic.description is required")
    })
    .optional(),
  judge: agentRoleSchema
    .extend({
      description: z.string().min(1, "judge.description is required")
    })
    .optional(),
  main: agentRoleSchema.optional(),
  reviewer: agentRoleSchema
    .extend({
      description: z.string().min(1, "reviewer.description is required")
    })
    .optional(),
  runtime: z
    .object({
      backend: z.enum(["claude", "codex"]).default("codex"),
      timeoutMs: z.number().int().positive().default(1_800_000),
      maxTurns: z.number().int().positive().default(30),
      allowedTools: z.array(z.string().min(1)).default([
        "Read",
        "Grep",
        "Glob",
        "Bash",
        "Edit",
        "MultiEdit",
        "Write"
      ]),
      disallowedTools: z.array(z.string().min(1)).default([]),
      autoPassHuman: z.boolean().default(false),
      requireUpstreamOutput: z.boolean().default(false),
      contextMode: z.enum(["full", "manifest"]).default("full"),
      manifestRecentK: z.number().int().positive().default(3),
      retryPolicy: z.object({
        maxAttemptsPerStep: z.number().int().positive().default(defaultRetryPolicy.maxAttemptsPerStep),
        backoffMs: z.array(z.number().int().nonnegative()).min(1).default(defaultRetryPolicy.backoffMs),
        circuitThreshold: z.number().int().positive().default(defaultRetryPolicy.circuitThreshold)
      }).default(defaultRetryPolicy)
    })
    .default({
      backend: "codex",
      timeoutMs: 1_800_000,
      maxTurns: 30,
      allowedTools: [
        "Read",
        "Grep",
        "Glob",
        "Bash",
        "Edit",
        "MultiEdit",
        "Write"
      ],
      disallowedTools: [],
      autoPassHuman: false,
      requireUpstreamOutput: false,
      contextMode: "full",
      manifestRecentK: 3,
      retryPolicy: defaultRetryPolicy
    })
});

export async function loadRolesConfig(path: string): Promise<RolesConfig> {
  const raw = await readFile(path, "utf8");
  return parseRolesConfig(raw, path);
}

export function parseRolesConfig(raw: string, source = "agentroles.yaml"): RolesConfig {
  let parsed: unknown;
  try {
    parsed = YAML.parse(raw);
  } catch (error) {
    throw new Error(`Failed to parse ${source}: ${formatError(error)}`);
  }

  const result = rolesConfigSchema.safeParse(parsed);
  if (!result.success) {
    const issues = result.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
    throw new Error(`Invalid ${source}: ${issues}`);
  }

  return normalizeRolesConfig(result.data, source);
}

type ParsedRolesConfig = z.infer<typeof rolesConfigSchema>;

function normalizeRolesConfig(config: ParsedRolesConfig, source: string): RolesConfig {
  const supervisor =
    config.supervisor ??
    (config.main
      ? {
          ...config.main,
          description: "Dispatches work across Builder, Critic, Judge, and Human."
        }
      : undefined);
  const builder =
    config.builder ??
    (config.main
      ? {
          ...config.main,
          description: "Executes the assigned task and produces artifacts."
        }
      : undefined);
  const critic =
    config.critic ??
    (config.reviewer
      ? {
          ...config.reviewer,
          description: config.reviewer.description
        }
      : undefined);
  const judge =
    config.judge ??
    (config.reviewer
      ? {
          ...config.reviewer,
          description: "Judges whether Builder output satisfies the goal given Critic feedback.",
          prompt:
            `You are the Judge Agent. Compare the goal, Builder output, and Critic feedback. Decide exactly one and respond with a single JSON object:
{"decision":"SATISFIED","reason":"<non-empty reason>"}

OR

{"decision":"NOT_SATISFIED","reason":"<why the goal or plan is not satisfied>","modificationDirection":"<what must change and why>","instructionToSupervisor":"<specific next instruction>"}

OR

{"decision":"NEED_HUMAN","reason":"<why human judgment is required>","question":"<blocking question>","options":["1. <option and impact>","2. <option and impact>"],"defaultIfBlank":"<default assumption>","instructionToSupervisor":"Ask the human before continuing."}`
        }
      : undefined);

  const missing = [
    ["supervisor", supervisor],
    ["builder", builder],
    ["critic", critic],
    ["judge", judge]
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);

  if (missing.length > 0) {
    throw new Error(`Invalid ${source}: missing required agents: ${missing.join(", ")}`);
  }

  return {
    version: config.version,
    supervisor: withDefaultBackend(supervisor!, "codex"),
    builder: withDefaultBackend(builder!, "codex"),
    critic: withDefaultBackend(critic!, "codex"),
    judge: withDefaultBackend(judge!, "codex"),
    runtime: config.runtime
  };
}

function withDefaultBackend<T extends { backend?: "claude" | "codex" }>(role: T, backend: "claude" | "codex"): T {
  return {
    ...role,
    backend: role.backend ?? backend
  };
}

function formatError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
