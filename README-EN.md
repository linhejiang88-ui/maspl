# Multi-Agent Self-Play-Loop driven AI-Native workflow

MASPL is a local multi-agent self-play CLI for complex optimization tasks, not only coding tasks. It runs four explicit agents:

- `Supervisor Agent`: receives the user goal and all agent outputs, then decides which agent runs next and what task it should execute.
- `Builder Agent`: plans and executes concrete steps in the workspace.
- `Critic Agent`: reviews Builder output and raises risks or objections.
- `Judge Agent`: decides whether the result is `SATISFIED`, `NOT_SATISFIED`, or `NEED_HUMAN`.

Claude and Codex are backend adapters only. They run the selected agent task; they do not own the orchestration logic.

## Use Cases

MASPL is for optimization loops that are still mostly stitched together by humans today:

1. Coding workflow: write or modify code with Claude Code, critique with Codex, iterate until the result is acceptable.
2. Prompt iteration workflow: analyze documents, write prompts, run test cases, optimize prompts, and repeat until the prompt meets the target.
3. Algorithm engineering workflow: search for better CTR-model hyperparameters or feature processing strategies, run experiments, evaluate AUC/F1, and repeat.

The goal is to let agents drive execution, critique, judgment, and human interaction, while humans keep final approval and correction authority.

## Principles

1. Agent-first: MASPL is designed with agents as the core decision and execution layer, not as AI bolted onto a traditional workflow.
2. Minimal agent management: reuse local Codex and Claude Code capabilities through CLI/SDK integration instead of rebuilding bots or coding agents.
3. Human-in-the-Loop: agents can work automatically, but key uncertainty, approval, and correction points must go back to the human.

## Configuration

MASPL has only two configuration surfaces:

1. Local Codex and Claude Code are installed, authenticated, configured with working LLM access, available on `PATH`, and able to execute successfully.
2. Role prompts live in `src/roles/<role>/prompt.md`; `agentroles.yaml` (and presets under `src/roles/agentroles/`) orchestrate them: which prompt each agent uses (`role` / `promptFile`, plus `promptPrepend(File)` / `promptAppend(File)` fragments), backend, permissions, tools, and runtime budget. The judge protocol is injected by the Runtime's built-in decision table.

