import { isRecord } from "./agent-name.js";
import { AgentInterruptedError } from "./errors.js";
import type { AgentRunParams } from "./types.js";

export async function savedSession(params: AgentRunParams, backend: string): Promise<string | undefined> {
  const record = (await params.log.readAgentSessions())[params.agent];
  return record?.backend === backend && record.source === "backend" ? record.sessionId : undefined;
}

export async function withResumedSession<T>(
  sessionId: string | undefined,
  run: (resumeId: string | undefined, markStarted: () => void, replaceId?: string) => Promise<T>
): Promise<T> {
  let started = false;
  const markStarted = () => { started = true; };
  try {
    return await run(sessionId, markStarted);
  } catch (error) {
    if (!sessionId || started || !isMissingSession(error)) throw error;
    return run(undefined, markStarted, sessionId);
  }
}

function isMissingSession(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return isRecord(error) && ["session_not_found", "thread_not_found"].includes(String(error.code))
    || /(?:^|\n)\s*(?:error:\s*)?(?:no (?:conversation|session|thread) found\b|(?:conversation|session|thread) (?:[^\n]+ )?not found\b)/im.test(message);
}

export function linkAbort(controller: AbortController, signal?: AbortSignal): () => void {
  const abort = () => controller.abort(signal?.reason);
  if (signal?.aborted) abort();
  else signal?.addEventListener("abort", abort, { once: true });
  return () => signal?.removeEventListener("abort", abort);
}

export function confirmedAbort(error: unknown, signal?: AbortSignal): AgentInterruptedError | undefined {
  if (signal?.aborted && isRecord(error) && (error.name === "AbortError" || error.code === "ABORT_ERR")) {
    return new AgentInterruptedError("aborted", 0, "Provider confirmed cancellation.");
  }
}
