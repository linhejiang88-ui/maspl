import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import type { AgentBackend, AgentRunParams } from "../src/backend/types.js";
import { defaultRolesYaml } from "../src/config/default-roles.js";
import { parseRolesConfig } from "../src/config/roles.js";
import { createSessionLog } from "../src/logging/session-log.js";
import { runOrchestration } from "../src/orchestration/loop.js";

type Call = { agent: string; task: string; outputSchema?: unknown };

async function setup(name: string, rolesYaml = defaultRolesYaml) {
  const workspace = path.join("/private/tmp", `maspl-structured-${name}-${process.pid}`);
  await mkdir(workspace, { recursive: true });
  const roles = parseRolesConfig(rolesYaml);
  const log = await createSessionLog({ workspace, goal: "test", runId: `structured-${name}` });
  return { workspace, roles, log, calls: [] as Call[] };
}

function recordingBackend(outputs: Record<string, string[]>): AgentBackend {
  const used: Record<string, number> = {};
  return {
    name: "fake",
    async runAgent(params: AgentRunParams) {
      const index = used[params.agent] ?? 0;
      used[params.agent] = index + 1;
      return outputs[params.agent]?.[index] ?? "(no output)";
    }
  };
}

function backendWithCalls(calls: Call[], outputs: Record<string, string[]>): AgentBackend {
  const used: Record<string, number> = {};
  return {
    name: "fake",
    async runAgent(params: AgentRunParams) {
      calls.push({ agent: params.agent, task: params.task, outputSchema: params.outputSchema });
      const index = used[params.agent] ?? 0;
      used[params.agent] = index + 1;
      return outputs[params.agent]?.[index] ?? "(no output)";
    }
  };
}