Backends are local execution adapters. MASPL reuses the local CLI environment, authentication, workspace, and permissions instead of managing a remote agent runtime. Codex is integrated through the [Codex SDK](https://github.com/openai/codex/tree/main/sdk); Claude is integrated through the local Claude Code CLI/SDK environment.

The default roles run every agent (Supervisor, Builder, Critic, and Judge) on Codex. The Claude backend is still supported per role (`backend: claude` in `agentroles.yaml`).

### Codex sandbox

The Codex backend picks a sandbox from the role config: `permissionMode: plan` → `read-only`, `permissionMode: bypassPermissions` → `danger-full-access`, anything else → `workspace-write`. A role can also set `sandboxMode: read-only | workspace-write | danger-full-access` explicitly.

Both `read-only` and `workspace-write` need Linux unprivileged user namespaces (`bwrap`). On containers that forbid them (DSW images, many Kubernetes nodes, Debian without `kernel.unprivileged_userns_clone=1`), every command fails with `bwrap: No permissions to create a new namespace`, so not even `cat` runs and Builder/Critic cannot produce real results. On such hosts, switch the whole run to a sandbox that does not need namespaces:

```bash
MASPL_CODEX_SANDBOX=danger-full-access node dist/cli.js run ...
```

The variable overrides every role sandbox, including `read-only`, so per-role sandbox isolation degrades to prompt-level constraints. Use it only when the host cannot create a sandbox at all.

## Install

Prerequisites: Node.js 22+ and pnpm.

```bash
pnpm install
pnpm run build
```

## Configure Roles

The four role prompts live in `src/roles/<role>/prompt.md` (single source of truth). The `agentroles.yaml` at the repository root is the default orchestration: it references them with `role:` and only declares permissions, tool scopes, runtime budget, and backend defaults. To run another task, copy an orchestration file (or a ready-made preset from `src/roles/agentroles/`, e.g. `agentroles_simple_chinese_emo.yaml`) and edit the parameters; add task-specific conventions with `promptAppendFile` fragments instead of copying whole role prompts. See `src/roles/README.md` for the reference syntax. The resume fingerprint covers the orchestration file and every referenced prompt file.

## Run

Each agent uses the backend set for its role in `agentroles.yaml`:

```bash
node dist/cli.js run \
  --task-name fix-tests-demo \
  --goal "Fix the failing tests and explain what changed" \
  --roles agentroles.yaml
```

Useful options:

```bash
--max-turns 30
--timeout-ms 1800000
--auto-pass-human
```

`--auto-pass-human` is for tests and unattended runs: when the Judge returns `NEED_HUMAN` and the Supervisor routes to `nextAgent: "human"`, no interactive prompt opens. The Runtime answers with the `Default if blank` assumption (or the first option) and continues, recording the answer in history with an `AUTO-PASS` marker. The same switch can be pinned in `agentroles.yaml` as `runtime.autoPassHuman: true`; the CLI flag wins.

`--task-name` is required and must be a single path segment. By default, MASPL writes run state inside:

```text
~/.maspl/project/<task_name>/
```

## Multi-Agent Flow

```mermaid
flowchart TD
  User["User Goal"] --> Supervisor["Supervisor Agent"]
  Supervisor -->|"nextAgent=builder, task=implement"| Builder["Builder Agent"]
  Builder -->|"result, changed files, verification"| Supervisor
  Supervisor -->|"nextAgent=critic, task=review Builder output"| Critic["Critic Agent"]
  Critic -->|"findings, risks, objections"| Supervisor
  Supervisor -->|"nextAgent=judge, task=decide satisfaction"| Judge["Judge Agent"]
  Judge -->|"SATISFIED / NOT_SATISFIED / NEED_HUMAN"| Supervisor
  Supervisor -->|"nextAgent=human"| Human["Human"]
  Human -->|"answer"| Supervisor
  Supervisor -->|"nextAgent=done"| Result["Result Artifact"]
```

The Runtime only parses Supervisor dispatch:

```text
{"nextAgent":"builder | critic | judge | human | done","task":"<task for the selected agent>"}
```

The dispatch format is machine-checked against a JSON Schema that the Runtime injects into every dispatch turn, and `task` must not be empty or whitespace. The Codex backend converts that schema into the form OpenAI Structured Outputs strict mode requires (see `outputSchema` below) and passes it as `outputSchema` for constrained decoding. The legacy `NEXT_AGENT:`/`TASK:` line format is still accepted as a fallback, but only for output that is not a whole JSON document: a whole-JSON answer that fails validation is retried as a JSON protocol error instead of being searched for `NEXT_AGENT:` lines. The line format needs `NEXT_AGENT: <agent>` on a line of its own (the last such line wins), followed by `TASK:` at the start of the next non-blank line, with a non-empty task. Invalid dispatch is retried once. If it is still invalid, the run fails instead of silently treating the task as complete.

The dispatch prompt the Runtime sends to the Supervisor is a minimal task: step number, user goal, current working directory, MASPL workspace, the most recent parsed Judge verdict (only once this run has a compliant one, rendered before `Agent outputs so far:`), prior agent outputs, and the return protocol. Role behaviour lives in the `agentroles.yaml` prompts; the Runtime no longer infers an execution mode from task text and ships no "plan first, approve, then execute" gate. When a human decision is needed, the Supervisor routes it through `nextAgent: "human"`.

Only the Judge verdict is machine-checked:

- Judge: a single JSON object and nothing else; line-based verdicts such as a bare `SATISFIED` followed by `Reason:` labels are no longer parsed. The built-in decision table defines the required fields per decision: `SATISFIED` needs `reason`; `NOT_SATISFIED` needs `reason`, `modificationDirection`, `instructionToSupervisor`; `NEED_HUMAN` needs `reason`, `question`, `options`, `defaultIfBlank`, `instructionToSupervisor`. When a verdict is invalid the Runtime retries once inside the same Judge session with the protocol error attached; if the second answer is still invalid it escalates to the human with a numbered question ("dispatch Judge again / let the Supervisor continue with what exists / finish as-is") plus a `Default if blank`. Both invalid outputs and the protocol error stay in the history, and with `autoPassHuman` the escalation is answered from `Default if blank` without ever counting as a passing verdict.
- Builder and Critic: free-form prose. The Runtime never rejects their output for format reasons; output presence alone feeds `requireUpstreamOutput`. The Judge normalizes Critic prose into the verdict, so the Critic prompt keeps soft requirements: the commands actually run, real full-eval numbers, per-class metrics, and error attribution from sampled wrong cases.
- The Judge contract comes from the built-in decision table only. The Runtime derives one flat JSON Schema from it (the seven built-in fields, with `decision` and `reason` required) for prompt injection and the backend; responses are validated per decision against the table, fields the decision does not require may be omitted or `null`, and fields outside the built-in set are neither validated nor read.
- An `outputSchema` on any role, `judge` included, is ignored: it is not merged, validated, or sent to the backend. Config loading still succeeds and the run records a warning trace. Anything extra the Judge should report belongs in the role prompt, written into built-in fields such as `reason`.
- Before sending a schema, the Codex backend rewrites it for strict mode: the root must be an object, every object lists all its properties in `required` with `additionalProperties: false`, and formerly optional properties become nullable. A Codex Judge can therefore emit only the built-in fields.
- Both eval examples dropped the Critic `outputSchema`, and `evalStatus` is now a prose convention word. `examples/simple_chinese_emo` writes metrics, round, adopted version, and next action on one fixed line at the start of `reason` (`metrics: ...; round: <n>/8; adoptedVersion: ...; requiredAction: ...`).
## Output

Agents run in the directory where you start `maspl run`. MASPL writes run state and the internal `result.md` inside the MASPL artifact workspace:

```text
<workspace>/.maspl/runs/<run-id>/session.md
<workspace>/.maspl/runs/<run-id>/agent-sessions.json
<workspace>/.maspl/runs/<run-id>/result.md
<workspace>/.maspl/runs/<run-id>/outputs/<index>-<agent-slug>.md
```

The model's final conclusion document is also written to the MASPL artifact workspace root:

```text
<workspace>/result.md
```

`result.md` should explain what was produced, where it lives in the working directory or artifact workspace, and how to use or verify it.

`agent-sessions.json` records the per-agent backend session ids for the run. Different agents cannot share the same session id.

`outputs/` keeps the full text of every history entry: the index matches the history index, the slug is derived from the role name (`Builder Agent` → `builder`), the header records `kind` and `status`, and the output is never truncated. Manifest-mode index lines point straight at these files.

## Notes

- `runtime.allowedTools` is a hard allowlist, but only the Claude backend enforces it: role tools are intersected with the allowlist before being handed to the Claude Agent SDK. The Codex SDK takes no tool allowlist, so the Codex backend constrains capability through `sandboxMode` (see above).
- With `runtime.requireUpstreamOutput: true` the Runtime rejects a Critic dispatch while no completed Builder output exists and a Judge dispatch while neither Builder nor Critic output has completed, and feeds the protocol error back to the Supervisor so it cannot review invented upstream results. A blocked or interrupted output does not count as upstream. It defaults to `false` and is enabled in `examples/simple_chinese_emo`.
- `runtime.contextMode` (default `full`) decides how history enters the prompt: `full` appends every output in full; `manifest` expands only the most recent `runtime.manifestRecentK` (default 3) entries plus any entry still open (blocked or interrupted with no later success from the same agent), and turns the rest into one index line each with index, role, kind, status, a one-line summary, and the absolute path of the output file. In manifest mode agents must read those files; the Claude backend adds the output directory to `additionalDirectories` without widening `permissionMode`. Long runs use far fewer prompt characters at the cost of one file read.
- Builder is the only role intended to modify the workspace.
- Human-in-the-Loop uses `nextAgent: "human"`; no backend-specific human MCP tool is required. The Runtime never injects execution-approval questions: the human channel opens only for a Supervisor `human` dispatch or after two invalid Judge verdicts.
- `runtime.timeoutMs` (default 1800000, 30 minutes) is only a reminder interval: each time a single agent call has run that long, the Runtime writes a reminder to the realtime output and `session.md`, and the call keeps going. Only `maxTurns` stops an agent: when it is exceeded, the Runtime hands `AGENT_INTERRUPTED` back to the Supervisor as that agent's output instead of ending the run. An interruption does not stop background processes the agent started.
- With `--auto-pass-human` (or `runtime.autoPassHuman: true`) human confirmation auto-passes: `nextAgent: "human"` never interrupts the run, and the session log records the default assumption used behind an `AUTO-PASS` marker.

  The default answer is read from the real option list in the question: the numbered list under an `选项:` / `Options:` heading wins, otherwise the last numbered list. The default entry is resolved in order `defaultIfBlank` → a `Default if blank: …` line → an inline `（Default if blank）` annotation on an option → `留空视为选项 N`, and finally the first option.
- Judge output must be a single JSON object satisfying the built-in decision table; invalid output is retried once in the same session and then escalated to the human. It is never treated as a pass and never aborts the run. Builder and Critic output is not format-validated.
- Gateway integrations such as Feishu or Telegram are not part of the MVP.

## Example

![MASPL multi-agent workflow](./example.png)
