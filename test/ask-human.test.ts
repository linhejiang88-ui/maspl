import { beforeEach, describe, expect, it, vi } from "vitest";
import { select, text } from "@clack/prompts";
import {
  buildSelectChoices,
  createAutoPassAskHuman,
  createCliAskHuman,
  createLoggedAskHuman,
  createRuntimeAskHuman,
  formatHumanPrompt,
  parseHumanQuestionBlocks,
  resolveAutoPassAnswer
} from "../src/tools/ask-human.js";

const cancelSymbol = Symbol("cancel");

vi.mock("@clack/prompts", () => ({
  select: vi.fn(),
  text: vi.fn(),
  isCancel: vi.fn((value) => value === cancelSymbol)
}));

const mockedSelect = vi.mocked(select);
const mockedText = vi.mocked(text);

beforeEach(() => {
  vi.clearAllMocks();
});

describe("createLoggedAskHuman", () => {
  it("logs the question and answer", async () => {
    const events: Array<{ kind: string; value: unknown }> = [];
    const traces: Array<unknown> = [];
    const askHuman = createLoggedAskHuman({
      askHuman: async () => "yes",
      log: {
        appendEvent: async (kind, value) => {
          events.push({ kind, value });
        },
        appendTrace: async (entry) => {
          traces.push(entry);
        }
      }
    });

    await expect(askHuman("Proceed?")).resolves.toBe("yes");
    expect(events).toEqual([
      { kind: "Human Question", value: { question: "Proceed?" } },
      { kind: "Human Answer", value: { question: "Proceed?", answer: "yes" } }
    ]);
    expect(traces).toHaveLength(2);
    expect(JSON.stringify(traces)).toContain("Supervisor Agent");
    expect(JSON.stringify(traces)).toContain("Human");
  });

  it("formats selectable options while allowing blank input", () => {
    const prompt = formatHumanPrompt(`请选择调研目的：
1. 择校
2. 政策了解
3. 行业研究`);

    expect(prompt.options).toEqual(["择校", "政策了解", "行业研究"]);
    expect(prompt.text).toContain("Select 1-3");
    expect(prompt.text).toContain("press Enter to leave blank");
    expect(prompt.text).not.toContain("1. 择校\n1. 择校");
  });

  it("builds clack select choices with blank default first", () => {
    const choices = buildSelectChoices(`请选择调研目的：
- 择校
- 政策了解`);

    expect(choices).toEqual([
      { value: "", label: "Use default / leave blank" },
      { value: "择校", label: "择校" },
      { value: "政策了解", label: "政策了解" },
      { value: "__MASPL_CUSTOM_ANSWER__", label: "Other / custom answer" }
    ]);
  });

  it("parses multi-question clarification blocks with per-question defaults", () => {
    const blocks = parseHumanQuestionBlocks(`Builder Agent 返回 CLARIFICATION_BLOCKED，需要确认调研边界。
1. 调研结果给谁用？
1. 教研/课程设计人员：重点放课程标准、知识体系、教学设计、评估方式。
2. 家长/学生辅导：重点放学习难点、练习资源、提分路径。
3. 教育产品/AI 学习产品：重点放知识图谱、题型、诊断评估、内容资源结构。
Default if blank：3
2. 最终希望交付什么形式？
1. 研究报告：适合系统梳理和决策阅读。
2. 表格/知识框架：适合后续建库、拆任务或产品设计。
3. 报告 + 表格附录：兼顾阅读和结构化复用。
Default if blank：3`);

    expect(blocks).toEqual([
      {
        question: "调研结果给谁用？",
        options: [
          "教研/课程设计人员：重点放课程标准、知识体系、教学设计、评估方式。",
          "家长/学生辅导：重点放学习难点、练习资源、提分路径。",
          "教育产品/AI 学习产品：重点放知识图谱、题型、诊断评估、内容资源结构。"
        ],
        defaultAnswer: "教育产品/AI 学习产品：重点放知识图谱、题型、诊断评估、内容资源结构。"
      },
      {
        question: "最终希望交付什么形式？",
        options: [
          "研究报告：适合系统梳理和决策阅读。",
          "表格/知识框架：适合后续建库、拆任务或产品设计。",
          "报告 + 表格附录：兼顾阅读和结构化复用。"
        ],
        defaultAnswer: "报告 + 表格附录：兼顾阅读和结构化复用。"
      }
    ]);
  });

  it("returns the selected option from the cli prompt", async () => {
    mockedSelect.mockResolvedValueOnce("政策了解");

    const askHuman = createCliAskHuman();

    await expect(
      askHuman(`请选择调研目的：
1. 择校
2. 政策了解`)
    ).resolves.toBe("政策了解");
    expect(mockedSelect).toHaveBeenCalledWith({
      message: "请选择调研目的：",
      options: [
        { value: "", label: "Use default / leave blank" },
        { value: "择校", label: "择校" },
        { value: "政策了解", label: "政策了解" },
        { value: "__MASPL_CUSTOM_ANSWER__", label: "Other / custom answer" }
      ],
      initialValue: "",
      maxItems: 4
    });
  });

  it("accepts a numbered selection or explicit answer when a long question cannot fit in a menu", async () => {
    const question = [
      "是否批准启动？",
      "标签、数据可见性、验收线与预算以任务配置为准。".repeat(35),
      "1. 批准启动",
      "2. 修改条件",
      "3. 停止",
      "留空默认：不批准启动"
    ].join("\n");
    mockedText.mockResolvedValueOnce("1").mockResolvedValueOnce("按配置开始").mockResolvedValueOnce("");
    const ask = createCliAskHuman();
    const print = vi.spyOn(console, "log").mockImplementation(() => {});
    try {
      await expect(ask(question)).resolves.toBe("批准启动");
      await expect(ask(question)).resolves.toBe("按配置开始");
      await expect(ask(question)).resolves.toBe("");
      expect(mockedSelect).not.toHaveBeenCalled();
      expect(print).toHaveBeenCalledWith(expect.stringContaining("1. 批准启动\n2. 修改条件\n3. 停止"));
    } finally {
      print.mockRestore();
    }
  });

  it("keeps the unified option path for Supervisor execution questions", async () => {
    mockedSelect.mockResolvedValueOnce("Do not execute - stop after the approved scope.");

    const askHuman = createCliAskHuman();

    await expect(
      askHuman(`Builder 已实现，是否继续跑全量 eval？

1. Do not execute - stop after the approved scope.
2. Run the full eval now.
Default if blank: 2`)
    ).resolves.toBe("Do not execute - stop after the approved scope.");

    expect(mockedSelect).toHaveBeenCalledWith({
      message: "Builder 已实现，是否继续跑全量 eval？",
      options: [
        { value: "", label: "Use default / leave blank" },
        {
          value: "Do not execute - stop after the approved scope.",
          label: "Do not execute - stop after the approved scope."
        },
        { value: "Run the full eval now.", label: "Run the full eval now." },
        { value: "__MASPL_CUSTOM_ANSWER__", label: "Other / custom answer" }
      ],
      initialValue: "",
      maxItems: 4
    });
  });

  it("asks multi-question clarification prompts one question at a time", async () => {
    mockedSelect
      .mockResolvedValueOnce("教育产品/AI 学习产品：重点放知识图谱、题型、诊断评估、内容资源结构。")
      .mockResolvedValueOnce("报告 + 表格附录：兼顾阅读和结构化复用。");

    const askHuman = createCliAskHuman();

    await expect(
      askHuman(`Builder Agent 返回 CLARIFICATION_BLOCKED，需要确认调研边界。
1. 调研结果给谁用？
1. 教研/课程设计人员：重点放课程标准、知识体系、教学设计、评估方式。
2. 家长/学生辅导：重点放学习难点、练习资源、提分路径。
3. 教育产品/AI 学习产品：重点放知识图谱、题型、诊断评估、内容资源结构。
Default if blank：3
2. 最终希望交付什么形式？
1. 研究报告：适合系统梳理和决策阅读。
2. 表格/知识框架：适合后续建库、拆任务或产品设计。
3. 报告 + 表格附录：兼顾阅读和结构化复用。
Default if blank：3`)
    ).resolves.toBe(`Question: 调研结果给谁用？
Answer: 教育产品/AI 学习产品：重点放知识图谱、题型、诊断评估、内容资源结构。
Question: 最终希望交付什么形式？
Answer: 报告 + 表格附录：兼顾阅读和结构化复用。`);

    expect(mockedSelect).toHaveBeenCalledTimes(2);
    expect(mockedSelect.mock.calls[0]?.[0]).toMatchObject({
      message: "1/2 调研结果给谁用？",
      options: [
        {
          value: "教研/课程设计人员：重点放课程标准、知识体系、教学设计、评估方式。",
          label: "教研/课程设计人员：重点放课程标准、知识体系、教学设计、评估方式。"
        },
        {
          value: "家长/学生辅导：重点放学习难点、练习资源、提分路径。",
          label: "家长/学生辅导：重点放学习难点、练习资源、提分路径。"
        },
        {
          value: "教育产品/AI 学习产品：重点放知识图谱、题型、诊断评估、内容资源结构。",
          label: "教育产品/AI 学习产品：重点放知识图谱、题型、诊断评估、内容资源结构。"
        },
        { value: "", label: "leave blank" }
      ],
      initialValue: "教育产品/AI 学习产品：重点放知识图谱、题型、诊断评估、内容资源结构。",
      maxItems: 4
    });
    expect(mockedSelect.mock.calls[1]?.[0]).toMatchObject({
      message: "2/2 最终希望交付什么形式？",
      initialValue: "报告 + 表格附录：兼顾阅读和结构化复用。"
    });
  });

  it("returns blank when the blank default option is selected", async () => {
    mockedSelect.mockResolvedValueOnce("");

    const askHuman = createCliAskHuman();

    await expect(
      askHuman(`请选择调研目的：
1. 择校`)
    ).resolves.toBe("");
  });

  it("uses text input when no options are present", async () => {
    mockedText.mockResolvedValueOnce("manual answer");

    const askHuman = createCliAskHuman();

    await expect(askHuman("Please clarify the scope.")).resolves.toBe("manual answer");
    expect(mockedText).toHaveBeenCalledWith({
      message: "Please clarify the scope.",
      defaultValue: ""
    });
  });

  it("allows a custom answer from an option prompt", async () => {
    mockedSelect.mockResolvedValueOnce("__MASPL_CUSTOM_ANSWER__");
    mockedText.mockResolvedValueOnce("custom scope details");

    const askHuman = createCliAskHuman();

    await expect(
      askHuman(`Choose scope:
1. web
2. cli`)
    ).resolves.toBe("custom scope details");
    expect(mockedText).toHaveBeenCalledWith({
      message: `Choose scope:
1. web
2. cli`,
      defaultValue: ""
    });
  });

  it("returns blank when the prompt is cancelled", async () => {
    mockedSelect.mockResolvedValueOnce(cancelSymbol);

    const askHuman = createCliAskHuman();

    await expect(
      askHuman(`请选择调研目的：
1. 择校`)
    ).resolves.toBe("");
  });
});

