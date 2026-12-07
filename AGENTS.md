# AGENTS.md

## 项目概要
- MASPL：本地多 Agent self-play CLI（TypeScript ESM，Node >= 22）。四个角色 Supervisor / Builder / Critic / Judge 由 Runtime 调度，Claude 与 Codex 只是 backend adapter。
- 编排逻辑在 `src/orchestration/loop.ts`；给 Agent / Human 的 prompt 文本构建函数在 `src/orchestration/prompts.ts`；协议与 schema 在 `src/orchestration/protocols.ts`；角色与 prompt 全部来自 `agentroles.yaml`。
- 只有 Builder 角色预期修改工作目录；Runtime 只写 artifact workspace（`session.md` / `agent-sessions.json` / `result.md`）。

## 常用命令
- `npm run build` → `dist/`；`npm run typecheck`；`npm test`（vitest，10 文件 150 用例，约 1s）。
- 跑单个测试文件：`node_modules/.bin/vitest run test/protocols.test.ts`。
- 免构建运行 CLI：`MASPL_CODEX_SANDBOX=danger-full-access npm run dev -- run --task-name <name> --goal "<goal>" --roles agentroles.yaml`；或直接 `MASPL_CODEX_SANDBOX=danger-full-access node dist/cli.js ...`（改过 `src/` 后先重新 build）。
- 仓库只有 `pnpm-lock.yaml`，但本机没装 `pnpm`：统一用 `npm` / `npx`，`node_modules` 已就位，不要新增 lockfile。
- `dist/`、`node_modules/`、`.maspl/`、`.ipynb_checkpoints/` 已在 `.gitignore` 内，不要提交。

## 环境变量
- `MASPL_CODEX_SANDBOX=danger-full-access`：本环境（DSW 容器）启动 CLI 必带。容器禁用非特权 user namespace，Codex 的 `read-only` / `workspace-write` 沙箱建不起来，agent 连 `cat` 都会失败；该变量覆盖所有角色的沙箱模式（实现见 `src/codex/adapter.ts`，非法值直接抛错），副作用是 per-role 沙箱隔离降级为只靠 prompt 与工具白名单约束。仅确认宿主支持 bwrap 时才用 `read-only` / `workspace-write`。
- 无其他必需环境变量：conda 环境 `py312` 只按绝对路径 `/root/miniconda3/envs/py312/bin/python` 调用（见「Python 环境」），不依赖 `PATH`，也不要 `conda activate`。

## Python 环境
- 跑任何 Python 脚本一律用绝对解释器 `/root/miniconda3/envs/py312/bin/python`（3.12.16）。`PATH` 上的 `python` / `python3` 指向 `/usr/bin/python`（3.12.13），不要依赖它，也不要 `conda activate`。
- py312 已装：numpy 2.2.6、pandas 3.1.1、torch 2.7.1+cu126、transformers 5.22.2、vllm 0.10.1。
- py312 未装：scikit-learn、xgboost、lightgbm、jieba、evaluate。需要时先征得同意再 `/root/miniconda3/envs/py312/bin/python -m pip install <pkg>`，并优先用已有依赖实现。
- 写示例入口命令或 `agentroles.yaml` prompt 时也写绝对路径，例如
  `/root/miniconda3/envs/py312/bin/python examples/simple_chinese_emo/code/v1/predict.py --input <csv> --output <csv>`。
- `pi` CLI 在 `/usr/local/bin/pi`（v1.7.0），prompt 方案的批量推理走它；CSV 含中文标签，读写显式 `encoding="utf-8"`。

## 代码约定
- ESM：`src/**` 内部 import 必须带 `.js` 后缀；Node 内置模块用 `node:` 前缀。
- `tsconfig.json` 为 `strict` + `NodeNext`（`rootDir: src` → `outDir: dist`）；仓库没有 eslint / prettier，保持既有风格（2 空格、双引号、分号、显式类型、函数名动词开头的小驼峰）。
- 校验统一用 zod v4：角色配置见 `src/config/roles.ts`，调度与裁决 schema 只在 `src/orchestration/protocols.ts` 定义一次，Runtime 注入 prompt 并在 Codex backend 当 `outputSchema` 用，不要在别处复制 schema。
- backend adapter 实现 `AgentBackend`（`src/backend/types.ts`），SDK 通过 `sdk-loader.ts` 动态 import 并在缺依赖时抛可读错误；新增 backend 在 `src/backend/index.ts` 注册。

