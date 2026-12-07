import { describe, expect, it } from "vitest";
import { isRecord, toAgentName } from "../src/backend/agent-name.js";

describe("agent-name helpers", () => {
  it("maps every role to its display name", () => {
    expect(toAgentName("supervisor")).toBe("Supervisor Agent");
    expect(toAgentName("builder")).toBe("Builder Agent");
    expect(toAgentName("critic")).toBe("Critic Agent");
    expect(toAgentName("judge")).toBe("Judge Agent");
  });

  it("treats only non-null objects as records", () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord([])).toBe(true);
    expect(isRecord(null)).toBe(false);
    expect(isRecord("text")).toBe(false);
    expect(isRecord(undefined)).toBe(false);
  });
});
