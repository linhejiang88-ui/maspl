import { setTimeout as sleep } from "node:timers/promises";
import { AgentInterruptedError, BackendTransientError, classifyBackendError, normalizeBackendError } from "../backend/errors.js";
import type { AgentBackend, AgentRunParams } from "../backend/types.js";
import type { RunStore } from "./run-state.js";
import { abandonedAttemptNotice, type CallSite } from "./state.js";

export class AttemptAborted extends Error {}
export class RunSignalled extends Error {}

const abortGraceMs = 750;

type Invocation = {
  store: RunStore;
  site: CallSite;
  backend: () => AgentBackend;
  args: AgentRunParams;
  task: string;
  interrupt?: AbortSignal;
  shutdown?: AbortSignal;
};

export async function callWithRetry(
  invocation: Invocation,
  policy: { limit: number; next: () => number; backoff?: number[] }
): Promise<string | undefined> {
  for (;;) {
    const attempt = policy.next();
    try {
      return await invokeAttempt(invocation, attempt > 1);
    } catch (error) {
      if (!(error instanceof BackendTransientError) || attempt >= policy.limit || invocation.interrupt?.aborted) throw error;
      if (policy.backoff) {
        await retryDelay(policy.backoff[Math.min(attempt - 1, policy.backoff.length - 1)], invocation.shutdown, invocation.interrupt);
      }
    }
  }
}

async function invokeAttempt(
  { store, site, backend, args, task, interrupt, shutdown }: Invocation, retry: boolean
): Promise<string | undefined> {
  if (shutdown?.aborted) throw new RunSignalled(String(shutdown.reason));
  const { state } = store;
  const attemptId = ++state.budget.calls.attempted;
  if (retry) state.budget.calls.retried += 1;
  const attempt = { attemptId, site, step: state.cursor.step, agent: args.agent, task };
  state.cursor = { step: attempt.step, phase: "dispatching", inflight: attempt };
  state.returnedAttempt = undefined;
  state.abandonedAttempt = undefined;
  await store.save({ type: "dispatch_started", attempt });

  const controller = new AbortController();
  let active = true;
  const writes = new Set<Promise<unknown>>();
  const track = <T>(write: () => Promise<T>): Promise<T> => {
    const pending = write();
    writes.add(pending);
    void pending.then(() => writes.delete(pending), () => writes.delete(pending));
    return pending;
  };
  const log = interrupt || shutdown ? {
    ...args.log,
    appendTrace: async (...params: Parameters<typeof args.log.appendTrace>) => {
      if (active) await track(() => args.log.appendTrace(...params));
    },
    appendEvent: async (...params: Parameters<typeof args.log.appendEvent>) => {
      if (active) await track(() => args.log.appendEvent(...params));
    },
    registerAgentSession: async (...params: Parameters<typeof args.log.registerAgentSession>) => {
      if (!active) throw new AttemptAborted("Attempt no longer owns the run.");
      return track(() => args.log.registerAgentSession(...params));
    }
  } : args.log;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let cancelWait: (error: Error) => void = () => {};
  const cancelled = new Promise<never>((_resolve, reject) => { cancelWait = reject; });
  const onInterrupt = () => {
    controller.abort();
    timer = setTimeout(() => cancelWait(new AttemptAborted(abandonedAttemptNotice)), abortGraceMs);
  };
  const onShutdown = () => {
    controller.abort();
    cancelWait(new RunSignalled(String(shutdown?.reason)));
  };
  interrupt?.addEventListener("abort", onInterrupt, { once: true });
  shutdown?.addEventListener("abort", onShutdown, { once: true });

  let outcome = "returned";
  try {
    if (shutdown?.aborted) throw new RunSignalled(String(shutdown.reason));
    if (interrupt?.aborted) onInterrupt();
    const output = await Promise.race([cancelled, Promise.resolve().then(() => backend().runAgent({
      ...args, log, signal: controller.signal
    }))]);
    state.returnedAttempt = attempt;
    if (site !== "dispatch") state.breaker.consecutiveDispatchFailures = 0;
    return output;
  } catch (error) {
    if (error instanceof RunSignalled) {
      outcome = "signal";
      throw error;
    }
    const normalized = error instanceof AttemptAborted ? error : normalizeBackendError(error);
    outcome = normalized instanceof AttemptAborted ? "abandoned"
      : normalized instanceof AgentInterruptedError ? "interrupted" : classifyBackendError(normalized);
    const counts = state.budget.calls.failedByClass;
    counts[outcome] = (counts[outcome] ?? 0) + 1;
    throw normalized;
  } finally {
    active = false;
    await Promise.allSettled(writes);
    clearTimeout(timer);
    interrupt?.removeEventListener("abort", onInterrupt);
    shutdown?.removeEventListener("abort", onShutdown);
    if (outcome !== "signal") {
      state.cursor = { step: attempt.step, phase: "running" };
      if (outcome === "abandoned") {
        state.abandonedAttempt = attemptId;
      }
      await store.save({
        type: outcome === "abandoned" ? "attempt_aborted" : "attempt_finished", attemptId, outcome
      });
    }
  }
}

async function retryDelay(ms: number, shutdown?: AbortSignal, interrupt?: AbortSignal): Promise<void> {
  const signals = [shutdown, interrupt].filter((signal): signal is AbortSignal => Boolean(signal));
  try {
    await sleep(ms, undefined, { signal: AbortSignal.any(signals) });
  } catch (error) {
    if (shutdown?.aborted) throw new RunSignalled(String(shutdown.reason));
    if (interrupt?.aborted) throw new AgentInterruptedError("aborted", 0, "Retry wait interrupted.");
    throw error;
  }
}
