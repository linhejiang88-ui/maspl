import { z } from "zod";

export type JudgeDecision = "SATISFIED" | "NOT_SATISFIED" | "NEED_HUMAN";

export type JudgeFieldKey =
  | "reason"
  | "modificationDirection"
  | "instructionToSupervisor"
  | "question"
  | "options"
  | "defaultIfBlank";

export type JudgeValidation = {
  decision: JudgeDecision | undefined;
  passed: boolean;
  missing: string[];
  empty: string[];
};

export const dispatchAgents = ["builder", "critic", "judge", "human", "done"] as const;

const dispatchFields = z.object({
  nextAgent: z.enum(dispatchAgents).describe("The agent to dispatch next."),
  task: z
    .string()
    .min(1)
    .describe(
      "Self-contained instructions for the next agent. For done this is the final result shown to the user; for human this is the blocking question with numbered options, impacts, and a blank-input default."
    )
});

export const dispatchOutputSchema = dispatchFields;
export type DispatchOutput = z.infer<typeof dispatchOutputSchema>;
export const dispatchJsonSchema = z.toJSONSchema(dispatchOutputSchema, { target: "draft-2020-12" });

type JudgeDecisionSpec = {
  decision: JudgeDecision;
  required: JudgeFieldKey[];
  example: Record<string, unknown>;
};

const judgeFieldLabels: Record<JudgeFieldKey, string> = {
  reason: "Reason",
  modificationDirection: "Modification direction",
  instructionToSupervisor: "Instruction to Supervisor",
  question: "Question",
  options: "Options",
  defaultIfBlank: "Default if blank"
};

const judgeFieldNotes: Partial<Record<JudgeFieldKey, string>> = {
  options: " (numbered choices with impacts)"
};

const judgeFieldDescriptions: Record<JudgeFieldKey, string> = {
  reason: "Non-empty justification for the decision.",
  modificationDirection: "NOT_SATISFIED only: what must change and why.",
  instructionToSupervisor: "NOT_SATISFIED and NEED_HUMAN only: the concrete next instruction for the Supervisor.",
  question: "NEED_HUMAN only: the blocking question for the human.",
  options: "NEED_HUMAN only: numbered selectable options, each with its impact.",
  defaultIfBlank: "NEED_HUMAN only: assumption used when the human leaves the answer blank."
};

const judgeFieldJsonSchemas: Record<JudgeFieldKey, Record<string, unknown>> = {
  reason: { type: "string", minLength: 1, description: judgeFieldDescriptions.reason },
  modificationDirection: {
    type: "string",
    minLength: 1,
    description: judgeFieldDescriptions.modificationDirection
  },
  instructionToSupervisor: {
    type: "string",
    minLength: 1,
    description: judgeFieldDescriptions.instructionToSupervisor
  },
  question: { type: "string", minLength: 1, description: judgeFieldDescriptions.question },
  options: {
    type: "array",
    minItems: 1,
    items: { type: "string", minLength: 1 },
    description: judgeFieldDescriptions.options
  },
  defaultIfBlank: { type: "string", minLength: 1, description: judgeFieldDescriptions.defaultIfBlank }
};

// NOT_SATISFIED is listed first on purpose: the injected protocol shows the
// non-passing decision before SATISFIED so the Judge does not anchor on approval.
export const judgeDecisionSpecs: JudgeDecisionSpec[] = [
  {
    decision: "NOT_SATISFIED",
    required: ["reason", "modificationDirection", "instructionToSupervisor"],
    example: {
      decision: "NOT_SATISFIED",
      reason: "<why the goal or plan is not satisfied>",
      modificationDirection: "<what must change and why>",
      instructionToSupervisor: "<specific next instruction, usually dispatch Builder or Critic with the missing work>"
    }
  },
  {
    decision: "SATISFIED",
    required: ["reason"],
    example: {
      decision: "SATISFIED",
      reason: "<non-empty reason>"
    }
  },
  {
    decision: "NEED_HUMAN",
    required: ["reason", "question", "options", "defaultIfBlank", "instructionToSupervisor"],
    example: {
      decision: "NEED_HUMAN",
      reason: "<why human judgment is required>",
      question: "<blocking question>",
      options: ["1. <option and impact>", "2. <option and impact>"],
      defaultIfBlank: "<default assumption>",
      instructionToSupervisor: "Ask the human before continuing."
    }
  }
];

