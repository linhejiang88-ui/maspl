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
2. `agentroles.yaml` defines each agent's prompt, backend, permissions, tools, runtime budget, and critic/judge protocol.

Backends are local execution adapters. MASPL reuses the local CLI environment, authentication, workspace, and permissions instead of managing a remote agent runtime. Codex is integrated through the [Codex SDK](https://github.com/openai/codex/tree/main/sdk); Claude is integrated through the local Claude Code CLI/SDK environment.

The default roles use Codex for Supervisor, Builder, and Judge, and Claude for Critic. Passing `--backend claude` or `--backend codex` overrides all agent-level backend settings for that run.

## Install

Prerequisites: Node.js 22+ and pnpm.

```bash
pnpm install
pnpm run build
```

## Configure Roles

Create a default roles file:

```bash
node dist/cli.js init-roles
```

This creates `agentroles.yaml` with prompts, permissions, tool scopes, runtime budget, and backend defaults for the four agents.

## Run

Default per-agent backends:

```bash
node dist/cli.js run \
  --task-name fix-tests-demo \
  --goal "Fix the failing tests and explain what changed" \
  --roles agentroles.yaml
```

Override every agent to one backend:

```bash
node dist/cli.js run \
  --task-name fix-tests-demo \
  --goal "Fix the failing tests and explain what changed" \
  --roles agentroles.yaml \
  --backend codex
```

Useful options:

```bash
--max-turns 30
--timeout-ms 1800000
```

`--task-name` is required and must be a single path segment. By default, MASPL writes run state inside:

```text
~/.maspl/project/<task_name>/
```

## Multi-Agent Flow

```mermaid
flowchart TD
  User["User Goal"] --> Supervisor["Supervisor Agent"]
  Supervisor -->|"NEXT_AGENT: builder\nTASK: implement"| Builder["Builder Agent"]
  Builder -->|"result, changed files, verification"| Supervisor
  Supervisor -->|"NEXT_AGENT: critic\nTASK: review Builder output"| Critic["Critic Agent"]
  Critic -->|"findings, risks, objections"| Supervisor
  Supervisor -->|"NEXT_AGENT: judge\nTASK: decide satisfaction"| Judge["Judge Agent"]
  Judge -->|"SATISFIED / NOT_SATISFIED / NEED_HUMAN"| Supervisor
  Supervisor -->|"NEXT_AGENT: human"| Human["Human"]
  Human -->|"answer"| Supervisor
  Supervisor -->|"NEXT_AGENT: done"| Result["Result Artifact"]
```

The Runtime only parses Supervisor dispatch:

```text
NEXT_AGENT: builder | critic | judge | human | done
TASK:
<task for the selected agent>
```

Invalid dispatch is retried once. If it is still invalid, the run fails instead of silently treating the task as complete.

The dispatch prompt the Runtime sends to the Supervisor is a minimal task: step number, user goal, current working directory, MASPL workspace, prior agent outputs, and the return protocol. Role behaviour lives in the `agentroles.yaml` prompts; the Runtime no longer infers an execution mode from task text and ships no "plan first, approve, then execute" gate. When a human decision is needed, the Supervisor routes it through `NEXT_AGENT: human`.

## Output

Agents run in the directory where you start `maspl run`. MASPL writes run state and the internal `result.md` inside the MASPL artifact workspace:

```text
<workspace>/.maspl/runs/<run-id>/session.md
<workspace>/.maspl/runs/<run-id>/agent-sessions.json
<workspace>/.maspl/runs/<run-id>/result.md
```

The model's final conclusion document is also written to the MASPL artifact workspace root:

```text
<workspace>/result.md
```

`result.md` should explain what was produced, where it lives in the working directory or artifact workspace, and how to use or verify it.

`agent-sessions.json` records the per-agent backend session ids for the run. Different agents cannot share the same session id.

## Notes

- `runtime.allowedTools` is a hard allowlist. Agent role tools are intersected with it before backend execution.
- Builder is the only role intended to modify the workspace.
- Human-in-the-Loop uses `NEXT_AGENT: human`; no backend-specific human MCP tool is required, and the Runtime never injects its own execution-approval question.
- Judge output must follow the `SATISFIED` / `NOT_SATISFIED` / `NEED_HUMAN` protocol; missing fields are sent back to the Supervisor for re-dispatch.
- Gateway integrations such as Feishu or Telegram are not part of the MVP.

## Example

![MASPL multi-agent workflow](./example.png)
