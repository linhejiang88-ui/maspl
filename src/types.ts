export type PermissionMode =
  | "default"
  | "dontAsk"
  | "acceptEdits"
  | "bypassPermissions"
  | "plan";

export type CodexSandboxMode = "read-only" | "workspace-write" | "danger-full-access";

export type AgentRole = {
  prompt: string;
  backend?: BackendName;
  model?: string;
  maxTurns?: number;
  tools?: string[];
  permissionMode?: PermissionMode;
  sandboxMode?: CodexSandboxMode;
  outputSchema?: Record<string, unknown>;
};

type NamedAgentRole = AgentRole & {
  description: string;
};

export type BackendName = "claude" | "codex";

/** 一次加载实际读取的配置来源：ref 是配置里声明的相对引用值（入口为 basename），path 是解析后的绝对路径。 */
export type RolesSource = { ref: string; path: string; hash: string };

export type LoadedRoles = { roles: RolesConfig; sources: RolesSource[]; rolesHash: string };

/** 历史产出的渲染方式：`full` 全文，`manifest` 清单 + 按需读文件。 */
export type ContextMode = "full" | "manifest";

export type RolesConfig = {
  version: number;
  supervisor: NamedAgentRole;
  builder: NamedAgentRole;
  critic: NamedAgentRole;
  judge: NamedAgentRole;
  runtime: {
    backend: BackendName;
    timeoutMs: number;
    maxTurns: number;
    allowedTools: string[];
    disallowedTools: string[];
    autoPassHuman: boolean;
    requireUpstreamOutput: boolean;
    contextMode: ContextMode;
    manifestRecentK: number;
    retryPolicy: { maxAttemptsPerStep: number; backoffMs: number[]; circuitThreshold: number };
  };
};

export type RunOptions = {
  taskName: string;
  goal?: string;
  onExistingRun?: "fail" | "resume" | "fresh";
  runId?: string;
  extend?: number;
  force?: boolean;
  inflight?: "redo";
  workingDirectory?: string;
  rolesPath: string;
  maxTurns?: number;
  timeoutMs?: number;
  autoPassHuman?: boolean;
};

export type RunResult = {
  taskName: string;
  workspace: string;
  workingDirectory: string;
  runId: string;
  logPath: string;
  internalResultPath: string;
  resultPath: string;
  agentSessionsPath: string;
  result?: string;
  exitCode?: number;
};
