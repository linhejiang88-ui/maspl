import { z } from "zod";
import type { JudgeDecisionRecord } from "./types.js";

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
  invalid: string[];
  // 解析后的裁决，只在校验通过时有值。
  value: Record<string, unknown> | undefined;
};

const dispatchAgentArrays = ["builder", "critic", "judge", "human", "done"] as const;

export const dispatchOutputSchema = z.object({
  nextAgent: z.enum(dispatchAgentArrays).describe("The agent to dispatch next."),
  task: z
    .string()
    .trim()
    .min(1)
    .describe(
      "Self-contained instructions for the next agent. For done this is the final result shown to the user; for human this is the blocking question with numbered options, impacts, and a blank-input default."
    )
});

export const dispatchJsonSchema = z.toJSONSchema(dispatchOutputSchema, { target: "draft-2020-12" });

type JudgeFieldSpec = {
  label: string;
  description: string;
  // 列表字段存放编号选项，其余字段都是自由文本。
  list?: boolean;
  note?: string;
};

const judgeFieldSpecs: Record<JudgeFieldKey, JudgeFieldSpec> = {
  reason: { label: "Reason", description: "Non-empty justification for the decision." },
  modificationDirection: {
    label: "Modification direction",
    description: "NOT_SATISFIED only: what must change and why."
  },
  instructionToSupervisor: {
    label: "Instruction to Supervisor",
    description: "NOT_SATISFIED and NEED_HUMAN only: the concrete next instruction for the Supervisor."
  },
  question: { label: "Question", description: "NEED_HUMAN only: the blocking question for the human." },
  options: {
    label: "Options",
    description: "NEED_HUMAN only: numbered selectable options, each with its impact.",
    list: true,
    note: " (numbered choices with impacts)"
  },
  defaultIfBlank: {
    label: "Default if blank",
    description: "NEED_HUMAN only: assumption used when the human leaves the answer blank."
  }
};

const judgeFieldKeyArrays = Object.keys(judgeFieldSpecs) as JudgeFieldKey[];

type JudgeDecisionSpec = {
  decision: JudgeDecision;
  required: JudgeFieldKey[];
  example: Record<string, unknown>;
};