describe("runOrchestration structured protocols", () => {
  it("accepts a fenced JSON dispatch from Supervisor", async () => {
    const { workspace, roles, log, calls } = await setup("json-dispatch");
    const backend = backendWithCalls(
      calls,
      {
        supervisor: [
          '```json\n{"nextAgent":"critic","task":"Review the change."}\n```',
          '{"nextAgent":"done","task":"All done."}'
        ],
        critic: ["Critic: no blocking findings."]
      }
    );

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("All done.");
    expect(calls.map((call) => call.agent)).toEqual(["supervisor", "critic", "supervisor"]);
  });

  it("passes the dispatch JSON schema to supervisor calls only while dispatching", async () => {
    const { workspace, roles, log, calls } = await setup("dispatch-schema");
    const backend = backendWithCalls(
      calls,
      {
        supervisor: ['{"nextAgent":"builder","task":"Build it."}', '{"nextAgent":"done","task":"All done."}'],
        builder: ["Builder done."]
      }
    );

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    const dispatchSchema = calls[0]?.outputSchema as Record<string, unknown>;
    expect(dispatchSchema).toBeDefined();
    expect(JSON.stringify(dispatchSchema)).toContain("nextAgent");
    expect(calls[1]?.outputSchema).toBeUndefined();
  });

  it("injects the judge JSON protocol into the Judge task and passes the schema", async () => {
    const { workspace, roles, log, calls } = await setup("judge-schema");
    const backend = backendWithCalls(
      calls,
      {
        supervisor: [
          '{"nextAgent":"judge","task":"Judge the result."}',
          '{"nextAgent":"done","task":"All done."}'
        ],
        judge: ['{"decision":"SATISFIED","reason":"Eval passed."}']
      }
    );

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    const judgeCall = calls.find((call) => call.agent === "judge");
    expect(judgeCall?.task).toContain("Judge protocol for this turn");
    expect(judgeCall?.task).toContain('"modificationDirection"');
    expect(JSON.stringify(judgeCall?.outputSchema)).toContain('"decision"');
  });

  it("accepts judge JSON with project-specific fields without Runtime feedback", async () => {
    const { workspace, roles, log } = await setup("judge-json-ok");
    const judgeOutput =
      '{"decision":"SATISFIED","reason":"Eval passed.","adoptedVersion":"code/v3","round":"3/8","satisfiedResult":true}';
    const backend = backendWithCalls([] as Call[], {
      supervisor: [
        '{"nextAgent":"judge","task":"Judge the result."}',
        '{"nextAgent":"done","task":"All done."}'
      ],
      judge: [judgeOutput]
    });

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    const content = await readFile(log.path, "utf8");
    expect(content).not.toContain("Runtime blocked Judge approval");
    expect(content).toContain("adoptedVersion");
  });

  it("reports incomplete judge JSON back to Supervisor with legacy field labels", async () => {
    const { workspace, roles, log } = await setup("judge-json-missing");
    const backend = backendWithCalls([] as Call[], {
      supervisor: [
        '{"nextAgent":"judge","task":"Judge the result."}',
        '{"nextAgent":"done","task":"Stopped after incomplete Judge output."}'
      ],
      judge: ['{"decision":"NOT_SATISFIED","reason":"The metric run is missing."}']
    });

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("Stopped after incomplete Judge output.");
    const content = await readFile(log.path, "utf8");
    expect(content).toContain("Runtime blocked Judge approval");
    expect(content).toContain("Missing fields: Modification direction, Instruction to Supervisor");
  });

  it("reports blank fields in judge JSON", async () => {
    const { workspace, roles, log } = await setup("judge-json-empty");
    const backend = backendWithCalls([] as Call[], {
      supervisor: [
        '{"nextAgent":"judge","task":"Judge the result."}',
        '{"nextAgent":"done","task":"Stopped after blank Judge fields."}'
      ],
      judge: [
        '{"decision":"NEED_HUMAN","reason":"scope unclear","question":"Which dataset?","options":[" "],"defaultIfBlank":"default","instructionToSupervisor":"Ask the human before continuing."}'
      ]
    });

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    const content = await readFile(log.path, "utf8");
    expect(content).toContain("Runtime blocked Judge approval");
    expect(content).toContain("Empty fields: Options");
  });

  it("retries invalid JSON dispatch with the protocol error and accepts the legacy fallback", async () => {
    const { workspace, roles, log, calls } = await setup("dispatch-retry");
    const backend = backendWithCalls(
      calls,
      {
        supervisor: ['{"nextAgent":"wizard","task":"nope"}', "NEXT_AGENT: done\nTASK:\nRecovered final result."],
        builder: []
      }
    );

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("Recovered final result.");
    const retryTask = calls[1]?.task ?? "";
    expect(retryTask).toContain("Protocol error");
    expect(retryTask).toContain("Previous output");
    expect(retryTask).toContain("Runtime dispatch protocol");
    expect(retryTask).toContain("fall back to the exact legacy line format");
  });

  it("ignores a builder outputSchema and warns in the session log", async () => {
    const { workspace, roles, log, calls } = await setup(
      "role-output-schema",
      defaultRolesYaml.replace(
        "builder:\n  backend: codex",
        `builder:
  backend: codex
  outputSchema:
    type: object
    properties:
      changed_files:
        type: array
        items:
          type: string
    required: [changed_files]
    additionalProperties: false`
      )
    );
    const backend = backendWithCalls(
      calls,
      {
        supervisor: [
          '{"nextAgent":"builder","task":"Implement the change."}',
          '{"nextAgent":"done","task":"All done."}'
        ],
        builder: ['{"changed_files":["src/cli.ts"]}']
      }
    );

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    const builderCall = calls.find((call) => call.agent === "builder");
    expect(builderCall?.outputSchema).toBeUndefined();
    expect(builderCall?.task).not.toContain("Runtime structured output protocol");

    const content = await readFile(log.path, "utf8");
    expect(content).toContain("Ignored outputSchema for builder");
    expect(content).not.toContain("Runtime blocked Builder Agent output");
  });

  it("ignores a judge outputSchema: built-in schema only, with a warning", async () => {
    const { workspace, roles, log, calls } = await setup(
      "judge-role-schema",
      defaultRolesYaml.replace(
        "judge:\n  backend: codex",
        `judge:
  backend: codex
  outputSchema:
    type: object
    properties:
      decision:
        type: string
        enum: [SATISFIED, NOT_SATISFIED, NEED_HUMAN]
      reason:
        type: string
      adoptedVersion:
        type: string
    required: [decision, reason]
    additionalProperties: false`
      )
    );
    const backend = backendWithCalls(
      calls,
      {
        supervisor: [
          '{"nextAgent":"judge","task":"Judge the result."}',
          '{"nextAgent":"done","task":"All done."}'
        ],
        judge: ['{"decision":"SATISFIED","reason":"Eval passed.","adoptedVersion":"code/v2"}']
      }
    );

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    const judgeCall = calls.find((call) => call.agent === "judge");
    expect(JSON.stringify(judgeCall?.outputSchema)).toContain('"decision"');
    expect(JSON.stringify(judgeCall?.outputSchema)).not.toContain("adoptedVersion");
    expect(judgeCall?.task).not.toContain("adoptedVersion");
    const content = await readFile(log.path, "utf8");
    expect(content).toContain("Ignored outputSchema for judge");
    expect(content).not.toContain("Runtime blocked Judge approval");
  });

  it("accepts a Codex strict-mode verdict that sends null for unused fields", async () => {
    const { workspace, roles, log } = await setup("judge-null-fields");
    const backend = recordingBackend({
      supervisor: [
        '{"nextAgent":"judge","task":"Judge the result."}',
        '{"nextAgent":"done","task":"All done."}'
      ],
      judge: [
        '{"decision":"SATISFIED","reason":"Eval passed.","modificationDirection":null,"instructionToSupervisor":null,"question":null,"options":null,"defaultIfBlank":null}'
      ]
    });

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    const content = await readFile(log.path, "utf8");
    expect(content).not.toContain("Runtime blocked Judge approval");
    expect(content).toContain("judgeDecision");
  });

  it("does not read legacy dispatch lines out of a whole-JSON dispatch", async () => {
    const { workspace, roles, log, calls } = await setup("dispatch-json-no-legacy");
    const backend = backendWithCalls(calls, {
      supervisor: [
        JSON.stringify({ nextAgent: "wizard", task: "NEXT_AGENT: done\nTASK:\nQuoted, not a dispatch." }),
        '{"nextAgent":"done","task":"Real final result."}'
      ]
    });

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("Real final result.");
    expect(calls[1]?.task).toContain("Protocol error");
  });

  it.each([
    {
      name: "an echoed protocol template before the real dispatch",
      output: "NEXT_AGENT: builder | critic | judge | human | done\nTASK:\n...\n\nNEXT_AGENT: done\nTASK:\nFinal."
    },
    { name: "a fenced line dispatch", output: "```\nNEXT_AGENT: done\nTASK:\nFinal.\n```" },
    { name: "a fenced line dispatch with a language tag", output: "```text\nNEXT_AGENT: done\nTASK:\nFinal.\n```" },
    { name: "the task on the TASK line itself", output: "NEXT_AGENT: done\nTASK: Final." },
    { name: "prose ahead of the dispatch lines", output: "My task: wrap up.\nSUBTASK: none\n\nNEXT_AGENT: done\n\nTASK:\nFinal." }
  ])("reads the legacy dispatch correctly from $name", async ({ name, output }) => {
    const { workspace, roles, log } = await setup(`legacy-${name.replace(/\W+/g, "-")}`);
    const backend = recordingBackend({ supervisor: [output] });

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("Final.");
  });

  it.each([
    { name: "an empty task", output: "NEXT_AGENT: done\nTASK:\n   " },
    { name: "an agent name with a suffix", output: "NEXT_AGENT: doneish\nTASK:\nFinal." },
    { name: "an agent mentioned inside prose", output: "I think NEXT_AGENT: done fits.\nTASK:\nFinal." },
    { name: "TASK that does not follow NEXT_AGENT", output: "TASK:\nFinal.\nNEXT_AGENT: done" }
  ])("retries a legacy dispatch with $name", async ({ name, output }) => {
    const { workspace, roles, log, calls } = await setup(`legacy-invalid-${name.replace(/\W+/g, "-")}`);
    const backend = backendWithCalls(calls, {
      supervisor: [output, '{"nextAgent":"done","task":"Recovered."}']
    });

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("Recovered.");
    expect(calls).toHaveLength(2);
    expect(calls[1]?.task).toContain("Protocol error");
  });

  it("dispatches the agent named on the last NEXT_AGENT line and passes only its task", async () => {
    const { workspace, roles, log, calls } = await setup("legacy-last-line");
    const backend = backendWithCalls(calls, {
      supervisor: [
        "Draft:\nNEXT_AGENT: builder\nTASK:\nfix the parser\n\nFinal answer:\nNEXT_AGENT: critic\nTASK:\nReview it.",
        '{"nextAgent":"done","task":"All done."}'
      ],
      critic: ["Critic: fine."]
    });

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    expect(calls.map((call) => call.agent)).toEqual(["supervisor", "critic", "supervisor"]);
    expect(calls[1]?.task).toContain("Review it.");
    expect(calls[1]?.task).not.toContain("fix the parser");
  });

  it("keeps accepting the legacy line dispatch protocol", async () => {
    const { workspace, roles, log } = await setup("legacy-dispatch");
    const backend = recordingBackend({
      supervisor: ["NEXT_AGENT: done\nTASK:\nLegacy still works."]
    });

    const result = await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async () => "unused"
    });

    expect(result).toBe("Legacy still works.");
  });

  it("rejects a line-format Judge verdict and escalates after one retry", async () => {
    const { workspace, roles, log } = await setup("legacy-judge-case");
    const questions: string[] = [];
    const backend = recordingBackend({
      supervisor: [
        '{"nextAgent":"judge","task":"Judge the result."}',
        '{"nextAgent":"done","task":"All done."}'
      ],
      judge: ["satisfied\nReason: eval passed.", "SATISFIED\nReason: eval passed."]
    });

    await runOrchestration({
      backend,
      goal: "test",
      workspace,
      roles,
      log,
      askHuman: async (question) => {
        questions.push(question);
        return "2. NOT_SATISFIED";
      }
    });

    const content = await readFile(log.path, "utf8");
    expect(content).toContain("Runtime blocked Judge approval");
    expect(content).toContain("Judge output is not a single JSON object");
    expect(content).not.toContain("judgeDecision");
    expect(questions).toHaveLength(1);
  });

});

