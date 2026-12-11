import { randomUUID } from "node:crypto";
import { mkdir, writeFile, appendFile, readFile, rename } from "node:fs/promises";
import path from "node:path";

type AgentTracePhase = "input" | "output" | "progress" | "handoff" | "error";
type AgentTraceStatus = "started" | "running" | "completed" | "failed";

/**
 * 调用方上报的一条 trace。`input` / `output` 是这一步的内容；
 * `status` / `summary` / `metadata` 描述执行结果；其余字段只说明这一步发生在哪。
 */
export type AgentTraceEntry = {
  agent: string;
  phase: AgentTracePhase;
  summary: string;
  status?: AgentTraceStatus;
  fromAgent?: string;
  toAgent?: string;
  input?: unknown;
  output?: unknown;
  metadata?: unknown;
};

type AgentSessionSource = "backend" | "generated";

export type AgentSessionRecord = {
  agent: string;
  sessionId: string;
  backend: string;
  source: AgentSessionSource;
  createdAt: string;
  updatedAt: string;
};

export type AgentSessions = Record<string, AgentSessionRecord>;

export type SessionLog = {
  runId: string;
  dir: string;
  path: string;
  resultPath: string;
  finalResultPath: string;
  agentSessionsPath: string;
  readAgentSessions(): Promise<AgentSessions>;
  /** 本次运行的历史产出目录，manifest 模式下 Agent 按路径读取它。 */
  outputsDir: string;
  appendEvent(kind: string, value: unknown, options?: { realtime?: boolean }): Promise<void>;
  appendTrace(entry: AgentTraceEntry): Promise<void>;
  registerAgentSession(params: {
    agent: string;
    backend: string;
    sessionId?: string | null;
    replaceSessionId?: string;
  }): Promise<AgentSessionRecord>;
  writeResult(body: string): Promise<void>;
  writeAgentOutput(params: AgentOutputFile): Promise<string>;
};

/**
 * 一条历史产出的落盘内容：分类、状态、当次任务和完整输出。
 * 输出不截断，manifest 模式的清单只给路径，细节由 Agent 自己读这个文件。
 */
export type AgentOutputFile = {
  index: number;
  state?: { attemptId: number; step: number; outputHash?: string; questionId?: number; hasOutputText?: boolean };
  agent: string;
  kind: string;
  status: string;
  task: string;
  output: string | undefined;
};

/**
 * 一条 trace 展示时的三部分：input、output、执行结果（状态、说明和细节）。
 * `session.md` 和实时输出都由它渲染，区别只在 input 的截断长度。
 */
type TraceStep = {
  agent: string;
  status: AgentTraceStatus;
  summary: string;
  flow?: string;
  fullInput: boolean;
  input?: unknown;
  output?: unknown;
  detail?: unknown;
};

const maxInlineChars = 3_000;
const minOmittedChars = 200;

