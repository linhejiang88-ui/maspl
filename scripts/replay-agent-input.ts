// 重放某次历史运行中，Runtime 真正下发给某个角色的完整 LLM 输入。
// 用法：node --import tsx scripts/replay-agent-input.ts <runDir> <outputIndex> <rolesYaml>
// 拼接规则与生产代码一致：codex 为 `${role.prompt}\n\n${buildAgentTask(...)}`，claude 为 systemPrompt.append + task 原文。
import { writeFile } from "node:fs/promises";
import path from "node:path";

// 角色文件由哪个目录树解析（builtinRolesDir 随模块位置变化）：历史运行走 dist，开发态走 src。
const base = process.env.MASPL_MODULE_BASE ?? "src";
const [runDir, targetArg, rolesPath] = process.argv.slice(2);
if (!runDir || !targetArg) {
  throw new Error("usage: MASPL_MODULE_BASE=dist node --import tsx scripts/replay-agent-input.ts <runDir> <outputIndex> [rolesYaml]");
}

const { loadRolesConfig } = await import(`../${base}/config/roles.js`);
const { hydrateLedgerOutputs, replayRunState } = await import(`../${base}/orchestration/run-state.js`);
const { buildAgentTask } = await import(`../${base}/orchestration/prompts.js`);

const workspace = path.dirname(path.dirname(path.dirname(runDir)));
const { roles, rolesHash, sources } = await loadRolesConfig(
  rolesPath ?? `${base}/roles/agentroles/agentroles_simple_chinese_emo.yaml`
);
const state = await replayRunState(runDir);
if (!state) throw new Error(`no recoverable state in ${runDir}`);

const params = {
  goal: state.goal,
  workspace,
  workingDirectory: state.workingDirectory,
  roles,
  log: { dir: runDir, outputsDir: path.join(runDir, "outputs") }
} as never;

const target = state.ledger.find(entry => entry.index === Number(targetArg));
if (!target) throw new Error(`output ${targetArg} not found`);

const role = (["supervisor", "builder", "critic", "judge"] as const)
  .find(name => `${name[0].toUpperCase()}${name.slice(1)} Agent` === target.agent);
if (!role) throw new Error(`cannot map ledger agent ${target.agent}`);

// 当时下发时账本里只有它之前的条目；full 模式下 loop 会把它们全部 hydrate 进 prompt。
const prior = state.ledger.filter(entry => entry.index < target.index);
await hydrateLedgerOutputs(state, runDir, prior);
const latestDecision = state.decisions.filter(decision => decision.step < target.step).at(-1);

const task = buildAgentTask(params, role, target.task, prior, latestDecision);
const backend = roles[role].backend ?? roles.runtime.backend;
const input = backend === "codex" ? `${roles[role].prompt}\n\n${task}` : task;

const out = path.join(path.dirname(runDir), `replay-${target.index}-${role}.md`);
await writeFile(out, input, "utf8");

console.log(JSON.stringify({
  runId: state.runId, rolesHash, matchesLedger: rolesHash === state.rolesHash, rolePromptSources: sources.map(s => s.ref),
  targetIndex: target.index, role, backend, step: target.step,
  sectionBytes: { rolePrompt: Buffer.byteLength(roles[role].prompt), task: Buffer.byteLength(task) },
  inputBytes: Buffer.byteLength(input), inputLines: input.split("\n").length,
  historyEntries: prior.map(entry => `${entry.index}.${entry.agent}/${entry.kind}/${entry.status}`),
  historyBodyBytes: prior.reduce((sum, entry) => sum + (entry.output?.length ?? 0), 0),
  latestDecision: latestDecision ? `${latestDecision.decision}@${latestDecision.outputIndex}` : null,
  written: out
}, null, 2));