describe("createAutoPassAskHuman", () => {
  it("answers with the Default if blank assumption without prompting", async () => {
    const askHuman = createAutoPassAskHuman();

    const answer = await askHuman(`The Judge needs a decision.
1. Approve offline eval as final acceptance.
2. Require the real API full eval.
Default if blank: Require the real API full eval.`);

    expect(answer).toContain("AUTO-PASS: Require the real API full eval.");
    expect(answer).toContain("do not ask the same question again");
    expect(mockedSelect).not.toHaveBeenCalled();
    expect(mockedText).not.toHaveBeenCalled();
  });

  it("resolves a numbered default to the matching option", () => {
    const answer = resolveAutoPassAnswer(`请选择调研目的：
1. 择校
2. 政策了解
3. 行业研究
Default if blank：3`);

    expect(answer).toContain("AUTO-PASS: 行业研究");
  });

  it("answers from the headed option list instead of an earlier numbered preamble", () => {
    const answer = resolveAutoPassAnswer(`确认启动循环（Human gate: start）。以下是我准备据以派发第一轮 Builder 的约定。

1) 标签集：封闭 8 类，每条文本恰好一个标签。
2) 验收线：macro-F1 >= 0.85。
3) 数据可见性：Builder 只读 train.csv。

选项：
  1. 批准，按上述全部默认开始派发 Builder v1（Default if blank）
  2. 批准但调整验收线
  3. 其他修改

影响：选 1 最快。留空视为选项 1。`);

    expect(answer).toContain("AUTO-PASS: 批准，按上述全部默认开始派发 Builder v1");
    expect(answer).not.toContain("标签集：封闭 8 类");
  });

  it("reads an inline option list and a 留空默认 line that points at an option", () => {
    const question = `【启动确认 · Human gate: start】请确认以下范围后开始：

1) 标签集(封闭 8 类):伤心、关心、厌恶、平静、开心、惊讶、生气、疑问。
2) 数据可见性:Builder 只读 data/train.csv；Critic 用 Builder 给出的 ENTRY_COMMAND 在全量 data/eval.csv 上评测并出结构化 JSON；data/dev.csv 全程封存,只供 Human 抽验,任何 Worker 不读、不打分、也不参与裁决。

请选择(可留空):1. 批准按以上开始;2. 改验收线(回复"2 <数值>");3. 停止本次 run。

留空默认:视为选项 1(批准按上述范围开始,验收线 0.85)。`;

    expect(formatHumanPrompt(question).options).toEqual([
      "批准按以上开始",
      '改验收线(回复"2 <数值>")',
      "停止本次 run。"
    ]);
    expect(resolveAutoPassAnswer(question)).toContain("AUTO-PASS: 批准按以上开始");
  });

    it("resolves a 留空视为选项 N default to the matching option", () => {
    const answer = resolveAutoPassAnswer(`是否放宽验收线？

1. 保持 0.85
2. 放宽到 0.80
3. 停止并采纳当前版本

留空视为选项 2。`);

    expect(answer).toContain("AUTO-PASS: 放宽到 0.80");
  });

  it("keeps numbered preamble lines out of the selectable options", () => {
    const prompt = formatHumanPrompt(`请确认范围。

1) 只用 train.csv
2) dev.csv 封存

选项：
1. 批准
2. 修改`);

    expect(prompt.options).toEqual(["批准", "修改"]);
    expect(prompt.text).toContain("1) 只用 train.csv");
  });

  it("reads defaultIfBlank from a Judge JSON payload", () => {
    const question = `{"decision":"NEED_HUMAN","reason":"target unclear","question":"Which target?","options":["1. web","2. cli"],"defaultIfBlank":"cli","instructionToSupervisor":"Ask the human before continuing."}`;

    expect(resolveAutoPassAnswer(question)).toContain("AUTO-PASS: cli");
  });

  it("falls back to the first option and then to a generic assumption", () => {
    expect(resolveAutoPassAnswer("Which target?\n1. web\n2. cli")).toContain("AUTO-PASS: web");
    expect(resolveAutoPassAnswer("Please clarify the scope.")).toContain(
      "Proceed with the Supervisor's current plan and stated assumptions."
    );
  });

  it("answers every question block in one pass", () => {
    const answer = resolveAutoPassAnswer(`1. Which dataset?
- train
- eval
Default if blank: train

2. Which metric?
- f1
- accuracy
Default if blank: f1`);

    expect(answer).toContain("Answer: train");
    expect(answer).toContain("Answer: f1");
    expect(answer).toContain("AUTO-PASS");
  });

  it("logs auto-pass traces instead of human answers", async () => {
    const traces: Array<{ summary: string; metadata?: unknown }> = [];
    const askHuman = createLoggedAskHuman({
      askHuman: createAutoPassAskHuman(),
      mode: "auto-pass",
      log: {
        appendEvent: async () => {},
        appendTrace: async (entry) => {
          traces.push(entry);
        }
      }
    });

    await expect(askHuman("Which target?\n1. web\nDefault if blank: web")).resolves.toContain("AUTO-PASS: web");
    expect(traces.map((trace) => trace.summary)).toEqual([
      "Supervisor requested human input; Runtime auto-passed it.",
      "Runtime continued with the auto-passed default answer."
    ]);
    expect(JSON.stringify(traces)).toContain("autoPass");
  });

  it("never opens a prompt when the runtime switch is on", async () => {
    const askHuman = createRuntimeAskHuman({
      autoPassHuman: true,
      log: { appendEvent: async () => {}, appendTrace: async () => {} }
    });

    await expect(
      askHuman(`Approve the reduced acceptance standard?
1. Approve offline eval.
2. Require the real API full eval.`)
    ).resolves.toContain("AUTO-PASS: Approve offline eval.");
    expect(mockedSelect).not.toHaveBeenCalled();
    expect(mockedText).not.toHaveBeenCalled();
  });
});