export async function createSessionLog(params: {
  workspace: string;
  workingDirectory?: string;
  finalResultPath?: string;
  goal: string;
  runId?: string;
}): Promise<SessionLog> {
  const runId = params.runId ?? createRunId();
  const dir = path.join(params.workspace, ".maspl", "runs", runId);
  const logPath = path.join(dir, "session.md");
  const resultPath = path.join(dir, "result.md");
  const workingDirectory = params.workingDirectory ?? params.workspace;
  const finalResultPath = params.finalResultPath ?? resultPath;
  const agentSessionsPath = path.join(dir, "agent-sessions.json");
  const outputsDir = path.join(dir, "outputs");

  await mkdir(dir, { recursive: true });
  await mkdir(outputsDir, { recursive: true });
  const existingLog = await readExisting(logPath);
  if (!existingLog) await writeFile(
    logPath,
    `# MASPL Session ${runId}

## Goal
${params.goal}

## Trace
Each step records its input, output, and result. Long input values are compressed with head and tail snippets; outputs and handoff inputs are printed in full.

`,
    "utf8"
  );
  const existingSessions = await readExisting(agentSessionsPath);
  const initialSessions = existingSessions ? parseAgentSessions(existingSessions) : new Map<string, AgentSessionRecord>();
  if (!existingSessions) await writeFile(agentSessionsPath, formatAgentSessions(runId, initialSessions), "utf8");

  let sequence = lastTraceSequence(existingLog ?? "");
  const agentSessions = initialSessions;
  const sessionOwners = new Map([...agentSessions.values()].map(record => [record.sessionId, record.agent]));
  // 各 agent 最近一次打印的「进行中」input，用于跳过完成事件里重复的那一份。
  const printedInputs = new Map<string, string>();

  return {
    runId,
    dir,
    path: logPath,
    resultPath,
    finalResultPath,
    agentSessionsPath,
    readAgentSessions: async () => Object.fromEntries(agentSessions),
    outputsDir,
    appendEvent: async (kind, value, options) => {
      const content = stringifyForLog(value);
      await appendFile(
        logPath,
        `\n## ${kind}\n${fencedBlock(content, false, "json")}\n`,
        "utf8"
      );
      if (options?.realtime) {
        printRealtime(formatRealtimeLine(new Date(), "Runtime", "event", kind));
      }
    },
    appendTrace: async (entry) => {
      if (isLifecycleEvent(entry)) {
        return;
      }

      const time = new Date();
      const step = toTraceStep(entry);
      const inProgress = isInProgress(entry);
      const input = step.input === undefined ? undefined : inlineText(step.input);
      // 进行中的 input 已经实时打印过；完成时 SDK 事件会把它再带一遍，这次不再重复。
      const inputAlreadyPrinted =
        !inProgress &&
        input !== undefined &&
        printedInputs.get(entry.agent) === input;
      if (inProgress && input !== undefined) {
        printedInputs.set(entry.agent, input);
      } else if (input !== undefined) {
        printedInputs.delete(entry.agent);
      }
      printRealtime(
        formatRealtimeLines(step, time, inputAlreadyPrinted).join("\n")
      );

      if (inProgress) {
        return;
      }

      sequence += 1;
      await appendFile(logPath, formatStep(sequence, step), "utf8");
    },
    registerAgentSession: async ({ agent, backend, sessionId, replaceSessionId }) => {
      const previous = agentSessions.get(agent);
      const before = previous && {
        sessionId: previous.sessionId,
        backend: previous.backend,
        source: previous.source
      };
      const record = registerAgentSession({
        runId,
        agentSessions,
        sessionOwners,
        agent,
        backend,
        sessionId,
        replaceSessionId
      });
      if (!before || before.sessionId !== record.sessionId || before.source !== record.source) {
        await writeFile(`${agentSessionsPath}.tmp`, formatAgentSessions(runId, agentSessions), { flush: true });
        await rename(`${agentSessionsPath}.tmp`, agentSessionsPath);
      }
      // backend 会在每条消息里重复上报同一个 session id，只在归属变化时提示一次。
      const changed =
        !before ||
        before.sessionId !== record.sessionId ||
        before.backend !== record.backend ||
        before.source !== record.source;
      if (changed && record.source === "backend") {
        printRealtime(
          formatRealtimeLine(new Date(), toAgentDisplayName(agent), "session", record.sessionId)
        );
      }
      return record;
    },
    writeResult: async (body) => {
      const content = formatResult({
        body,
        workspace: params.workspace,
        workingDirectory,
        resultPath,
        finalResultPath
      });
      await writeFile(resultPath, content, "utf8");
      if (finalResultPath !== resultPath) {
        await mkdir(path.dirname(finalResultPath), { recursive: true });
        await writeFile(finalResultPath, content, "utf8");
      }
      await appendFile(logPath, `\n## Result Artifact\n${finalResultPath}\n\nInternal copy: ${resultPath}\n`, "utf8");
      printRealtime(formatRealtimeLine(new Date(), "Runtime", "result", finalResultPath));
    },
    writeAgentOutput: async (entry) => {
      const filePath = path.join(outputsDir, `${entry.index}-${agentSlug(entry.agent)}.md`);
      await writeFile(filePath, formatAgentOutputFile(entry), "utf8");
      return filePath;
    }
  };
}