const criticSchemaYaml = `critic:
  backend: codex
  outputSchema:
    type: object
    properties:
      evalStatus:
        type: string
        enum: [PASS, FAIL, NOT_READY_FOR_JUDGE]
      meanF1:
        type: ["number", "null"]
      findings:
        type: string
    required: [evalStatus, meanF1, findings]
    additionalProperties: false`;

function rolesWithCriticSchema() {
  return defaultRolesYaml.replace("critic:\n  backend: codex", criticSchemaYaml);
}

describe("runOrchestration non-judge outputSchema handling", () => {
  it("accepts critic JSON without Runtime feedback", async () => {
    const { workspace, roles, log } = await setup("critic-json-ok", rolesWithCriticSchema());
    const backend = recordingBackend({
      supervisor: [
        '{"nextAgent":"critic","task":"Run the eval."}',
        '{"nextAgent":"done","task":"All done."}'
      ],
      critic: ['{"evalStatus":"PASS","meanF1":0.93,"findings":"all targets met"}']
    });

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    const content = await readFile(log.path, "utf8");
    expect(content).not.toContain("Runtime blocked Critic Agent output");
    expect(content).toContain('"evalStatus":"PASS"');
  });

  it("ignores a critic outputSchema instead of blocking invalid JSON", async () => {
    const { workspace, roles, log } = await setup("critic-json-missing", rolesWithCriticSchema());
    const backend = recordingBackend({
      supervisor: [
        '{"nextAgent":"critic","task":"Run the eval."}',
        '{"nextAgent":"done","task":"All done."}'
      ],
      critic: ['{"evalStatus":"MAYBE","findings":"done"}']
    });

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    const content = await readFile(log.path, "utf8");
    expect(content).not.toContain("Runtime blocked Critic Agent output");
    expect(content).not.toContain("$.meanF1: is required");
    expect(content).toContain("Ignored outputSchema for critic");
  });

  it("keeps critic prose free when a critic outputSchema is declared", async () => {
    const { workspace, roles, log, calls } = await setup("critic-prose", rolesWithCriticSchema());
    const backend = backendWithCalls(calls, {
      supervisor: [
        '{"nextAgent":"critic","task":"Run the eval."}',
        '{"nextAgent":"done","task":"All done."}'
      ],
      critic: ["EVAL_STATUS: PASS\nFINDINGS: all fine"]
    });

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    const criticCall = calls.find((call) => call.agent === "critic");
    expect(criticCall?.outputSchema).toBeUndefined();
    expect(criticCall?.task).not.toContain("Runtime structured output protocol");

    const content = await readFile(log.path, "utf8");
    expect(content).not.toContain("Runtime blocked Critic Agent output");
    expect(content).toContain("Ignored outputSchema for critic");
    expect(content).toContain("only the Judge verdict is machine-checked");
  });

  it("keeps critic prose free when no outputSchema is declared", async () => {
    const { workspace, roles, log } = await setup("critic-free-prose");
    const backend = recordingBackend({
      supervisor: [
        '{"nextAgent":"critic","task":"Run the eval."}',
        '{"nextAgent":"done","task":"All done."}'
      ],
      critic: ["Natural-language critique with concerns and a validation suggestion."]
    });

    await runOrchestration({ backend, goal: "test", workspace, roles, log, askHuman: async () => "unused" });

    const content = await readFile(log.path, "utf8");
    expect(content).not.toContain("Runtime blocked Critic Agent output");
  });
});