const judgeDecisions = judgeDecisionSpecs.map((spec) => spec.decision);

const requiredFieldsByDecision = new Map<JudgeDecision, JudgeFieldKey[]>(
  judgeDecisionSpecs.map((spec) => [spec.decision, spec.required])
);

const judgeFields = z.looseObject({
  decision: z
    .enum(judgeDecisions as [JudgeDecision, ...JudgeDecision[]])
    .describe("The single judge decision."),
  reason: z.string().optional().describe(judgeFieldDescriptions.reason),
  modificationDirection: z.string().optional().describe(judgeFieldDescriptions.modificationDirection),
  instructionToSupervisor: z.string().optional().describe(judgeFieldDescriptions.instructionToSupervisor),
  question: z.string().optional().describe(judgeFieldDescriptions.question),
  options: z.array(z.string()).optional().describe(judgeFieldDescriptions.options),
  defaultIfBlank: z.string().optional().describe(judgeFieldDescriptions.defaultIfBlank)
});

export const judgeBaseSchema = judgeFields;
export type JudgeOutputFields = z.infer<typeof judgeBaseSchema>;

export function judgeFieldProblems(value: JudgeOutputFields): { missing: string[]; empty: string[] } {
  const missing: string[] = [];
  const empty: string[] = [];
  for (const field of requiredFieldsByDecision.get(value.decision) ?? []) {
    const label = judgeFieldLabels[field];
    const raw = (value as Record<string, unknown>)[field];
    if (raw === undefined || raw === null) {
      missing.push(label);
      continue;
    }
    if (typeof raw === "string" && raw.trim().length === 0) {
      empty.push(label);
      continue;
    }
    if (Array.isArray(raw) && raw.filter((item) => typeof item === "string" && item.trim().length > 0).length === 0) {
      empty.push(label);
    }
  }
  return { missing, empty };
}

export function judgeDecisionFields(decision: JudgeDecision): { key: JudgeFieldKey; label: string }[] {
  return (requiredFieldsByDecision.get(decision) ?? []).map((key) => ({ key, label: judgeFieldLabels[key] }));
}

export type MergedJudgeSchema = {
  schema: Record<string, unknown>;
  warnings: string[];
};

const builtInJudgeProperties: Record<string, unknown> = {
  decision: {
    type: "string",
    enum: judgeDecisions,
    description: "The single judge decision."
  },
  ...Object.fromEntries(Object.entries(judgeFieldJsonSchemas))
};

const builtInJudgeAnyOf = judgeDecisionSpecs.map((spec) => ({
  properties: { decision: { const: spec.decision } },
  required: ["decision", ...spec.required]
}));

// The decision table is the only source of the built-in contract: a role schema may
// add project fields, but it cannot drop or retype a field the Runtime validates.
export function mergeJudgeSchema(roleSchema?: Record<string, unknown>): MergedJudgeSchema {
  const warnings: string[] = [];
  const schema: Record<string, unknown> = {
    type: "object",
    properties: { ...builtInJudgeProperties },
    required: ["decision"],
    anyOf: builtInJudgeAnyOf
  };

  if (!roleSchema) {
    return { schema, warnings };
  }

  const roleProperties = (roleSchema.properties ?? {}) as Record<string, unknown>;
  for (const [key, value] of Object.entries(roleProperties)) {
    if (key in builtInJudgeProperties) {
      warnings.push(`judge outputSchema property "${key}" is built in and was kept as defined by the Runtime.`);
      continue;
    }
    (schema.properties as Record<string, unknown>)[key] = value;
  }

  const roleRequired = Array.isArray(roleSchema.required) ? (roleSchema.required as string[]) : [];
  const required = new Set<string>(["decision", ...roleRequired]);
  schema.required = [...required];

  if (roleSchema.additionalProperties === false) {
    schema.additionalProperties = false;
  }

  return { schema, warnings };
}