/**
 * 产出文件的命名后缀：角色名去掉 Agent 后缀再转小写，`Builder Agent` → `builder`。
 */
function agentSlug(agent: string): string {
  const slug = agent
    .toLowerCase()
    .replace(/\s+agent$/, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug || "agent";
}

function formatAgentOutputFile(entry: AgentOutputFile): string {
  return `# ${entry.index}. ${entry.agent}

- kind: ${entry.kind}
- status: ${entry.status}${entry.state ? `\n- state: ${JSON.stringify(entry.state)}` : ""}

## Task

${entry.task}

## Output

${entry.output ?? "(no output)"}
`;
}

// SDK 的生命周期事件（thread/turn 开始与结束、推理片段、系统事件）只带原始事件 metadata，
// 既没有 input 也没有 output：不算一步有效执行，实时输出和 session.md 都不记录。
function isLifecycleEvent(entry: AgentTraceEntry): boolean {
  return (
    entry.phase === "progress" &&
    !isFailure(entry) &&
    !hasValue(entry.input) &&
    !hasValue(entry.output) &&
    entry.metadata !== undefined
  );
}

// 进行中的命令或工具已经有 input、还没有 output：等它完成后由带 output 的那条记录，这里只打实时输出。
function isInProgress(entry: AgentTraceEntry): boolean {
  return (
    entry.phase === "progress" &&
    entry.status === "running" &&
    hasValue(entry.input) &&
    !hasValue(entry.output)
  );
}

function isFailure(entry: AgentTraceEntry): boolean {
  return entry.status === "failed" || entry.phase === "error";
}

function hasValue(value: unknown): boolean {
  if (value === undefined || value === null) {
    return false;
  }
  return typeof value !== "string" || value.trim().length > 0;
}

function toTraceStep(entry: AgentTraceEntry): TraceStep {
  const flow =
    entry.fromAgent || entry.toAgent
      ? `${entry.fromAgent ?? "unknown"} -> ${entry.toAgent ?? "unknown"}`
      : undefined;
  const input = hasValue(entry.input) ? entry.input : undefined;
  return {
    agent: entry.agent,
    status: entry.status ?? (entry.phase === "error" ? "failed" : "completed"),
    summary: withoutRepeatedInput(inlineText(entry.summary), input),
    flow,
    fullInput: entry.phase === "handoff" && flow !== undefined,
    input,
    output: hasValue(entry.output) ? entry.output : undefined,
    detail: entry.metadata
  };
}

// 调用方的 summary 常把 input 原样拼在里面（如整条命令），而 Input 块已经完整记录了它，
// 摘要里只留一个省略号，避免同一段内容在同一行里出现两遍。
function withoutRepeatedInput(summary: string, input: unknown): string {
  if (typeof input !== "string") {
    return summary;
  }

  const repeated = inlineText(input);
  if (repeated.length < 40) {
    return summary;
  }

  return summary.replace(repeated, "…").trim();
}

function formatStep(sequence: number, step: TraceStep): string {
  const lines = [
    `\n### ${sequence}. ${step.agent}`,
    "",
    `- time: ${formatDisplayTimestamp(new Date())}`,
    `- result: ${step.status}`,
    `- summary: ${step.summary}`
  ];

  if (step.flow) {
    lines.push(`- flow: ${step.flow}`);
  }

  if (step.input !== undefined) {
    lines.push("", "**Input**", "", fencedBlock(step.input, step.fullInput));
  }

  if (step.output !== undefined) {
    lines.push("", "**Output**", "", fencedBlock(step.output, true));
  }

  if (step.detail !== undefined) {
    lines.push("", "**Result detail**", "", fencedBlock(step.detail));
  }

  lines.push("");
  return `${lines.join("\n")}\n`;
}

// 实时输出每条 trace 最多三行：input、output、执行结果。
function formatRealtimeLines(
  step: TraceStep,
  time: Date,
  skipInput = false
): string[] {
  const lines: string[] = [];
  const direction = step.flow ? `${step.flow} ` : "";

  if (step.input !== undefined && !skipInput) {
    const input = step.fullInput ? inlineText(step.input) : previewText(step.input);
    lines.push(formatRealtimeLine(time, step.agent, "input", `${direction}${input}`));
  }

  if (step.output !== undefined) {
    lines.push(formatRealtimeLine(time, step.agent, "output", inlineText(step.output)));
  }

  if (step.status === "failed") {
    lines.push(formatRealtimeLine(time, step.agent, "result", `failed: ${step.summary}`));
  } else if (step.status === "completed") {
    lines.push(formatRealtimeLine(time, step.agent, "result", "completed"));
  } else if (lines.length === 0) {
    lines.push(formatRealtimeLine(time, step.agent, "result", step.summary));
  }

  return lines;
}

function formatRealtimeLine(time: Date, agent: string, type: string, message: string): string {
  return `- [${formatDisplayTimestamp(time)}]-[${agent}]-[${type}]-[${inlineText(message)}]`;
}

function registerAgentSession(params: {
  runId: string;
  agentSessions: Map<string, AgentSessionRecord>;
  sessionOwners: Map<string, string>;
  agent: string;
  backend: string;
  sessionId?: string | null;
  replaceSessionId?: string;
}): AgentSessionRecord {
  const now = new Date().toISOString();
  const returnedSessionId = normalizeSessionId(params.sessionId);
  const existing = params.agentSessions.get(params.agent);

  if (!returnedSessionId) {
    if (existing) {
      existing.updatedAt = now;
      return existing;
    }

    const generatedSessionId = `maspl-${params.runId}-${params.agent}-${randomUUID()}`;
    const generated: AgentSessionRecord = {
      agent: params.agent,
      sessionId: generatedSessionId,
      backend: params.backend,
      source: "generated",
      createdAt: now,
      updatedAt: now
    };
    params.agentSessions.set(params.agent, generated);
    params.sessionOwners.set(generatedSessionId, params.agent);
    return generated;
  }

  const owner = params.sessionOwners.get(returnedSessionId);
  if (owner && owner !== params.agent) {
    throw new Error(`Session id ${returnedSessionId} is already owned by ${owner}; ${params.agent} cannot reuse it.`);
  }

  if (existing) {
    if (existing.sessionId !== returnedSessionId && existing.source !== "generated" && existing.sessionId !== params.replaceSessionId) {
      throw new Error(
        `Agent ${params.agent} already owns session id ${existing.sessionId}; cannot replace it with ${returnedSessionId}.`
      );
    }
    if (existing.sessionId !== returnedSessionId) {
      params.sessionOwners.delete(existing.sessionId);
    }
    existing.sessionId = returnedSessionId;
    existing.backend = params.backend;
    existing.source = "backend";
    existing.updatedAt = now;
    params.sessionOwners.set(returnedSessionId, params.agent);
    return existing;
  }

  const backendRecord: AgentSessionRecord = {
    agent: params.agent,
    sessionId: returnedSessionId,
    backend: params.backend,
    source: "backend",
    createdAt: now,
    updatedAt: now
  };
  params.agentSessions.set(params.agent, backendRecord);
  params.sessionOwners.set(returnedSessionId, params.agent);
  return backendRecord;
}

function normalizeSessionId(value: string | null | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

function formatAgentSessions(runId: string, agentSessions: Map<string, AgentSessionRecord>): string {
  return `${JSON.stringify(
    {
      runId,
      updatedAt: new Date().toISOString(),
      agents: Object.fromEntries([...agentSessions.entries()].sort(([left], [right]) => left.localeCompare(right)))
    },
    null,
    2
  )}\n`;
}

async function readExisting(filePath: string): Promise<string | undefined> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function lastTraceSequence(content: string): number {
  let sequence = 0;
  let fence = 0;
  for (const line of content.split("\n")) {
    const ticks = line.match(/^`{3,}(?=\w*$)/)?.[0].length;
    if (ticks && (!fence || ticks >= fence)) {
      fence = fence ? 0 : ticks;
    } else if (!fence) {
      const index = line.match(/^### (\d+)\. /)?.[1];
      if (index) sequence = Math.max(sequence, Number(index));
    }
  }
  return sequence;
}

function parseAgentSessions(content: string): Map<string, AgentSessionRecord> {
  try {
    const parsed = JSON.parse(content) as { agents?: Record<string, AgentSessionRecord> };
    return new Map(Object.entries(parsed.agents ?? {}));
  } catch {
    return new Map();
  }
}

function formatResult(params: {
  body: string;
  workspace: string;
  workingDirectory: string;
  resultPath: string;
  finalResultPath: string;
}): string {
  const relativeResultPath = path.relative(params.workspace, params.resultPath);
  return `# MASPL Result

## Current Working Directory
${params.workingDirectory}

## MASPL Workspace
${params.workspace}

## Final Result Document
${params.finalResultPath}

## Internal Run Result Copy
${params.resultPath}

## Output And Usage
${params.body.trim() || "(no final output)"}

## How To Use Or Verify
Use the files, paths, and commands described in "Output And Usage" above. The final result document is stored at \`${path.relative(params.workspace, params.finalResultPath)}\` inside the MASPL workspace. MASPL also keeps an internal run copy at \`${relativeResultPath}\` inside the run directory.
`;
}

function fencedBlock(value: unknown, full = false, language = ""): string {
  const content = stringifyForLog(value, full);
  const fence = chooseFence(content);
  return `${fence}${language}\n${content}\n${fence}`;
}

function stringifyForLog(value: unknown, full = false): string {
  const text = typeof value === "string" ? value : safeJsonStringify(value);
  if (full) {
    return text ?? String(value);
  }
  return compressText(text ?? String(value), maxInlineChars);
}

function safeJsonStringify(value: unknown): string {
  try {
    return JSON.stringify(value, null, 2);
  } catch (error) {
    return `[unserializable: ${error instanceof Error ? error.message : String(error)}]`;
  }
}

function chooseFence(content: string): string {
  const matches = content.match(/`{3,}/g) ?? [];
  const maxFenceLength = matches.reduce((max, match) => Math.max(max, match.length), 2);
  return "`".repeat(maxFenceLength + 1);
}

function inlineText(value: unknown): string {
  const text = typeof value === "string" ? value : safeJsonStringify(value);
  return (text ?? String(value)).replace(/\s+/g, " ").trim();
}

// 实时输出的 input 只留预览；handoff 的 input 是下发的任务，保留全文。
function previewText(value: unknown): string {
  const text = inlineText(value);
  const previewChars = 100;
  if (text.length <= previewChars + minOmittedChars) {
    return text;
  }

  return `${text.slice(0, 50)}...[omitted ${text.length - previewChars} chars]...${text.slice(-50)}`;
}

function toAgentDisplayName(agent: string): string {
  switch (agent) {
    case "supervisor":
      return "Supervisor Agent";
    case "builder":
      return "Builder Agent";
    case "critic":
      return "Critic Agent";
    case "judge":
      return "Judge Agent";
    default:
      return agent;
  }
}

function printRealtime(message: string): void {
  console.log(message.startsWith("- ") ? message : `- ${message}`);
}

function compressText(text: string, maxChars = maxInlineChars): string {
  if (text.length <= maxChars + minOmittedChars) {
    return text;
  }

  const marker = `\n\n[compressed: omitted ${text.length - maxChars} chars]\n\n`;
  const headChars = Math.floor(maxChars * 0.65);
  const tailChars = maxChars - headChars;
  return `${text.slice(0, headChars)}${marker}${text.slice(-tailChars)}`;
}

function formatDisplayTimestamp(date: Date): string {
  const shanghaiTime = new Date(date.getTime() + 8 * 60 * 60 * 1000);
  return `${shanghaiTime.toISOString().replace("T", " ").slice(0, 19)}+08:00`;
}

export function createRunId(date = new Date()): string {
  const stamp = date
    .toISOString()
    .replace(/[-:]/g, "")
    .replace(/\..+$/, "")
    .replace("T", "-");
  const random = Math.random().toString(36).slice(2, 8);
  return `${stamp}-${random}`;
}
