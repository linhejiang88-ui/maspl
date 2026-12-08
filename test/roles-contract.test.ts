import { existsSync } from "node:fs";
import { readdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { parseRolesConfig } from "../src/config/roles.js";
import { checkJudgeStructuredPayload, jsonObjectSchema, parseStructuredJson } from "../src/orchestration/protocols.js";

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

const judgeBuiltInFieldArrays = [
  "decision",
  "reason",
  "modificationDirection",
  "instructionToSupervisor",
  "question",
  "options",
  "defaultIfBlank"
];

// Codex strict structured output can only emit the built-in fields, so a shipped example
// that asks for anything else would describe output the Judge cannot produce.
function judgeExampleProblem(example: string): string {
  const structured = parseStructuredJson(jsonObjectSchema, example);
  if (!structured.ok) {
    return structured.error;
  }

  const check = checkJudgeStructuredPayload(structured.data);
  if (!check.passed || !check.decision) {
    return `decision ${String(check.decision)} missing [${check.missing.join(", ")}] empty [${check.empty.join(
      ", "
    )}] invalid [${check.invalid.join(", ")}]`;
  }

  const extras = Object.keys(structured.data).filter((key) => !judgeBuiltInFieldArrays.includes(key));
  return extras.length > 0 ? `fields outside the built-in contract: ${extras.join(", ")}` : "";
}

describe("shipped roles contract", () => {
  it("declares no role outputSchema, since the Runtime ignores all of them", async () => {
    const failures: string[] = [];
    for (const file of await collectRolesFiles()) {
      const config = parseRolesConfig(file.raw, file.source);
      for (const role of ["supervisor", "builder", "critic", "judge"] as const) {
        if (config[role].outputSchema) {
          failures.push(`${file.source}: ${role}.outputSchema must be removed, the Runtime ignores it`);
        }
      }
    }

    expect(failures).toEqual([]);
  });

  it("keeps every judge prompt example compliant with the built-in contract", async () => {
    const failures: string[] = [];
    for (const file of await collectRolesFiles()) {
      const config = parseRolesConfig(file.raw, file.source);
      const examples = config.judge.prompt.match(judgeExamplePattern) ?? [];
      if (examples.length === 0) {
        failures.push(`${file.source}: judge prompt has no {"decision":...} example`);
      }
      for (const example of examples) {
        const problem = judgeExampleProblem(example);
        if (problem) {
          failures.push(`${file.source}: judge example is not protocol compliant: ${problem} :: ${example}`);
        }
      }
    }

    expect(failures).toEqual([]);
  });
});
