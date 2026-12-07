# Budget Ledger — simple_chinese_emo

口径：
- `agent` = 该角色的 LLM 推理调用数（从 Codex session rollout 的 `token_count` / `response_id` 事件计数，非估算）。
- `pi` / `batch_inference` = 入口脚本经 `pi` 或远程 LLM 执行的批量分类推理调用数。v1 为离线 checkpoint，恒为 0。
- 上限：run 共享 `max_llm_calls=200`；每角色每轮 `max_calls_per_round=20`；`max_rounds=8`。

| 轮次 | 版本 | 角色 | agent | pi/batch | 累计 agent | 备注 |
|---|---|---|---|---|---|---|
| 1/8 | v1 | Builder | 71 | 0 | 71 | **超出本轮 20 上限（+51）**，见下方说明 |

## 第 1 轮 Builder 明细（v1）

- run id：`maspl-20261205-123220-e61mg1`；session：`01a24631-a33a-7a52-9d56-08d8076b9369`
- token 用量（session 累计）：input 3,881,851（cached 3,670,272）/ output 44,888 / total 3,926,739
- 计数来源：`/root/.codex/sessions/2026-12-05/rollout-2026-12-05T20-33-08-01a24631-a33a-7a52-9d56-08d8076b9369.jsonl`
  → 71 个 distinct response_id、70 次 `token_count`、81 次 function_call。
- 超限原因（如实）：
  1. 5 折 × 8 epoch 的 CV 与全量重训是分钟级 GPU 任务，而终端工具单次最多挂起 30 s，
     等待过程被拆成大量轮询轮次（约 25 轮纯等待）。
  2. 我自己的两处脚本 bug 各花了一轮修复返工：`train.py` 的 `REPO` 路径多算一层、
     `train_one` 对已 gather 的张量二次索引（CUDA 越界）；`entry.py` 的 `sep=None` + `c` engine 冲突。
  3. lr sweep 的循环变量未透传，导致一次 sweep 无效（已修，未重跑，见 `proposal.md` 风险 4）。
- GPU 时间：5 折 OOF ≈ 5.5 min（A10）；全量重训 ≈ 2.5 min；TF-IDF 基线 ≈ 1 min（CPU）。
- 数据可见性：全程只读 `data/train.csv`（另读 `task.yaml`、历史 `_scratch` 日志）。
  **未读取、未打分 `data/eval.csv` 与 `data/dev.csv`**。
- 封存偏差：`examples/simple_chinese_emo/code/v1/_scratch/`（上一份未完成草案）移到 `/tmp/v1_scratch_archive/`
  保留，未删除。

## 待 Human 确认

本轮已交付完整 v1 且不再需要额外 Builder 调用；若 Supervisor 需要追加第 1 轮内的补跑
（真实 lr sweep / relabel 探针），请先批准放宽 `max_calls_per_round`。
