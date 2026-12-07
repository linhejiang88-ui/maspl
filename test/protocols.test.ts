import { describe, expect, it } from "vitest";
import {
  checkJudgeStructuredPayload,
  dispatchJsonSchema,
  dispatchOutputSchema,
  judgeDecisionSpecArrays,
  judgeJsonSchema,
  judgeProtocolInstruction,
  judgeMirrorProblems,
  judgeProtocolInstructionFor,
  mergeJudgeSchema,
  parseStructuredJson,
  formatSchemaIssues,
  structuredOutputInstruction,
  validateAgainstJsonSchema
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
    }
  });

  it("reports schema issues for JSON with invalid fields", () => {
    const result = parseStructuredJson(dispatchOutputSchema, '{"nextAgent":"wizard","task":""}');

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.sawJson).toBe(true);
      expect(result.error).toContain("nextAgent");
    }
  });
});

describe("dispatch protocol schema", () => {
  it("accepts every dispatch agent", () => {
    for (const nextAgent of ["builder", "critic", "judge", "human", "done"]) {
      expect(dispatchOutputSchema.safeParse({ nextAgent, task: "x" }).success).toBe(true);
    }
  });

  it("rejects missing or empty task", () => {
    expect(dispatchOutputSchema.safeParse({ nextAgent: "done" }).success).toBe(false);
    expect(dispatchOutputSchema.safeParse({ nextAgent: "done", task: "" }).success).toBe(false);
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
  });

  it("rejects SATISFIED without a reason", () => {
    const check = checkJudgeStructuredPayload({ decision: "SATISFIED" });

    expect(check.passed).toBe(false);
    expect(check.missing).toEqual(["Reason"]);
  });

  it("flags missing NOT_SATISFIED fields with legacy labels", () => {
    const check = checkJudgeStructuredPayload({ decision: "NOT_SATISFIED", reason: "missing eval" });

    expect(check.passed).toBe(false);
    expect(check.missing).toEqual(["Modification direction", "Instruction to Supervisor"]);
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

  it("keeps project-specific fields", () => {
    const check = checkJudgeStructuredPayload({
      decision: "SATISFIED",
      reason: "eval passed",
      adoptedVersion: "code/v3",
      round: "3/8",
      satisfiedResult: true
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
  });

  it("requires each decision's fields in the JSON Schema branches", () => {
    const schema = judgeJsonSchema as {
      required?: string[];
      anyOf?: { properties: { decision: { const: string } }; required: string[] }[];
      properties?: Record<string, { minLength?: number; minItems?: number }>;
    };

    expect(schema.required).toEqual(["decision"]);
    expect(schema.anyOf?.map((branch) => [branch.properties.decision.const, branch.required])).toEqual([
      ["NOT_SATISFIED", ["decision", "reason", "modificationDirection", "instructionToSupervisor"]],
      ["SATISFIED", ["decision", "reason"]],
      ["NEED_HUMAN", ["decision", "reason", "question", "options", "defaultIfBlank", "instructionToSupervisor"]]
    ]);
    expect(schema.properties?.reason.minLength).toBe(1);
    expect(schema.properties?.options.minItems).toBe(1);
  });

  it("keeps project fields out of the built-in schema", () => {
    const properties = (judgeJsonSchema as { properties: Record<string, unknown> }).properties;

    expect(Object.keys(properties).sort()).toEqual([
      "decision",
      "defaultIfBlank",
      "instructionToSupervisor",
      "modificationDirection",
      "options",
      "question",
      "reason"
    ]);
  });

  it("merges role extras without letting them override built-in fields", () => {
    const merged = mergeJudgeSchema({
      type: "object",
      properties: {
        adoptedVersion: { type: "string" },
        reason: { type: "number" }
      },
      required: ["adoptedVersion"],
      additionalProperties: false
    });

    const schema = merged.schema as {
      properties: Record<string, unknown>;
      required: string[];
      additionalProperties?: boolean;
      anyOf?: unknown[];
    };
    expect(schema.properties.adoptedVersion).toEqual({ type: "string" });
    expect(schema.properties.reason).toMatchObject({ type: "string", minLength: 1 });
    expect(schema.required.sort()).toEqual(["adoptedVersion", "decision"]);
    expect(schema.additionalProperties).toBe(false);
    expect(schema.anyOf).toHaveLength(3);
    expect(merged.warnings.join(" ")).toContain('property "reason" is built in');
  });

  it("renders the schema, field rules, and examples into the instruction", () => {
    expect(judgeProtocolInstruction).toContain("Judge protocol for this turn");
    expect(judgeProtocolInstruction).toContain('"decision"');
    expect(judgeProtocolInstruction).toContain("- Return exactly one decision: NOT_SATISFIED, SATISFIED, or NEED_HUMAN.");
    expect(judgeProtocolInstruction).toContain("- NOT_SATISFIED requires non-empty reason, modificationDirection, and instructionToSupervisor.");
    expect(judgeProtocolInstruction).toContain(
      "- NEED_HUMAN requires non-empty reason, question, options (numbered choices with impacts), defaultIfBlank, and instructionToSupervisor."
    );
  });

  it("lists the NOT_SATISFIED example before the SATISFIED example", () => {
    const notSatisfiedAt = judgeProtocolInstruction.indexOf('{"decision":"NOT_SATISFIED"');
    const satisfiedAt = judgeProtocolInstruction.indexOf('{"decision":"SATISFIED"');

    expect(judgeProtocolInstruction).toContain("Examples:");
    expect(notSatisfiedAt).toBeGreaterThan(-1);
    expect(satisfiedAt).toBeGreaterThan(notSatisfiedAt);
  });

  it("flags a satisfiedResult that contradicts the decision", () => {
    const schema = mergeJudgeSchema({
      type: "object",
      properties: { satisfiedResult: { type: "boolean" } }
    }).schema;

    expect(judgeMirrorProblems({ decision: "SATISFIED", satisfiedResult: false }, schema)).toEqual([
      "satisfiedResult (false) contradicts decision SATISFIED"
    ]);
    expect(judgeMirrorProblems({ decision: "NOT_SATISFIED", satisfiedResult: true }, schema)).toEqual([
      "satisfiedResult (true) contradicts decision NOT_SATISFIED"
    ]);
    expect(judgeMirrorProblems({ decision: "SATISFIED", satisfiedResult: true }, schema)).toEqual([]);
    expect(judgeMirrorProblems({ decision: "NOT_SATISFIED", satisfiedResult: false }, schema)).toEqual([]);
  });

  it("ignores satisfiedResult when the judge schema does not declare it", () => {
    expect(judgeMirrorProblems({ decision: "SATISFIED", satisfiedResult: false }, judgeJsonSchema)).toEqual([]);
  });

  it("renders merged extras into a custom judge instruction", () => {
    const instruction = judgeProtocolInstructionFor(mergeJudgeSchema({
      type: "object",
      properties: { adoptedVersion: { type: "string" } }
    }).schema);

    expect(instruction).toContain("adoptedVersion");
    expect(instruction).toContain("Examples:");
  });

  it("renders custom schemas", () => {
    const instruction = structuredOutputInstruction("Custom", { type: "object" }, ["- rule"]);

    expect(instruction).toContain('{"type":"object"}');
    expect(instruction).toContain("- rule");
  });
});

describe("validateAgainstJsonSchema", () => {
  const criticSchema = {
    type: "object",
    properties: {
      evalStatus: { type: "string", enum: ["PASS", "FAIL", "NOT_READY_FOR_JUDGE"] },
      meanF1: { type: ["number", "null"] },
      perClassF1: { type: "object", additionalProperties: { type: "number" } },
      callsUsed: {
        type: "object",
        properties: { agent: { type: "number" }, classifierInference: { type: "number" } },
        required: ["agent"],
        additionalProperties: false
      },
      findings: { type: "string" }
    },
    required: ["evalStatus", "meanF1", "findings"],
    additionalProperties: false
  };

  it("accepts a matching payload", () => {
    const issues = validateAgainstJsonSchema(criticSchema, {
      evalStatus: "PASS",
      meanF1: 0.91,
      perClassF1: { sad: 0.8 },
      callsUsed: { agent: 3, classifierInference: 800 },
      findings: "looks good"
    });

    expect(issues).toEqual([]);
  });

  it("accepts null for nullable union types", () => {
    const issues = validateAgainstJsonSchema(criticSchema, {
      evalStatus: "NOT_READY_FOR_JUDGE",
      meanF1: null,
      findings: "prediction file missing"
    });

    expect(issues).toEqual([]);
  });

  it("reports missing required fields with schema paths", () => {
    const issues = validateAgainstJsonSchema(criticSchema, { evalStatus: "PASS" });
    const text = formatSchemaIssues(issues);

    expect(text).toContain("$.meanF1: is required");
    expect(text).toContain("$.findings: is required");
  });

  it("rejects enum violations and wrong types", () => {
    const issues = validateAgainstJsonSchema(criticSchema, {
      evalStatus: "MAYBE",
      meanF1: "0.9",
      findings: "x"
    });
    const text = formatSchemaIssues(issues);

    expect(text).toContain("$.evalStatus: must be one of");
    expect(text).toContain("$.meanF1: expected number or null");
  });

  it("rejects unexpected fields when additionalProperties is false", () => {
    const issues = validateAgainstJsonSchema(criticSchema, {
      evalStatus: "PASS",
      meanF1: 0.9,
      findings: "x",
      extraNote: "hi"
    });

    expect(formatSchemaIssues(issues)).toContain("$.extraNote: unexpected field not in the schema");
  });

  it("validates nested objects and map values", () => {
    const issues = validateAgainstJsonSchema(criticSchema, {
      evalStatus: "PASS",
      meanF1: 0.9,
      perClassF1: { sad: "0.8" },
      callsUsed: { classifierInference: "many" },
      findings: "x"
    });
    const text = formatSchemaIssues(issues);

    expect(text).toContain("$.perClassF1.sad: expected number");
    expect(text).toContain("$.callsUsed.agent: is required");
    expect(text).toContain("$.callsUsed.classifierInference: expected number");
  });

  it("validates array items", () => {
    const issues = validateAgainstJsonSchema(
      { type: "array", items: { type: "string" } },
      ["a", 2]
    );

    expect(formatSchemaIssues(issues)).toContain("$[1]: expected string");
  });
});
