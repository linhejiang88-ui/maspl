import { readFile } from "node:fs/promises";
import YAML from "yaml";
import { z } from "zod";
import type { AgentRoleName } from "../backend/types.js";
import type { AgentRole, PermissionMode, RolesConfig } from "../types.js";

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

const agentRoleSchema = z.object({
  prompt: z.string().min(1, "prompt is required"),
  backend: z.enum(["claude", "codex"]).optional(),
  model: z.string().min(1).optional(),
  maxTurns: z.number().int().positive().optional(),
  tools: z.array(z.string().min(1)).optional(),
  permissionMode: permissionModeSchema.optional()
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
      backend: z.enum(["claude", "codex"]).default("claude"),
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
      disallowedTools: z.array(z.string().min(1)).default([])
    })
    .default({
      backend: "claude",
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
      disallowedTools: []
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
            `You are the Judge Agent. Compare the goal, Builder output, and Critic feedback. Decide exactly one:
SATISFIED
Reason: <non-empty reason>

OR

NOT_SATISFIED
Reason: <why the goal or plan is not satisfied>
Modification direction: <what must change and why>
Instruction to Supervisor: <specific next instruction>

OR

NEED_HUMAN
Reason: <why human judgment is required>
Question: <blocking question>
Options:
1. <option and impact>
2. <option and impact>
Default if blank: <default assumption>
Instruction to Supervisor: Ask the human before continuing.`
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
    critic: withDefaultBackend(critic!, "claude"),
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
