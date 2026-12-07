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

export type NamedAgentRole = AgentRole & {
  description: string;
};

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
  };
};

export type BackendName = "claude" | "codex";

export type RunOptions = {
  taskName: string;
  goal: string;
  workingDirectory?: string;
  rolesPath: string;
  backend?: BackendName;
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
};