export const judgeJsonSchema = mergeJudgeSchema().schema;

export function judgeMirrorProblems(value: Record<string, unknown>, schema: Record<string, unknown>): string[] {
  const properties = (schema.properties ?? {}) as Record<string, unknown>;
  if (!("satisfiedResult" in properties)) {
    return [];
  }

  const expected = value.decision === "SATISFIED";
  if (typeof value.satisfiedResult !== "boolean") {
    return [`satisfiedResult must be a boolean mirroring decision (expected ${expected})`];
  }
  if (value.satisfiedResult !== expected) {
    return [`satisfiedResult (${String(value.satisfiedResult)}) contradicts decision ${String(value.decision)}`];
  }

  return [];
}

export type SchemaIssue = { path: string; message: string };

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case "object":
      return typeof value === "object" && value !== null && !Array.isArray(value);
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return true;
  }
}

export function validateAgainstJsonSchema(schema: unknown, value: unknown, path = "$"): SchemaIssue[] {
  if (typeof schema !== "object" || schema === null) {
    return [];
  }
  const s = schema as Record<string, unknown>;

  if (Array.isArray(s.type) || typeof s.type === "string") {
    const types = (Array.isArray(s.type) ? s.type : [s.type]) as string[];
    if (!types.some((type) => typeMatches(type, value))) {
      return [{ path, message: `expected ${types.join(" or ")}` }];
    }
  }

  const issues: SchemaIssue[] = [];

  if (Array.isArray(s.enum) && !s.enum.includes(value)) {
    issues.push({ path, message: `must be one of: ${s.enum.join(", ")}` });
  }

  if (value !== null && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const required = Array.isArray(s.required) ? (s.required as string[]) : [];
    for (const key of required) {
      if (obj[key] === undefined) {
        issues.push({ path: `${path}.${key}`, message: "is required" });
      }
    }
    const properties = (s.properties ?? {}) as Record<string, unknown>;
    for (const [key, childSchema] of Object.entries(properties)) {
      if (obj[key] !== undefined) {
        issues.push(...validateAgainstJsonSchema(childSchema, obj[key], `${path}.${key}`));
      }
    }
    if (s.additionalProperties === false) {
      for (const key of Object.keys(obj)) {
        if (!(key in properties)) {
          issues.push({ path: `${path}.${key}`, message: "unexpected field not in the schema" });
        }
      }
    } else if (typeof s.additionalProperties === "object" && s.additionalProperties !== null) {
      for (const [key, entry] of Object.entries(obj)) {
        if (!(key in properties)) {
          issues.push(...validateAgainstJsonSchema(s.additionalProperties, entry, `${path}.${key}`));
        }
      }
    }
  }

  if (Array.isArray(value) && typeof s.items === "object" && s.items !== null) {
    value.forEach((item, index) => {
      issues.push(...validateAgainstJsonSchema(s.items, item, `${path}[${index}]`));
    });
  }

  return issues;
}

export function formatSchemaIssues(issues: SchemaIssue[]): string {
  const shown = issues.slice(0, 8).map((issue) => `${issue.path}: ${issue.message}`).join("; ");
  return issues.length > 8 ? `${shown}; (+${issues.length - 8} more)` : shown;
}

function listFields(fields: JudgeFieldKey[]): string {
  const named = fields.map((field) => `${field}${judgeFieldNotes[field] ?? ""}`);
  if (named.length === 1) {
    return named[0];
  }
  return `${named.slice(0, -1).join(", ")}, and ${named[named.length - 1]}`;
}

