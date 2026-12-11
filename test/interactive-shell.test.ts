import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { createRunState, type LoopCommand, type Pending } from "../src/orchestration/state.js";
import { parseCommand, printState, readCommand } from "../src/tools/interactive-shell.js";
import { rejectCommand } from "../src/tools/shell-commands.js";

function fixture() {
  return createRunState({ runId: "test", goal: "test", workingDirectory: "/tmp" }, 5);
}

describe("interactive shell", () => {
  it.each(["answer", "answer  ", "steer", "extend 0", "retry -2", "extend 3abc"])("rejects %s", input => {
    expect(parseCommand(input)).toBeUndefined();
  });

  it.each([
    ["human", ["answer", "extend", "stop", "quit"]],
    ["error", ["continue", "retry", "extend", "steer", "stop", "quit"]],
    ["budget", ["extend", "steer", "stop", "quit"]],
    ["paused", ["continue", "extend", "steer", "stop", "quit"]]
  ] as const)("validates every command in %s", (kind, allowed) => {
    const inputs = ["answer yes", "continue", "retry 4", "extend 4", "steer try this", "stop", "quit"];
    const accepted = inputs.map(input => parseCommand(input)!)
      .filter(command => !rejectCommand({ kind }, command))
      .map(command => command.type);
    expect(accepted).toEqual(allowed);
  });

  it("refuses retry at the circuit breaker", () => {
    const pending: Pending = { kind: "error", requiresForce: true };
    for (const type of ["continue", "retry"] as const) {
      expect(rejectCommand(pending, { type })).toContain("--force");
    }
  });

  it("renders bounded history and keeps the ledger count separate", () => {
    const state = fixture();
    state.ledger = [1, 2, 3].map(index => ({
      index, step: index, attemptId: index, agent: "Builder Agent", task: "task", output: undefined,
      status: "completed", kind: "agent_output", summary: `entry ${index}`
    }));
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      expect(printState("steps 2", state)).toBe(true);
      expect(log.mock.calls.map(([text]) => text)).toEqual([
        expect.stringContaining("entry 2"), expect.stringContaining("entry 3")
      ]);
      log.mockClear();
      expect(printState("tail 1", state)).toBe(true);
      expect(log.mock.calls).toHaveLength(1);
      expect(printState("tail 0", state)).toBe(false);
      printState("status", state);
      const summary = JSON.parse(log.mock.calls.at(-1)![0]);
      expect(summary.ledgerCount).toBe(3);
      expect(summary).not.toHaveProperty("ledger");
    } finally {
      log.mockRestore();
    }
  });

  it("keeps buffered input after a status command", async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      const result = readCommand(fixture(), new AbortController().signal, input, output);
      input.end("status\ncontinue\n");
      expect(await result).toEqual({ type: "continue" });
      expect(log).toHaveBeenCalled();
    } finally {
      log.mockRestore();
    }
  });

  it.each([false, true])("distinguishes interruption (%s) from EOF", async interrupted => {
    const input = new PassThrough();
    const signal = new AbortController();
    const result = readCommand(fixture(), signal.signal, input, new PassThrough());
    if (interrupted) signal.abort();
    else input.end();
    expect(await result).toEqual(interrupted ? undefined : { type: "quit" } satisfies LoopCommand);
  });
});