## 测试约定
- 用例放在 `test/**/*.test.ts`，vitest `environment: node`。
- 不联网、不调真实模型：注入假 `AgentBackend`（见 `test/orchestration-loop.test.ts`），临时 workspace 自行 `mkdir`。
- 改调度或裁决行为时补协议断言，重点文件：`test/protocols.test.ts`、`test/orchestration-structured.test.ts`、`test/orchestration-loop.test.ts`。

## 别破坏的行为
- 权限模式、沙箱、工具集只来自 `agentroles.yaml` 的角色配置，绝不按任务文本推断（见 `openspec/specs/backend-agent-execution/spec.md`）。
- 不要在本环境去掉 `MASPL_CODEX_SANDBOX=danger-full-access` 或改回默认 bwrap 沙箱，细节见「环境变量」。
- 调度返回格式 `{"nextAgent":"builder|critic|judge|human|done","task":"..."}`；非法输出带协议错误重试一次，仍失败则运行失败，不静默当完成。旧 `NEXT_AGENT:` / `TASK:` 行格式仅作兜底。
- Judge 裁决只走 JSON：必须是单个 JSON 对象并按内置决策表校验该决策的必填字段；`SATISFIED` + `Reason:` 这类行格式解析已删除，行格式兜底只在 Supervisor 调度侧保留。不合规先在同一 judge 会话内加强重试一次，仍不合规升级 Human：问题附 result summary，Human 直接选 SATISFIED / NOT_SATISFIED / NEED_HUMAN（默认 NOT_SATISFIED，`autoPassHuman` 下自动作答永不当作 SATISFIED），既不静默当通过也不终止整轮 run。
- `outputSchema` 只对 judge 生效：Runtime 把内置决策表与 `roles.judge.outputSchema` 合并成同一份 schema，同时用于 prompt 注入、backend 下发与回包校验，内置字段不可被 extras 删除或改类型；builder / critic 上声明的 `outputSchema` 被忽略并记启动警告，Builder / Critic 输出是自由文本，只按"有没有产出"参与 `requireUpstreamOutput` 判断。
- `runtime.requireUpstreamOutput: true` 时，缺上游产出必须拒绝 Critic / Judge 派发并回填协议错误。
- 不同 Agent 不能共用同一个 backend session id（记录在 `agent-sessions.json`）。
- artifact 路径固定为 `~/.maspl/project/<task-name>/.maspl/runs/<run-id>/...`，外加 workspace 根目录的 `result.md`；改路径要同步 README 与 `test/session-log.test.ts`。

## 文档与 OpenSpec
- `README.md` 与 `README-EN.md` 成对维护：改 CLI 参数、配置项或协议语义时两份同步更新。
- 行为规格在 `openspec/specs/<capability>/spec.md`（中文，spec-driven schema）。`openspec` CLI 已安装（v2.3.0）。
- 变更走 `openspec/changes/<YYYY-MM-DD>-<slug>/`：`proposal.md` / `tasks.md`（可选 `design.md`）+ `specs/` 增量；实现完成后 archive 到 `openspec/changes/archive/` 并同步主 specs。
- 角色行为差异写在 prompt 里，不要往 Runtime 塞任务模式判断。

## 示例任务
- `examples/item_tagging/`、`examples/simple_chinese_emo/` 各带 `agentroles.yaml`；后者另有 `task.yaml`（由 task-bootstrap 生成的数据、预算与交付配置）。
- 数据可见性是硬约束：Builder 只读 `data/train.csv`，Critic 用 `data/eval.csv`，`data/dev.csv` 封存只供 Human 抽验，不参与裁决。
- 每轮交付盖章到 `code/v{n}/`（`proposal.md` / `predict.py` / `spec.md` / `runtime.md` / `README.md`），一次性分析脚本放 `code/v1/_scratch/`。
- 根目录 `agentroles.yaml` 是默认模板，来源见 `src/config/default-roles.ts`（`node dist/cli.js init-roles` 会写出同一份）。
