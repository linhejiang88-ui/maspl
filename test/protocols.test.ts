import { describe, expect, it } from "vitest";
import { buildHumanJudgeFields, buildJudgeEscalationQuestion } from "../src/orchestration/prompts.js";
import {
  buildHumanJudgeRecord,
  checkJudgeStructuredPayload,
  dispatchJsonSchema,
  dispatchOutputSchema,
  humanJudgeChoiceArrays,
  judgeDecisionSpecArrays,
  judgeJsonSchema,
  judgeOutputSchema,
  judgeProtocolInstruction,
  parseHumanJudgeDecision,
  parseStructuredJson,
  structuredOutputInstruction
} from "../src/orchestration/protocols.js";

describe("parseStructuredJson", () => {
  it("parses a plain JSON object", () => {
    const result = parseStructuredJson(dispatchOutputSchema, '{"nextAgent":"builder","task":"go"}');

    expect(result).toEqual({ ok: true, data: { nextAgent: "builder", task: "go" } });
  });

  it("parses fenced JSON", () => {
    const result = parseStructuredJson(
      dispatchOutputSchema,
      '```json\n{"nextAgent":"done","task":"finished"}\n```'
    );

    expect(result.ok).toBe(true);
  });

  it("extracts an embedded JSON object from prose", () => {
    const result = parseStructuredJson(
      dispatchOutputSchema,
      'Here is my decision: {"nextAgent":"judge","task":"review it"} — let me know.'
    );

    expect(result.ok).toBe(true);
  });

  it("reports no JSON candidate for line-format text", () => {
    const result = parseStructuredJson(dispatchOutputSchema, "NEXT_AGENT: judge\nTASK:\nreview it");

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.sawJson).toBe(false);
      expect(result.wholeJson).toBe(false);
    }
  });

  it("reports schema issues for JSON with invalid fields", () => {
    const result = parseStructuredJson(dispatchOutputSchema, '{"nextAgent":"wizard","task":""}');

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.sawJson).toBe(true);
      expect(result.wholeJson).toBe(true);
      expect(result.error).toContain("nextAgent");
    }
  });

  it("marks JSON embedded in prose as not a whole JSON document", () => {
    const result = parseStructuredJson(
      dispatchOutputSchema,
      'NEXT_AGENT: builder\nTASK:\nWrite {"nextAgent":"wizard","task":"x"} to the fixture.'
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.sawJson).toBe(true);
      expect(result.wholeJson).toBe(false);
    }
  });
});

describe("dispatch protocol schema", () => {
  it("accepts every dispatch agent", () => {
    for (const nextAgent of ["builder", "critic", "judge", "human", "done"]) {
      expect(dispatchOutputSchema.safeParse({ nextAgent, task: "x" }).success).toBe(true);
    }
  });

  it("rejects missing, empty, or blank task", () => {
    expect(dispatchOutputSchema.safeParse({ nextAgent: "done" }).success).toBe(false);
    expect(dispatchOutputSchema.safeParse({ nextAgent: "done", task: "" }).success).toBe(false);
    expect(dispatchOutputSchema.safeParse({ nextAgent: "done", task: "  \n " }).success).toBe(false);
  });

  it("exposes required fields in the JSON Schema", () => {
    const schema = dispatchJsonSchema as { required?: string[]; additionalProperties?: boolean };

    expect(schema.required).toEqual(["nextAgent", "task"]);
    expect(schema.additionalProperties).toBe(false);
  });
});

