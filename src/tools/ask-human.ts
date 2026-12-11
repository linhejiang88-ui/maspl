import { isCancel, select, text } from "@clack/prompts";
import type { SessionLog } from "../logging/session-log.js";

export type AskHuman = (question: string) => Promise<string>;
type AskHumanMode = "interactive" | "auto-pass";
type SelectChoice = {
  value: string;
  label: string;
  hint?: string;
};
type HumanQuestionBlock = {
  question: string;
  options: string[];
  defaultAnswer?: string;
};

const customAnswerValue = "__MASPL_CUSTOM_ANSWER__";
const autoPassMarker = "AUTO-PASS";
const autoPassNote =
  "Runtime auto-passed this question without asking a human. Continue with this assumption and do not ask the same question again.";

const jsonDefaultIfBlankPattern = /["']defaultIfBlank["']\s*[:：]\s*["']([^"']*)["']/i;
const blankDefaultLabelSource =
  "(?:default\\s*if\\s*blank|留空(?:默认|视为|按|选择)|空输入(?:默认|视为)|默认(?:假设|答案|值|选项))";
const lineDefaultIfBlankPattern = new RegExp(
  `^\\s*(?:[-*]\\s*)?${blankDefaultLabelSource}["']?\\s*[:：]\\s*(.+?)\\s*$`,
  "i"
);
const blankDefaultIndexPattern = new RegExp(
  `(?:default\\s*if\\s*blank|留空|空输入)[^\\n\\d]{0,12}([1-9]\\d*)`,
  "i"
);
const inlineDefaultOptionPattern =
  /[（(]\s*(?:default\s*if\s*blank|留空(?:默认|视为)?.{0,6}默认|默认选项)\s*[)）]/i;
const optionHeadingPattern =
  /^\s*(?:\d+[.)]\s*)?(?:可选(?:项|答案)?|选项|可供选择的?方案|方案|请(?:从以下)?选择|备选|options?|choices?)\s*[:：]?\s*$/i;

export function createCliAskHuman(): AskHuman {
  return async (question: string) => {
    const blocks = parseHumanQuestionBlocks(question);
    if (blocks.length > 1) {
      return askQuestionBlocks(blocks);
    }

    const prompt = formatHumanPrompt(question);
    if (prompt.options.length > 0) {
      const options = buildSelectChoices(question);
      const message = stripOptions(question);
      if (!selectFitsTerminal(message, options)) {
        const numbered = prompt.options.map((option, index) => `${index + 1}. ${option}`).join("\n");
        const defaultAnswer = extractDefaultIfBlank(question, prompt.options);
        console.log([message, numbered, defaultAnswer ? `Default if blank: ${defaultAnswer}` : ""]
          .filter(Boolean).join("\n\n"));
        const answer = await askForCustomAnswer("Type an option number or your own answer. Press Enter to leave blank.");
        return /^\d+$/.test(answer.trim()) ? prompt.options[Number(answer) - 1] ?? answer : answer;
      }
      const answer = await select({
        message,
        options,
        initialValue: "",
        maxItems: options.length
      });
      if (isCancel(answer)) {
        return "";
      }
      if (answer === customAnswerValue) {
        return askForCustomAnswer(question);
      }
      return answer;
    }

    return askForCustomAnswer(question);
  };
}

function selectFitsTerminal(message: string, options: SelectChoice[]): boolean {
  const columns = Math.max(1, (process.stdout.columns || 80) - 5);
  const rows = process.stdout.rows || 20;
  const lines = [message, ...options.map(option => option.label)].flatMap(value => value.split("\n"));
  const used = lines.reduce((total, line) => {
    const width = line.replace(/[^\x00-\x7f]/gu, "xx").length;
    return total + Math.max(1, Math.ceil(width / columns));
  }, 0);
  return used + 4 <= rows;
}

async function askQuestionBlocks(blocks: HumanQuestionBlock[]): Promise<string> {
  const answers: string[] = [];
  for (const [index, block] of blocks.entries()) {
    const options = buildBlockSelectChoices(block);
    const answer = await select({
      message: `${index + 1}/${blocks.length} ${block.question}`,
      options,
      initialValue: block.defaultAnswer ?? "",
      maxItems: options.length
    });
    if (isCancel(answer)) {
      answers.push(formatBlockAnswer(block, ""));
      continue;
    }
    if (answer === customAnswerValue) {
      const custom = await askForCustomAnswer(block.question);
      answers.push(formatBlockAnswer(block, custom));
      continue;
    }
    answers.push(formatBlockAnswer(block, String(answer)));
  }
  return answers.join("\n");
}

async function askForCustomAnswer(question: string): Promise<string> {
  const answer = await text({
    message: question,
    defaultValue: ""
  });
  if (isCancel(answer) || !answer.trim()) {
    return "";
  }
  return answer;
}

export function createLoggedAskHuman(params: {
  askHuman: AskHuman;
  log: Pick<SessionLog, "appendEvent" | "appendTrace">;
  mode?: AskHumanMode;
}): AskHuman {
  const mode = params.mode ?? "interactive";
  const autoPass = mode === "auto-pass";
  return async (question: string) => {
    await params.log.appendTrace({
      agent: "Human",
      phase: "input",
      status: "started",
      summary: autoPass
        ? "Supervisor requested human input; Runtime auto-passed it."
        : "Supervisor Agent asked the human for input.",
      fromAgent: "Supervisor Agent",
      toAgent: "Human",
      input: question,
      ...(autoPass ? { metadata: { autoPass: true } } : {})
    });
    await params.log.appendEvent("Human Question", { question });
    const answer = await params.askHuman(question);
    await params.log.appendEvent("Human Answer", { question, answer });
    await params.log.appendTrace({
      agent: "Human",
      phase: "output",
      status: "completed",
      summary: autoPass
        ? "Runtime continued with the auto-passed default answer."
        : "Human answered the agent question.",
      fromAgent: "Human",
      toAgent: "Supervisor Agent",
      input: question,
      output: answer,
      ...(autoPass ? { metadata: { autoPass: true } } : {})
    });
    return answer;
  };
}

export function createAutoPassAskHuman(): AskHuman {
  return async (question: string) => resolveAutoPassAnswer(question);
}

export function createRuntimeAskHuman(params: {
  autoPassHuman: boolean;
  log: Pick<SessionLog, "appendEvent" | "appendTrace">;
}): AskHuman {
  return createLoggedAskHuman({
    askHuman: params.autoPassHuman ? createAutoPassAskHuman() : createCliAskHuman(),
    log: params.log,
    mode: params.autoPassHuman ? "auto-pass" : "interactive"
  });
}

export function resolveAutoPassAnswer(question: string): string {
  const blocks = parseHumanQuestionBlocks(question);
  if (blocks.length > 1) {
    const answers = blocks.map((block) =>
      formatBlockAnswer(block, pickAutoPassAnswer(block.options, block.defaultAnswer))
    );
    return `${autoPassMarker}:\n${answers.join("\n")}\n${autoPassNote}`;
  }

  const options = extractOptions(question);
  const answer = pickAutoPassAnswer(options, extractDefaultIfBlank(question, options));
  return `${autoPassMarker}: ${answer}\n${autoPassNote}`;
}

function pickAutoPassAnswer(options: string[], defaultAnswer: string | undefined): string {
  const resolved = resolveDefaultAnswer(options, defaultAnswer);
  if (resolved) {
    return resolved;
  }

  const firstOption = options.find((option) => option.trim().length > 0);
  if (firstOption) {
    return firstOption;
  }

  return "Proceed with the Supervisor's current plan and stated assumptions.";
}

function extractDefaultIfBlank(question: string, options: string[]): string | undefined {
  const lines = question.split(/\r?\n/);

  for (const line of lines) {
    const jsonValue = line.match(jsonDefaultIfBlankPattern)?.[1]?.trim();
    if (jsonValue) {
      return jsonValue;
    }
  }

  for (const line of lines) {
    const lineValue = line
      .match(lineDefaultIfBlankPattern)?.[1]
      ?.replace(/["'`,}\]]+$/, "")
      .trim();
    if (lineValue) {
      return resolveDefaultAnswer(options, lineValue) ?? lineValue;
    }
  }

  const annotated = optionEntries(question).find((entry) => inlineDefaultOptionPattern.test(entry.line));
  if (annotated) {
    return annotated.text;
  }

  for (const line of lines) {
    const indexed = resolveDefaultAnswer(options, line.match(blankDefaultIndexPattern)?.[1]);
    if (indexed) {
      return indexed;
    }
  }

  return undefined;
}

export function formatHumanPrompt(question: string): { text: string; options: string[] } {
  const options = extractOptions(question);
  if (options.length === 0) {
    return {
      text: `\n${question}\n> `,
      options
    };
  }

  const numbered = options.map((option, index) => `${index + 1}. ${option}`).join("\n");
  return {
    text: `\n${stripOptions(question)}\n\n${numbered}\n\nSelect 1-${options.length}, or press Enter to leave blank.\n> `,
    options
  };
}

export function buildSelectChoices(question: string): SelectChoice[] {
  const options = extractOptions(question);
  if (options.length === 0) return [];
  return [
    {
      value: "",
      label: "Use default / leave blank"
    },
    ...options.map((option) => ({
      value: option,
      label: option
    })),
    {
      value: customAnswerValue,
      label: "Other / custom answer"
    }
  ];
}

export function parseHumanQuestionBlocks(question: string): HumanQuestionBlock[] {
  const blocks: HumanQuestionBlock[] = [];
  let current: HumanQuestionBlock | undefined;

  for (const rawLine of question.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;

    const defaultMatch = line.match(/^Default if blank\s*[:：]\s*(.+?)\s*$/i);
    if (defaultMatch && current) {
      current.defaultAnswer = resolveDefaultAnswer(current.options, defaultMatch[1]);
      continue;
    }

    const item = line.match(/^(?:[-*]|\d+[.)])\s+(.+?)\s*$/)?.[1] ?? line;
    if (isQuestionLine(item)) {
      current = {
        question: item,
        options: []
      };
      blocks.push(current);
      continue;
    }

    if (current && isOptionLine(line) && item.length <= 160) {
      current.options.push(item);
    }
  }

  return blocks.filter((block) => block.options.length > 0);
}

function buildBlockSelectChoices(block: HumanQuestionBlock): SelectChoice[] {
  return [
    ...block.options.map((option) => ({
      value: option,
      label: option
    })),
    {
      value: "",
      label: "leave blank"
    }
  ];
}

function formatBlockAnswer(block: HumanQuestionBlock, answer: string): string {
  const finalAnswer = answer || block.defaultAnswer || "";
  return `Question: ${block.question}\nAnswer: ${finalAnswer || "(blank)"}`;
}

type OptionEntry = {
  text: string;
  line: string;
  index: number;
};

// Supervisor questions usually contain more than one numbered list (assumptions first,
// options last), so options are read from one contiguous list instead of the whole text:
// the list under an explicit `选项:` / `Options:` heading wins, otherwise the last list
// with at least two entries.
function optionEntries(question: string): OptionEntry[] {
  const runs = collectOptionRuns(question.split(/\r?\n/));
  const headed = runs.find((run) => run.precededByHeading);
  const multiline = [...runs].reverse().find((run) => run.entries.length >= 2);
  return (headed ?? multiline ?? runs[runs.length - 1])?.entries ?? [];
}

function collectOptionRuns(lines: string[]): Array<{ entries: OptionEntry[]; precededByHeading: boolean }> {
  const runs: Array<{ entries: OptionEntry[]; precededByHeading: boolean }> = [];
  let current: { entries: OptionEntry[]; precededByHeading: boolean } | undefined;
  let previousContent = "";

  for (const [index, line] of lines.entries()) {
    const text = line.match(/^\s*(?:[-*]|\d+[.)])\s+(.+?)\s*$/)?.[1];
    if (text !== undefined && text.length <= 120) {
      if (!current) {
        current = { entries: [], precededByHeading: optionHeadingPattern.test(previousContent) };
        runs.push(current);
      }
      current.entries.push({ text, line, index });
      continue;
    }

    const inline = parseInlineOptions(line, index);
    if (inline !== undefined) {
      if (inline.entries.length >= 2) {
        runs.push({
          entries: inline.entries,
          precededByHeading: inline.heading || optionHeadingPattern.test(previousContent)
        });
        current = undefined;
        continue;
      }
    }

    if (!line.trim().length) {
      continue;
    }

    previousContent = line;
    current = undefined;
  }

  return runs;
}

// Supervisor questions often compress the option list into one line, e.g.
// `请选择(可留空):1. 批准按以上开始;2. 改验收线;3. 停止。`
function parseInlineOptions(
  line: string,
  lineIndex: number
): { entries: OptionEntry[]; heading: boolean } | undefined {
  const markers: Array<{ start: number; end: number; number: number }> = [];
  const markerPattern = /(^|[\s;；,，:：])(\d{1,2})[.)、]\s+/g;
  let match: RegExpExecArray | null;

  while ((match = markerPattern.exec(line)) !== null) {
    markers.push({ start: match.index, end: match.index + match[0].length, number: Number(match[2]) });
  }

  const sequential: typeof markers = [];
  for (const marker of markers) {
    if (sequential.length === 0) {
      if (marker.number === 1) {
        sequential.push(marker);
      }
      continue;
    }

    if (marker.number === sequential[sequential.length - 1]!.number + 1) {
      sequential.push(marker);
    }
  }

  if (sequential.length < 2) {
    return undefined;
  }

  const entries: OptionEntry[] = sequential.map((marker, position) => {
    const stop = sequential[position + 1]?.start ?? line.length;
    const text = line
      .slice(marker.end, stop)
      .replace(/[;；,，\s]+$/, "")
      .trim();
    return { text, line, index: lineIndex };
  });

  return {
    entries: entries.filter((entry) => entry.text.length > 0 && entry.text.length <= 120),
    heading: /选项|请选择|可选|备选|方案|options?|choices?/i.test(line.slice(0, sequential[0]!.start))
  };
}