// 内置决策表：每种裁决的必填字段和示例。NOT_SATISFIED 故意排在第一位，
// 注入的协议先展示不通过的裁决，避免 Judge 被 SATISFIED 先入为主。
export const judgeDecisionSpecArrays: JudgeDecisionSpec[] = [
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

const judgeDecisionArrays = judgeDecisionSpecArrays.map((spec) => spec.decision) as [
  JudgeDecision,
  ...JudgeDecision[]
];

const requiredFieldMaps = new Map<JudgeDecision, JudgeFieldKey[]>(
  judgeDecisionSpecArrays.map((spec) => [spec.decision, spec.required])
);

/**
 * 返回某个裁决在决策表中的必填字段及其展示名，按决策表声明的顺序排列。
 */
export function judgeDecisionFields(decision: JudgeDecision): { key: JudgeFieldKey; label: string }[] {
  return (requiredFieldMaps.get(decision) ?? []).map((key) => ({ key, label: judgeFieldSpecs[key].label }));
}

/**
 * 判断字符串去掉首尾空白后是否非空。
 */
function hasText(value: string): boolean {
  return value.trim().length > 0;
}

/**
 * 生成必填字段的 zod 校验：文本字段必须非空；列表字段至少要有一项非空。
 * 空值用 custom issue 报错，这样会被归为"为空"而不是"缺失"。
 */
function requiredJudgeField(key: JudgeFieldKey): z.ZodType {
  const spec = judgeFieldSpecs[key];
  if (spec.list) {
    return z
      .array(z.string())
      .refine((items) => items.some(hasText), { message: "must contain a non-blank entry" })
      .describe(spec.description);
  }
  return z.string().refine(hasText, { message: "must not be blank" }).describe(spec.description);
}

/**
 * 生成非必填字段的 zod 校验，允许缺省或 null：Codex 的严格结构化输出会把该裁决用不到的字段都填成 null。
 */
function optionalJudgeField(key: JudgeFieldKey): z.ZodType {
  const spec = judgeFieldSpecs[key];
  return (spec.list ? z.array(z.string()) : z.string()).nullish().describe(spec.description);
}

/**
 * 为决策表中的一种裁决生成 zod 分支：`decision` 固定为该裁决，必填字段严格校验，其余内置字段可选。
 * 对象是 loose 的：角色 prompt 额外要求的字段会被忽略，不会导致校验失败。
 */
function judgeDecisionBranch(spec: JudgeDecisionSpec) {
  const shape: Record<string, z.ZodType> = { decision: z.literal(spec.decision) };
  for (const key of spec.required) {
    shape[key] = requiredJudgeField(key);
  }
  for (const key of judgeFieldKeyArrays) {
    if (!(key in shape)) {
      shape[key] = optionalJudgeField(key);
    }
  }
  return z.looseObject(shape);
}

// Runtime 唯一的 Judge 校验器，完全由决策表生成；角色配置里的 `outputSchema` 不参与。
export const judgeOutputSchema = z.discriminatedUnion(
  "decision",
  judgeDecisionSpecArrays.map(judgeDecisionBranch) as unknown as [
    ReturnType<typeof judgeDecisionBranch>,
    ...ReturnType<typeof judgeDecisionBranch>[]
  ]
);

// 展示给 Judge、下发给 backend 的单层对象 schema。各裁决的必填要求写在协议规则里，由 `judgeOutputSchema` 校验；
// 用单层对象是因为 Codex 结构化输出要求根节点是 object。所有裁决都必填的字段（reason）在这里也是必填。
const judgeResponseSchema = z.object({
  decision: z.enum(judgeDecisionArrays).describe("The single judge decision."),
  ...Object.fromEntries(
    judgeFieldKeyArrays.map((key) => {
      const spec = judgeFieldSpecs[key];
      const field = spec.list ? z.array(z.string().min(1)).min(1) : z.string().min(1);
      const requiredByAll = judgeDecisionSpecArrays.every((entry) => entry.required.includes(key));
      return [key, (requiredByAll ? field : field.optional()).describe(spec.description)];
    })
  )
});

export const judgeJsonSchema = z.toJSONSchema(judgeResponseSchema, { target: "draft-2020-12" });

// 任意 JSON 对象：先确认 Judge 输出是对象，再逐字段校验裁决。
export const jsonObjectSchema = z.record(z.string(), z.unknown());

/**
 * 判断值是否为普通对象（排除 null 和数组）。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 把 zod 校验问题格式化成 `路径: 信息`，根节点显示为 `<root>`。
 */
function formatIssue(issue: z.core.$ZodIssue): string {
  return `${issue.path.join(".") || "<root>"}: ${issue.message}`;
}

/**
 * 按决策表校验一个已解析的 Judge 裁决对象。
 *
 * 通过时返回解析后的值；不通过时把问题分成缺失、为空、非法三类，供重试 prompt 和日志使用。
 * 连 `decision` 都无法识别时，`decision` 为 undefined，所有问题都放在 `missing` 里。
 */
export function checkJudgeStructuredPayload(value: unknown): JudgeValidation {
  const parsed = judgeOutputSchema.safeParse(value);
  if (parsed.success) {
    return {
      decision: parsed.data.decision as JudgeDecision,
      passed: true,
      missing: [],
      empty: [],
      invalid: [],
      value: parsed.data as Record<string, unknown>
    };
  }

  const record = isRecord(value) ? value : undefined;
  const decision = judgeDecisionArrays.find((entry) => entry === record?.decision);
  if (!record || !decision) {
    return {
      decision: undefined,
      passed: false,
      missing: parsed.error.issues.map(formatIssue),
      empty: [],
      invalid: [],
      value: undefined
    };
  }

  const missing: string[] = [];
  const empty: string[] = [];
  const invalid: string[] = [];
  for (const issue of parsed.error.issues) {
    const key = issue.path[0];
    if (typeof key === "string" && key in judgeFieldSpecs) {
      const label = judgeFieldSpecs[key as JudgeFieldKey].label;
      const raw = record[key];
      if (raw === undefined || raw === null) {
        missing.push(label);
        continue;
      }
      if (issue.code === "custom") {
        empty.push(label);
        continue;
      }
    }
    invalid.push(formatIssue(issue));
  }
  return { decision, passed: false, missing, empty, invalid, value: undefined };
}

// Human 代替 Judge 裁决时看到的选项顺序；编号回答（"1"、"2" ……）按位置对应到裁决。
export const humanJudgeChoiceArrays = ["SATISFIED", "NOT_SATISFIED", "NEED_HUMAN"] as const satisfies readonly JudgeDecision[];

const humanJudgeNumberPattern = new RegExp(
  `^\\s*(?:AUTO-PASS\\s*:\\s*)?([1-${humanJudgeChoiceArrays.length}])\\b`,
  "i"
);

/**
 * 从 Human 的回答中解析出裁决，识别不了时返回 undefined。
 *
 * 先匹配裁决名（大小写不限，下划线可写成空格），再匹配开头的编号，编号可带 `AUTO-PASS:` 前缀。
 * NOT_SATISFIED 包含 "SATISFIED"，所以较长的名字先匹配。
 */
export function parseHumanJudgeDecision(answer: string): JudgeDecision | undefined {
  const upper = answer.toUpperCase();
  if (/NOT[_ ]SATISFIED/.test(upper)) {
    return "NOT_SATISFIED";
  }
  if (/NEED[_ ]HUMAN/.test(upper)) {
    return "NEED_HUMAN";
  }
  if (/\bSATISFIED\b/.test(upper)) {
    return "SATISFIED";
  }
  const numbered = answer.match(humanJudgeNumberPattern);
  if (numbered) {
    return humanJudgeChoiceArrays[Number(numbered[1]) - 1];
  }
  return undefined;
}

/**
 * 用 Human 选定的裁决和字段生成裁决记录，并标记来源为 human。
 *
 * 记录和 Judge 的输出走同一张决策表校验，决策表要求的字段不可能缺失；不满足时直接抛错，属于编程错误。
 */
export function buildHumanJudgeRecord(decision: JudgeDecision, fields: Record<string, unknown>): JudgeDecisionRecord {
  const check = checkJudgeStructuredPayload({ ...fields, decision });
  if (!check.passed || !check.value) {
    const problems = [...check.missing, ...check.empty, ...check.invalid].join("; ");
    throw new Error(`Human ${decision} record does not satisfy the Judge decision table: ${problems}`);
  }
  return { decision, fields: check.value, source: "human" };
}

/**
 * 把字段列表拼成英文枚举（`a, b, and c`），列表类字段附带说明，用于协议规则文本。
 */
function listFields(fields: JudgeFieldKey[]): string {
  const named = fields.map((field) => `${field}${judgeFieldSpecs[field].note ?? ""}`);
  if (named.length === 1) {
    return named[0];
  }
  return `${named.slice(0, -1).join(", ")}, and ${named[named.length - 1]}`;
}

/**
 * 把裁决列表拼成英文选择句式（`a, b, or c`），用于协议规则文本。
 */
function listDecisions(decisions: JudgeDecision[]): string {
  if (decisions.length === 1) {
    return decisions[0];
  }
  return `${decisions.slice(0, -1).join(", ")}, or ${decisions[decisions.length - 1]}`;
}

const judgeProtocolRuleArrays = [
  `Return exactly one decision: ${listDecisions(judgeDecisionArrays)}.`,
  ...judgeDecisionSpecArrays.map((spec) => `${spec.decision} requires non-empty ${listFields(spec.required)}.`),
  "Fields the chosen decision does not require may be omitted or null.",
  "Do not return a bare decision without the required fields."
];

/**
 * 生成结构化输出的协议说明：要求只返回一个符合 schema 的 JSON 对象，附上 schema 原文和可选规则列表。
 * 注入 prompt 时使用，供不支持约束解码的 backend（如 Claude）按说明输出。
 */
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

export const dispatchProtocolInstruction = structuredOutputInstruction(
  "Runtime dispatch protocol",
  dispatchJsonSchema,
  [
    "nextAgent must be one of: builder, critic, judge, human, done.",
    "task must be non-empty and self-contained for the target agent."
  ]
);

export const judgeProtocolInstruction = [
  structuredOutputInstruction("Judge protocol for this turn", judgeJsonSchema, judgeProtocolRuleArrays),
  "Examples:",
  ...judgeDecisionSpecArrays.flatMap((spec) => [`${spec.decision}:`, JSON.stringify(spec.example)])
].join("\n");

/**
 * 输出整体是一个 Markdown 代码块时去掉围栏（有无语言标记都可以），否则原样返回。
 */
export function stripCodeFence(text: string): string {
  const fence = text.match(/^\s*```(?:json\b|[\w-]+[ \t]*(?=\n))?\s*([\s\S]*?)\s*```\s*$/i);
  return fence?.[1] ?? text;
}

type StructuredParseResult<T> =
  | { ok: true; data: T }
  // sawJson：至少一个候选能解析成 JSON。wholeJson：去掉围栏后整段输出就是一个 JSON 文档，不是引用了 JSON 的散文。
  | { ok: false; sawJson: boolean; wholeJson: boolean; error: string };

/**
 * 列出可能是 JSON 的候选文本：先是去掉围栏的整段输出，再是其中第一个 `{` 到最后一个 `}` 的片段，
 * 后者用来兜底对象前后夹带散文的情况。
 */
function jsonCandidates(text: string): string[] {
  const trimmed = text.trim();
  if (!trimmed) {
    return [];
  }

  const fenced = stripCodeFence(trimmed);
  const candidates = [fenced];
  const start = fenced.indexOf("{");
  const end = fenced.lastIndexOf("}");
  if (start !== -1 && end > start && fenced.slice(start, end + 1) !== fenced) {
    candidates.push(fenced.slice(start, end + 1));
  }
  return candidates;
}

/**
 * 把 Agent 输出解析成符合 schema 的 JSON，依次尝试各个候选，第一个通过校验的胜出。
 *
 * 失败时返回最后一次的校验错误，并用 `sawJson` / `wholeJson` 说明输出是否含 JSON、是否整段都是 JSON，
 * 调用方据此决定要不要回退到行格式解析。
 */
export function parseStructuredJson<T>(schema: z.ZodType<T>, raw: string | undefined): StructuredParseResult<T> {
  const candidates = jsonCandidates(raw ?? "");
  if (candidates.length === 0) {
    return { ok: false, sawJson: false, wholeJson: false, error: "output is empty or not a JSON object" };
  }

  let lastError = "";
  let sawJson = false;
  let wholeJson = false;
  for (const [index, candidate] of candidates.entries()) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(candidate);
    } catch {
      continue;
    }
    sawJson = true;
    wholeJson ||= index === 0;
    const result = schema.safeParse(parsed);
    if (result.success) {
      return { ok: true, data: result.data };
    }
    lastError = result.error.issues.map(formatIssue).join("; ");
  }

  return {
    ok: false,
    sawJson,
    wholeJson,
    error: lastError || "output does not contain a JSON object matching the schema"
  };
}