describe("judge protocol schema", () => {
  it("accepts SATISFIED with a non-empty reason", () => {
    const check = checkJudgeStructuredPayload({ decision: "SATISFIED", reason: "tests pass" });

    expect(check.passed).toBe(true);
    expect(check.decision).toBe("SATISFIED");
    expect(check.value).toEqual({ decision: "SATISFIED", reason: "tests pass" });
  });

  it("rejects SATISFIED without a reason", () => {
    const check = checkJudgeStructuredPayload({ decision: "SATISFIED" });

    expect(check.passed).toBe(false);
    expect(check.missing).toEqual(["Reason"]);
    expect(check.value).toBeUndefined();
  });

  it("flags missing NOT_SATISFIED fields with legacy labels", () => {
    const check = checkJudgeStructuredPayload({ decision: "NOT_SATISFIED", reason: "missing eval" });

    expect(check.passed).toBe(false);
    expect(check.missing).toEqual(["Modification direction", "Instruction to Supervisor"]);
  });

  it("treats null required fields as missing", () => {
    const check = checkJudgeStructuredPayload({
      decision: "NOT_SATISFIED",
      reason: "missing eval",
      modificationDirection: null,
      instructionToSupervisor: "Dispatch critic."
    });

    expect(check.passed).toBe(false);
    expect(check.missing).toEqual(["Modification direction"]);
  });

  it("flags blank NEED_HUMAN fields", () => {
    const check = checkJudgeStructuredPayload({
      decision: "NEED_HUMAN",
      reason: "scope unclear",
      question: "Which dataset?",
      options: ["  "],
      defaultIfBlank: "",
      instructionToSupervisor: "Ask the human before continuing."
    });

    expect(check.passed).toBe(false);
    expect(check.empty).toEqual(["Options", "Default if blank"]);
  });

  it("reports wrongly typed fields as invalid", () => {
    const check = checkJudgeStructuredPayload({
      decision: "NOT_SATISFIED",
      reason: "missing eval",
      modificationDirection: "rerun",
      instructionToSupervisor: 5
    });

    expect(check.passed).toBe(false);
    expect(check.invalid.join(" ")).toContain("instructionToSupervisor");
  });

  it("accepts null for fields the decision does not require", () => {
    const check = checkJudgeStructuredPayload({
      decision: "SATISFIED",
      reason: "eval passed",
      modificationDirection: null,
      instructionToSupervisor: null,
      question: null,
      options: null,
      defaultIfBlank: null
    });

    expect(check.passed).toBe(true);
  });

  it("ignores fields outside the built-in contract", () => {
    const check = checkJudgeStructuredPayload({
      decision: "SATISFIED",
      reason: "eval passed",
      adoptedVersion: "code/v3",
      satisfiedResult: false
    });

    expect(check.passed).toBe(true);
    expect(check.decision).toBe("SATISFIED");
  });

  it("reports structural errors for JSON without a valid decision", () => {
    const check = checkJudgeStructuredPayload({ files: ["a.ts"] });

    expect(check.passed).toBe(false);
    expect(check.decision).toBeUndefined();
    expect(check.missing.join(" ")).toContain("decision");
  });

  it("rejects lowercase decision values in structured payloads", () => {
    const check = checkJudgeStructuredPayload({ decision: "satisfied", reason: "eval passed" });

    expect(check.passed).toBe(false);
    expect(check.decision).toBeUndefined();
    expect(check.missing.join(" ")).toContain("decision");
  });

  it("derives every decision branch from the decision table", () => {
    expect(judgeDecisionSpecArrays.map((spec) => spec.decision)).toEqual([
      "NOT_SATISFIED",
      "SATISFIED",
      "NEED_HUMAN"
    ]);
    expect(judgeDecisionSpecArrays.map((spec) => spec.required)).toEqual([
      ["reason", "modificationDirection", "instructionToSupervisor"],
      ["reason"],
      ["reason", "question", "options", "defaultIfBlank", "instructionToSupervisor"]
    ]);
    for (const spec of judgeDecisionSpecArrays) {
      expect(judgeOutputSchema.safeParse(spec.example).success, spec.decision).toBe(true);
    }
  });

  it("exposes one flat object schema with only the built-in fields", () => {
    const schema = judgeJsonSchema as {
      type?: string;
      required?: string[];
      additionalProperties?: boolean;
      properties: Record<string, { minLength?: number; minItems?: number }>;
    };

    expect(schema.type).toBe("object");
    expect(schema.required).toEqual(["decision", "reason"]);
    expect(schema.additionalProperties).toBe(false);
    expect(Object.keys(schema.properties).sort()).toEqual([
      "decision",
      "defaultIfBlank",
      "instructionToSupervisor",
      "modificationDirection",
      "options",
      "question",
      "reason"
    ]);
    expect(schema.properties.reason.minLength).toBe(1);
    expect(schema.properties.options.minItems).toBe(1);
  });

  it("renders the schema, field rules, and examples into the instruction", () => {
    expect(judgeProtocolInstruction).toContain("Judge protocol for this turn");
    expect(judgeProtocolInstruction).toContain('"decision"');
    expect(judgeProtocolInstruction).toContain("- Return exactly one decision: NOT_SATISFIED, SATISFIED, or NEED_HUMAN.");
    expect(judgeProtocolInstruction).toContain("- NOT_SATISFIED requires non-empty reason, modificationDirection, and instructionToSupervisor.");
    expect(judgeProtocolInstruction).toContain(
      "- NEED_HUMAN requires non-empty reason, question, options (numbered choices with impacts), defaultIfBlank, and instructionToSupervisor."
    );
    expect(judgeProtocolInstruction).toContain("- Fields the chosen decision does not require may be omitted or null.");
  });

  it("lists the NOT_SATISFIED example before the SATISFIED example", () => {
    const notSatisfiedAt = judgeProtocolInstruction.indexOf('{"decision":"NOT_SATISFIED"');
    const satisfiedAt = judgeProtocolInstruction.indexOf('{"decision":"SATISFIED"');

    expect(judgeProtocolInstruction).toContain("Examples:");
    expect(notSatisfiedAt).toBeGreaterThan(-1);
    expect(satisfiedAt).toBeGreaterThan(notSatisfiedAt);
  });

  it("renders custom schemas", () => {
    const instruction = structuredOutputInstruction("Custom", { type: "object" }, ["- rule"]);

    expect(instruction).toContain('{"type":"object"}');
    expect(instruction).toContain("- rule");
  });
});