function listDecisions(decisions: JudgeDecision[]): string {
  if (decisions.length === 1) {
    return decisions[0];
  }
  return `${decisions.slice(0, -1).join(", ")}, or ${decisions[decisions.length - 1]}`;
}

export const judgeProtocolRules = [
  `Return exactly one decision: ${listDecisions(judgeDecisions)}.`,
  ...judgeDecisionSpecs.map((spec) => `${spec.decision} requires non-empty ${listFields(spec.required)}.`),
  "Do not return a bare decision without the required fields."
];

export function checkJudgeStructuredPayload(value: unknown): JudgeValidation {
  const parsed = judgeBaseSchema.safeParse(value);
  if (!parsed.success) {
    const issues = parsed.error.issues.map(
      (issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`
    );
    return { decision: undefined, passed: false, missing: issues, empty: [] };
  }
  const problems = judgeFieldProblems(parsed.data);
  return {
    decision: parsed.data.decision,
    passed: problems.missing.length === 0 && problems.empty.length === 0,
    missing: problems.missing,
    empty: problems.empty
  };
}

export function structuredOutputInstruction(label: string, schema: unknown, rules: string[] = []): string {
  const lines = [
    `${label}: return exactly one JSON object matching this JSON Schema and nothing else (no prose, no markdown fences):`,
    JSON.stringify(schema)
  ];
  if (rules.length > 0) {
    lines.push("Rules:", ...rules.map((rule) => `- ${rule}`));
  }
  return lines.join("\n");
}

export function judgeProtocolInstructionFor(schema: Record<string, unknown>): string {
  const lines = [
    structuredOutputInstruction("Judge protocol for this turn", schema, judgeProtocolRules),
    "Examples:"
  ];
  for (const spec of judgeDecisionSpecs) {
    lines.push(`${spec.decision}:`, JSON.stringify(spec.example));
  }
  return lines.join("\n");
}

export const dispatchProtocolInstruction = structuredOutputInstruction(
  "Runtime dispatch protocol",
  dispatchJsonSchema,
  [
    "nextAgent must be one of: builder, critic, judge, human, done.",
    "task must be non-empty and self-contained for the target agent."
  ]
);

export const judgeProtocolInstruction = judgeProtocolInstructionFor(judgeJsonSchema);

function stripJsonFence(text: string): string {
  const fence = text.match(/^\s*```(?:json)?\s*([\s\S]*?)\s*```\s*$/i);
  return fence?.[1] ?? text;
}

export type StructuredParseResult<T> =
  | { ok: true; data: T }
  | { ok: false; sawJson: boolean; error: string };

export function parseStructuredObject(raw: string | undefined): StructuredParseResult<Record<string, unknown>> {
  return parseStructuredJson(z.looseObject({}), raw);
}

function jsonCandidates(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) {
    return [];
  }

  const fenced = stripJsonFence(trimmed);
  const candidates = [fenced];
  const start = fenced.indexOf("{");
  const end = fenced.lastIndexOf("}");
  if (start !== -1 && end > start && fenced.slice(start, end + 1) !== fenced) {
    candidates.push(fenced.slice(start, end + 1));
  }
  return candidates;
}

export function parseStructuredJson<T>(schema: z.ZodType<T>, raw: string | undefined): StructuredParseResult<T> {
  const candidates = jsonCandidates(raw ?? "");
  if (candidates.length === 0) {
    return { ok: false, sawJson: false, error: "output is empty or not a JSON object" };
  }

  let lastError = "";
  let sawJson = false;
  for (const candidate of candidates) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    sawJson = true;
    const result = schema.safeParse(parsed);
    if (result.success) {
      return { ok: true, data: result.data };
    }
    lastError = result.error.issues
      .map((issue) => `${issue.path.join(".") || "<root>"}: ${issue.message}`)
      .join("; ");
  }

  return {
    ok: false,
    sawJson,
    error: lastError || "output does not contain a JSON object matching the schema"
  };
}
