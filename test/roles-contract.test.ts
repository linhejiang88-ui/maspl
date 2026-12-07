import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseRolesConfig } from "../src/config/roles.js";
import {
  checkJudgeStructuredPayload,
  formatSchemaIssues,
  judgeBaseSchema,
  judgeMirrorProblems,
  mergeJudgeSchema,
  parseStructuredJson,
  validateAgainstJsonSchema
} from "../src/orchestration/protocols.js";

type RolesFile = {
  source: string;
  raw: string;
};

const judgeExamplePattern = /\{"decision"[^{}]*\}/g;

async function collectRolesFiles(): Promise<RolesFile[]> {
  const candidates = [path.resolve("agentroles.yaml")];
  const examplesDir = path.resolve("examples");
  if (existsSync(examplesDir)) {
    for (const entry of await readdir(examplesDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        candidates.push(path.join(examplesDir, entry.name, "agentroles.yaml"));
      }
    }
  }

  const files: RolesFile[] = [];
  for (const candidate of candidates) {
    if (!existsSync(candidate)) {
      continue;
    }
    files.push({ source: path.relative(process.cwd(), candidate), raw: await readFile(candidate, "utf8") });
  }
  return files;
}

function judgeExampleProblem(example: string, schema: Record<string, unknown>): string {
  const structured = parseStructuredJson(judgeBaseSchema, example);
  if (!structured.ok) {
    return structured.error;
  }

  const check = checkJudgeStructuredPayload(structured.data);
  if (!check.passed || !check.decision) {
    return `decision ${String(check.decision)} missing [${check.missing.join(", ")}] empty [${check.empty.join(
      ", "
    )}]`;
  }

  const value = structured.data as Record<string, unknown>;
  const issues = validateAgainstJsonSchema(schema, value);
  if (issues.length > 0) {
    return formatSchemaIssues(issues);
  }

  return judgeMirrorProblems(value, schema).join("; ");
}

describe("shipped roles contract", () => {
  it("declares outputSchema only on the judge role", async () => {
    const failures: string[] = [];
    for (const file of await collectRolesFiles()) {
      const config = parseRolesConfig(file.raw, file.source);
      for (const role of ["supervisor", "builder", "critic"] as const) {
        if (config[role].outputSchema) {
          failures.push(`${file.source}: ${role}.outputSchema must be removed, only the judge verdict is checked`);
        }
      }
    }

    expect(failures).toEqual([]);
  });

  it("keeps every judge prompt example compliant with the merged schema", async () => {
    const failures: string[] = [];
    for (const file of await collectRolesFiles()) {
      const config = parseRolesConfig(file.raw, file.source);
      const schema = mergeJudgeSchema(config.judge.outputSchema).schema;
      const examples = config.judge.prompt.match(judgeExamplePattern) ?? [];
      if (examples.length === 0) {
        failures.push(`${file.source}: judge prompt has no {"decision":...} example`);
      }
      for (const example of examples) {
        const problem = judgeExampleProblem(example, schema);
        if (problem) {
          failures.push(`${file.source}: judge example is not protocol compliant: ${problem} :: ${example}`);
        }
      }
    }

    expect(failures).toEqual([]);
  });
});
