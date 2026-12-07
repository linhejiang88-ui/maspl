# v1 — 8 类中文情绪分类器（离线微调 chinese-roberta-wwm-ext）

封闭标签集：`伤心 / 关心 / 厌恶 / 平静 / 开心 / 惊讶 / 生气 / 疑问`
内部 5 折 OOF **macro-F1 = 0.8747**（acc 0.8774，`metrics/cv_report.txt`）。仅用 `data/train.csv` 训练。

## ENTRY_COMMAND（Critic 直接复制执行）

```bash
/root/miniconda3/envs/py312/bin/python examples/simple_chinese_emo/code/v1/entry.py \
  --input examples/simple_chinese_emo/data/eval.csv \
  --output /tmp/v1_eval_pred.csv
```

在 repo 根 `/mnt/workspace/work_dir/maspl` 下执行；无需 `--text-col`（自动嗅探到 `text`）。
显式版：

```bash
/root/miniconda3/envs/py312/bin/python examples/simple_chinese_emo/code/v1/entry.py --input examples/simple_chinese_emo/data/eval.csv --text-col text --output /tmp/v1_eval_pred.csv
```

## 输出 schema

```
id,text,label,pred,confidence
```

- 行数与行序与输入严格一致，不丢行、不去重、不排序。
- `label` 在输入含该列时原样回写（便于直接算 macro-F1），否则留空；**不参与预测**。
- `pred` ∈ 封闭 8 类；单行推理彻底失败时留空字符串；空文本兜底为 `平静`（`confidence=0`）。
- CPU 全量 834 行约 13 s；2487 行约 36 s。

打分示例：

```bash
/root/miniconda3/envs/py312/bin/python - <<'PY'
import pandas as pd
from sklearn.metrics import f1_score
g=pd.read_csv("examples/simple_chinese_emo/data/eval.csv",dtype=str)
p=pd.read_csv("/tmp/v1_eval_pred.csv",dtype=str).fillna("")
assert len(p)==len(g) and (p.id.values==g.id.values).all()
print("macro-F1", round(f1_score(g.label,p.pred,average="macro",labels=["伤心","关心","厌恶","平静","开心","惊讶","生气","疑问"]),4))
print(pd.crosstab(g.label,p.pred))
PY
```

## 目录内容

| 文件 | 作用 |
|---|---|
| `entry.py` | **推理入口（Critic 契约面）**，输出 `id,text,label,pred,confidence` |
| `predict.py` | 旧 Builder 约定兼容壳：转发到 `entry.py`，输出 `id,predicted_label`（`--pi-bin/--concurrency/--timeout-s/--retries` 接受但忽略，无 LLM 调用） |
| `train.py` | `--mode cv` 5 折 OOF；`--mode final` 全量重训存 `model/`；`--mode relabel` 错标探针 |
| `baseline_tfidf.py` | CPU 降级基线（同切分对照，OOF 0.8131） |
| `model/` | 交付 checkpoint：`model.safetensors`(391 MB) + tokenizer + `label_map.json`（标签表/训练元数据） |
| `metrics/` | `cv_summary.json` `cv_report.txt` `cv_oof.json`（逐类 P/R/F1 + 混淆矩阵）`tfidf_cv.json` |
| `spec.md` / `runtime.md` / `proposal.md` | 标签定义与契约 / 环境与依赖 / 方案与错误分析 |

## 依赖

`/root/miniconda3/envs/py312/bin/python`：torch 2.7.1+cu126、transformers 5.22.2、scikit-learn 1.9.1、
pandas 3.1.1、numpy 2.2.6。推理不需 GPU、不需网络（`HF_HUB_OFFLINE=1` 下已验证）。

## 复现

```bash
PY=/root/miniconda3/envs/py312/bin/python
V=examples/simple_chinese_emo/code/v1
$PY $V/train.py --mode cv --folds 5 --epochs 8 --lrs 3e-5          # ≈5.5 min on A10 → metrics/cv_*
$PY $V/train.py --mode final --epochs 8 --lr 3e-5 --select last     # ≈2.5 min → model/
$PY $V/baseline_tfidf.py                                           # ≈1 min CPU → metrics/tfidf_cv.json
```

全部随机源固定（seed 20261205）；`entry.py` 两次运行输出 md5 相同（已验证）。
冒烟测试（10 行 train 切片，勿写入本目录）：

```bash
$PY -c "import pandas as pd;pd.read_csv('examples/simple_chinese_emo/data/train.csv',dtype=str).head(10).to_csv('/tmp/smoke_in.csv',index=False)"
HF_HUB_OFFLINE=1 $PY $V/entry.py --input /tmp/smoke_in.csv --output /tmp/smoke_out.csv
```

## 冒烟结论（v1）

10 行 → 10 行，schema 正确，全部落在封闭标签集，无异常；
边界输入（空串 / 纯空白 / 800 字超长 / None）7 行全部安全返回，无整批中断。
