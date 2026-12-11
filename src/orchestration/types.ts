import type { AgentBackend } from "../backend/types.js";
import type { SessionLog } from "../logging/session-log.js";
import type { AskHuman } from "../tools/ask-human.js";
import type { BackendName, RolesConfig } from "../types.js";
import type { RunState } from "./state.js";
import type { JudgeDecision } from "./protocols.js";

/**
 * 一条历史条目的来源分类。Runtime 在写入时就知道它是什么，所以不留给下游读文本猜。
 */
export type AgentOutputKind =
  | "agent_output" // builder / critic / judge 的正常产出
  | "judge_retry" // Judge 协议不合规后的重试输出
  | "human_answer" // Supervisor 派发 human 的回答，或 Judge 升级人工的回答
  | "runtime_block" // 上游缺失拦截、Judge 协议失败反馈
  | "blocked" // 权限或沙箱阻塞
  | "interrupted"; // 轮数上限中断

export type AgentOutputStatus = "completed" | "failed";

export type AgentOutput = {
  /** 历史序号，从 1 开始；与产出文件名前缀和清单序号一致。 */
  index: number;
  agent: string;
  task: string;
  output: string | undefined;
  kind: AgentOutputKind;
  status: AgentOutputStatus;
  /** 该条目全文落盘的绝对路径；落盘失败时为空，清单渲染必须退回全文。 */
  outputPath?: string;
  summary?: string;
  outputHash?: string;
  bodyUnavailable?: boolean;
  bodySource?: "inline";
  hasOutputText?: boolean;
};

export type JudgeDecisionRecord = {
  decision: JudgeDecision;
  fields: Record<string, unknown>;
  // Set when the Human chose the verdict because the Judge never produced a valid one.
  source?: "human";
  // 承载这条裁决的历史序号，供 manifest 模式定位要展开的条目。
  outputIndex?: number;
};

export type RunOrchestrationParams = {
  backend?: AgentBackend;
  backends?: Partial<Record<BackendName, AgentBackend>>;
  goal: string;
  workspace: string;
  workingDirectory?: string;
  roles: RolesConfig;
  log: SessionLog;
  askHuman: AskHuman;
  maxTurns?: number;
  timeoutMs?: number;
  autoPassHuman?: boolean;
  initialState?: RunState;
  interactive?: boolean;
  force?: boolean;
  redoInflight?: boolean;
  interrupt?: () => AbortSignal;
  shutdown?: AbortSignal;
};

export function effectiveWorkingDirectory(
  params: Pick<RunOrchestrationParams, "workingDirectory" | "workspace">
): string {
  return params.workingDirectory ?? params.workspace;
}