describe("human judge verdict", () => {
  it("offers every decision in the table exactly once", () => {
    const tableDecisions = judgeDecisionSpecArrays.map((spec) => spec.decision).sort();

    expect([...humanJudgeChoiceArrays].sort()).toEqual(tableDecisions);
  });

  it("numbers the escalation question in the same order the parser reads", () => {
    const question = buildJudgeEscalationQuestion("prose", "not JSON", []);

    humanJudgeChoiceArrays.forEach((decision, index) => {
      const number = String(index + 1);
      expect(question).toContain(`${number}. ${decision}:`);
      expect(parseHumanJudgeDecision(number)).toBe(decision);
      expect(parseHumanJudgeDecision(`AUTO-PASS: ${number}`)).toBe(decision);
    });
    expect(question).toContain("Default if blank: 2. NOT_SATISFIED");
  });

  it("parses named decisions with NOT_SATISFIED ahead of SATISFIED", () => {
    expect(parseHumanJudgeDecision("not satisfied, keep going")).toBe("NOT_SATISFIED");
    expect(parseHumanJudgeDecision("NEED HUMAN")).toBe("NEED_HUMAN");
    expect(parseHumanJudgeDecision("satisfied")).toBe("SATISFIED");
    expect(parseHumanJudgeDecision("4")).toBeUndefined();
    expect(parseHumanJudgeDecision("")).toBeUndefined();
  });

  it("builds a Human record that passes the decision table for every decision", () => {
    for (const decision of humanJudgeChoiceArrays) {
      const record = buildHumanJudgeRecord(decision, buildHumanJudgeFields(decision));

      expect(record.decision).toBe(decision);
      expect(record.source).toBe("human");
      expect(checkJudgeStructuredPayload(record.fields).passed).toBe(true);
    }
  });

  it("rejects a Human record that misses a required field", () => {
    expect(() => buildHumanJudgeRecord("NOT_SATISFIED", { reason: "only a reason" })).toThrow(
      /Human NOT_SATISFIED record does not satisfy the Judge decision table/
    );
  });
});