function extractOptions(question: string): string[] {
  return optionEntries(question).map((entry) => entry.text);
}

function stripOptions(question: string): string {
  const optionIndexes = new Set(optionEntries(question).map((entry) => entry.index));
  return question
    .split(/\r?\n/)
    .filter((_, index) => !optionIndexes.has(index))
    .filter((line) => !lineDefaultIfBlankPattern.test(line) && !blankDefaultIndexPattern.test(line))
    .join("\n")
    .trim();
}

function isOptionLine(line: string): boolean {
  return /^\s*(?:[-*]|\d+[.)])\s+/.test(line);
}

function isQuestionLine(value: string): boolean {
  return /[?？]\s*$/.test(value);
}

function resolveDefaultAnswer(options: string[], value: string | undefined): string | undefined {
  const normalized = value?.trim();
  if (!normalized) return undefined;
  const index = Number.parseInt(normalized, 10);
  if (Number.isInteger(index) && index >= 1 && index <= options.length) {
    return options[index - 1];
  }

  const referenced = normalized.match(/(?:选项|编号|option|choice)\s*(?:号)?\s*(\d{1,2})/i)?.[1];
  if (referenced) {
    const referencedIndex = Number.parseInt(referenced, 10);
    if (Number.isInteger(referencedIndex) && referencedIndex >= 1 && referencedIndex <= options.length) {
      return options[referencedIndex - 1];
    }
  }

  return normalized;
}
