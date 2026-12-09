import type { AgentRunParams } from "./types.js";

/**
 * 在 Agent 调用运行时长每满 `timeoutMs`（默认取 `runtime.timeoutMs`）时写一条 progress trace 提醒，返回停止函数。
 *
 * 只提醒、不中断：调用照常运行到结束。提醒同时出现在实时输出和 session.md 里，写明已运行时长，
 * 并说明这只是提醒。计时器不会阻止进程退出。
 */
export function startLongRunReminder(params: AgentRunParams, agentName: string): () => void {
  const intervalMs = params.timeoutMs ?? params.roles.runtime.timeoutMs;
  const startedAt = Date.now();
  const timer = setInterval(() => {
    const elapsedMinutes = Math.round((Date.now() - startedAt) / 60_000);
    void params.log
      .appendTrace({
        agent: agentName,
        phase: "progress",
        status: "running",
        summary: `${agentName} has been running for ${elapsedMinutes} min (reminder every ${intervalMs} ms from runtime.timeoutMs; the call is not stopped).`
      })
      .catch(() => undefined);
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
