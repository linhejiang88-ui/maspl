import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { z } from "zod";
import type { AgentRoleName } from "../backend/types.js";
import type { AgentRole, LoadedRoles, PermissionMode, RolesConfig, RolesSource } from "../types.js";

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

// ---------------------------------------------------------------------------
// 角色 prompt 引用（role / promptFile / promptPrepend(File) / promptAppend(File)）
// ---------------------------------------------------------------------------

const roleBlockNames = ["supervisor", "builder", "critic", "judge", "main", "reviewer"] as const;
type RoleBlockName = (typeof roleBlockNames)[number];

const roleRefKeys = [
  "role",
  "promptFile",
  "promptPrepend",
  "promptPrependFile",
  "promptAppend",
  "promptAppendFile"
] as const;

const allowedRoleKeys = [
  "prompt",
  "backend",
  "model",
  "maxTurns",
  "tools",
  "permissionMode",
  "sandboxMode",
  "outputSchema",
  "description",
  ...roleRefKeys
];

/**
 * 随包内置角色目录：由本模块位置推导（src/config → src/roles，dist/config → dist/roles），
 * 与 process.cwd() 无关——maspl run 的 cwd 是用户工程目录，不是包安装位置。
 */
export function builtinRolesDir(): string {
  return fileURLToPath(new URL("../roles/", import.meta.url));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function roleBlocks(parsed: unknown): [RoleBlockName, Record<string, unknown>][] {
  if (!isRecord(parsed)) return [];
  return roleBlockNames.flatMap((name) => {
    const block = parsed[name];
    return isRecord(block) ? [[name, block] as [RoleBlockName, Record<string, unknown>]] : [];
  });
}

/** 相对引用值校验：拒绝绝对路径与 ~ 前缀（机器相关路径会把同一配置裂成两个指纹身份）。 */
function assertRelativeRef(value: string, where: string, source: string): void {
  if (path.isAbsolute(value) || value === "~" || value.startsWith("~/")) {
    throw new Error(`Invalid ${source}: ${where} must be a relative path, got: ${value}`);
  }
}

/** 键白名单 + 基座三选一互斥。未知键必须报错，不能靠 zod 静默剥离。 */
function assertRoleBlocks(parsed: unknown, source: string): void {
  for (const [name, block] of roleBlocks(parsed)) {
    for (const key of Object.keys(block)) {
      if (!allowedRoleKeys.includes(key)) {
        throw new Error(
          `Invalid ${source}: ${name} has unknown key "${key}". Allowed keys: ${allowedRoleKeys.join(", ")}`
        );
      }
    }
    const baseKeys = ["prompt", "role", "promptFile"].filter((key) => block[key] !== undefined);
    if (baseKeys.length > 1) {
      throw new Error(
        `Invalid ${source}: ${name} declares multiple prompt sources (${baseKeys.join(", ")}); use exactly one of prompt, role, promptFile`
      );
    }
    if (baseKeys.length === 0) {
      throw new Error(`Invalid ${source}: ${name} requires one of prompt, role, promptFile`);
    }
    if (block.role !== undefined && !roleBlockNames.includes(block.role as RoleBlockName)) {
      throw new Error(
        `Invalid ${source}: ${name}.role must be one of ${roleBlockNames.join(", ")}, got: ${String(block.role)}`
      );
    }
    for (const [inline, file] of [
      ["promptPrepend", "promptPrependFile"],
      ["promptAppend", "promptAppendFile"]
    ] as const) {
      if (block[inline] !== undefined && block[file] !== undefined) {
        throw new Error(`Invalid ${source}: ${name} declares both ${inline} and ${file}; use one`);
      }
    }
    for (const key of ["promptFile", "promptPrependFile", "promptAppendFile"] as const) {
      const value = block[key];
      if (value !== undefined) {
        if (typeof value !== "string" || !value.trim()) {
          throw new Error(`Invalid ${source}: ${name}.${key} must be a non-empty relative path`);
        }
        assertRelativeRef(value, `${name}.${key}`, source);
      }
    }
    for (const key of ["promptPrepend", "promptAppend"] as const) {
      if (block[key] !== undefined && typeof block[key] !== "string") {
        throw new Error(`Invalid ${source}: ${name}.${key} must be a string`);
      }
    }
  }
}

/** parseRolesConfig 的前置守卫：引用键必须先经 loadRolesConfig 物化。 */
function assertNoUnresolvedRefs(parsed: unknown, source: string): void {
  for (const [name, block] of roleBlocks(parsed)) {
    for (const key of roleRefKeys) {
      if (block[key] !== undefined) {
        throw new Error(`Invalid ${source}: ${name}.${key} must be resolved by loadRolesConfig`);
      }
    }
  }
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * 读取一个被引用的 prompt / 片段文件。失败信息带解析后的绝对路径；
 * 绝不回退为空 prompt 或内置默认正文。
 */
async function readRefFile(
  rolesDir: string,
  ref: string,
  where: string,
  source: string
): Promise<{ absPath: string; text: string }> {
  const absPath = path.resolve(rolesDir, ref);
  let text: string;
  try {
    text = await readFile(absPath, "utf8");
  } catch (error) {
    throw new Error(`Invalid ${source}: ${where} references unreadable file ${absPath}: ${formatError(error)}`);
  }
  return { absPath, text };
}

/**
 * 物化 prompt：无片段时基座逐字使用（保留 YAML 块标量原有的结尾换行，保证迁移字节级零变化）；
 * 有片段时各部分去首尾空白后按 prepend → base → append 以空行拼接。
 */
function composePrompt(base: string, prepend?: string, append?: string): string {
  if (prepend === undefined && append === undefined) return base;
  return [prepend, base, append]
    .filter((part): part is string => part !== undefined && part.trim().length > 0)
    .map((part) => part.trim())
    .join("\n\n");
}

/**
 * 加载 roles 配置：解析引用 → 物化 prompt → 既有 schema 校验与 normalize。
 * 返回 roles、全部配置来源（入口 + 被引用文件）与集合指纹。
 */
export async function loadRolesConfig(filePath: string): Promise<LoadedRoles> {
  const source = filePath;
  const absEntry = path.resolve(filePath);
  const raw = await readFile(absEntry, "utf8");
  const parsed = parseYaml(raw, source);

  assertRoleBlocks(parsed, source);

  let rolesDir = builtinRolesDir();
  if (isRecord(parsed) && parsed.rolesDir !== undefined) {
    if (typeof parsed.rolesDir !== "string" || !parsed.rolesDir.trim()) {
      throw new Error(`Invalid ${source}: rolesDir must be a non-empty relative path`);
    }
    assertRelativeRef(parsed.rolesDir, "rolesDir", source);
    rolesDir = path.resolve(path.dirname(absEntry), parsed.rolesDir);
  }

  const sources: RolesSource[] = [];
  const seen = new Map<string, RolesSource>();
  const addSource = (ref: string, absPath: string, text: string): void => {
    if (seen.has(absPath)) return;
    const entry: RolesSource = { ref, path: absPath, hash: sha256(text) };
    seen.set(absPath, entry);
    sources.push(entry);
  };
  addSource(path.basename(absEntry), absEntry, raw);

  for (const [name, block] of roleBlocks(parsed)) {
    if (block.prompt !== undefined) continue; // 内联 prompt：无引用，走原路径

    const baseRef = block.role !== undefined ? `${String(block.role)}/prompt.md` : String(block.promptFile);
    const baseWhere = block.role !== undefined ? `${name}.role` : `${name}.promptFile`;
    const base = await readRefFile(rolesDir, baseRef, baseWhere, source);
    addSource(baseRef, base.absPath, base.text);

    const fragments: (string | undefined)[] = [];
    for (const [inlineKey, fileKey] of [
      ["promptPrepend", "promptPrependFile"],
      ["promptAppend", "promptAppendFile"]
    ] as const) {
      if (block[inlineKey] !== undefined) {
        fragments.push(String(block[inlineKey]));
      } else if (block[fileKey] !== undefined) {
        const ref = String(block[fileKey]);
        const file = await readRefFile(rolesDir, ref, `${name}.${fileKey}`, source);
        addSource(ref, file.absPath, file.text);
        fragments.push(file.text);
      } else {
        fragments.push(undefined);
      }
    }

    const prompt = composePrompt(base.text, fragments[0], fragments[1]);
    if (!prompt.trim()) {
      throw new Error(`Invalid ${source}: ${name} resolves to an empty prompt (${base.absPath})`);
    }
    block.prompt = prompt;
    for (const key of roleRefKeys) delete block[key];
  }

  const roles = rolesFromDocument(parsed, source);
  // 指纹与机器无关：键只用相对引用值 / 入口 basename，不含绝对路径与 cwd。
  const rolesHash = sha256(
    sources
      .map((entry) => `${entry.ref}\0${entry.hash}`)
      .sort()
      .join("\n")
  );
  return { roles, sources, rolesHash };
}

export function parseRolesConfig(raw: string, source = "agentroles.yaml"): RolesConfig {
  const parsed = parseYaml(raw, source);
  assertNoUnresolvedRefs(parsed, source);
  return rolesFromDocument(parsed, source);
}

function parseYaml(raw: string, source: string): unknown {
  try {
    return YAML.parse(raw);
  } catch (error) {
    throw new Error(`Failed to parse ${source}: ${formatError(error)}`);
  }
}

function rolesFromDocument(parsed: unknown, source: string): RolesConfig {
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
