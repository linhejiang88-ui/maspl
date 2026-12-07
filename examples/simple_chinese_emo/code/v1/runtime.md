# v1 Runtime

## 解释器

固定 `/root/miniconda3/envs/py312/bin/python`（脚本 shebang 与文档命令一致，禁用系统 `python`）。
`train.py` 需要 GPU；`entry.py` 默认 CPU 即可运行。

## 依赖版本（实测）

| 包 | 版本 |
|---|---|
| python | 3.12.16 |
| torch | 2.7.1+cu126 |
| transformers | 5.22.2 |
| scikit-learn | 1.9.1 |
| numpy | 2.2.6 |
| pandas | 3.1.1 |
| scipy | 1.18.1 |

无额外安装步骤，环境内已具备。

## 模型工件

| 路径 | 说明 | 体积 |
|---|---|---|
| `model/config.json` | BertForSequenceClassification, 8 标签 | ~1 KB |
| `model/pytorch_model.bin` | 微调权重（fp32, 109.9 M 参数） | 414 MB |
| `model/vocab.txt` + `tokenizer*.json` | chinese-roberta-wwm-ext WordPiece 词表 | ~378 KB |
| `model/label_map.json` | 标签表 + 训练元数据（lr/epoch/seed/class weights） | ~1 KB |

底座 `dienstag/chinese-roberta-wwm-ext`（ModelScope）在训练机上位于
`/mnt/workspace/work_dir/data/ms/models/dienstag--chinese-roberta-wwm-ext/snapshots/master`，
**仅训练时需要**；`model/` 已自带 tokenizer 与 config，推理不再依赖该路径。

## 推理行为

- 默认 `--device cpu`，单线程批推理，`torch.no_grad()`，argmax 出标签 → 同输入同输出（byte-identical）。
- 全程离线：不发起任何网络请求（transformers 只从本地目录加载；无 auto-model 下载）。
- 批大小 `--batch-size`（默认 64）；序列上限 `max_len=64`（存于 `model/label_map.json`）。
- 834 行评审集在 CPU 上约 8–12 s（2487 行约 25–35 s，实测见 README）。
- 可选 `--device cuda` 加速（A10 24 GB 可用），但 Critic 评测请用默认 CPU 以保证可复现。

## 关于 `pi` / 调用计数

`task.yaml` 写的是 `classifier.provider: pi`、`worker.pi_bin: pi`，但本机 `pi` 是交互式 AI 编码助手 CLI
（`pi - AI coding assistant with read, bash, edit, write tools`），**不是批量文本分类入口**：用它给 834 行逐行打标签
= 834 次 LLM 调用，既超预算（run 共享 200 次）又不确定、还依赖网络。
本轮 Supervisor 的派发明确要求「推理必须离线、确定性、不访问网络，工件落在 `code/v1/`」，
故 v1 交付离线微调 checkpoint 而**不使用 `pi`**。

- `pi` 调用次数：**0**（`predict.py` 兼容壳同样为 0，它只做本地前向 + 格式转换）
- 入口内部 LLM 推理调用：**0**（纯本地前向）
- 若后续轮次改走 `deliverable.ckpt_path` + `pi` 路线，需 Human 显式放宽预算并确认调用计数口径。

## 复现

```bash
PY=/root/miniconda3/envs/py312/bin/python
$PY examples/simple_chinese_emo/code/v1/train.py --mode cv --folds 5 --epochs 8 --lrs 3e-5,2e-5
$PY examples/simple_chinese_emo/code/v1/train.py --mode final --lr 2e-5 --epochs 5 --select last
$PY examples/simple_chinese_emo/code/v1/baseline_tfidf.py
```

所有随机源固定（`seed=20261205`，StratifiedKFold `random_state`、torch/numpy/random 全设种，
batch 顺序用独立 `torch.Generator`）。
