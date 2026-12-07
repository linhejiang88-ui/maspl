#!/root/miniconda3/envs/py312/bin/python
"""Offline, deterministic single-label Chinese emotion classifier (v1).

Closed label set: 伤心 / 关心 / 厌恶 / 平静 / 开心 / 惊讶 / 生气 / 疑问

Contract
  --input  csv (or tsv/json/jsonl) containing a text column
  --text-col optional; auto-sniffed when omitted (text -> sentence -> content -> ...)
  --id-col   optional; auto-sniffed (id -> index -> synthetic row_<i>)
  --output   csv with columns: id, text, label (gold, echoed when present), pred, confidence
             one row per input row, same order, never dropped
  --model    defaults to ./model next to this file
  --batch-size / --device / --max-len  optional inference knobs (device defaults to cpu for reproducibility)

Failure behaviour: per-row exceptions degrade to an empty `pred` (never abort the batch);
empty/whitespace text and over-long text are handled by the tokenizer (truncation) plus an explicit
empty-text fallback to the most frequent training label.
"""
import argparse, json, os, sys
import numpy as np
import pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__))
LABELS = ["伤心", "关心", "厌恶", "平静", "开心", "惊讶", "生气", "疑问"]
TEXT_CANDIDATES = ["text", "sentence", "content", "文本", "句子", "comment", "message"]
ID_CANDIDATES = ["id", "uid", "row_id", "ID"]
# majority label of train.csv (422/2487), used only when a row cannot be read at all
FALLBACK_LABEL = "平静"
MAX_CHARS = 2000  # hard guard:超长文本先截断，保证 tokenizer 不炸


def sniff(colnames, candidates, must=True, tag=""):
    lower = {c.lower(): c for c in colnames}
    for cand in candidates:
        if cand.lower() in lower:
            return lower[cand.lower()]
    if must:
        raise SystemExit(f"cannot find {tag} column among {list(colnames)} (tried {candidates})")
    return None


def read_any(path, sep=None):
    ext = os.path.splitext(path)[1].lower()
    if ext in (".json",):
        return pd.read_json(path, dtype=str)
    if ext in (".jsonl", ".ndjson"):
        return pd.read_json(path, lines=True, dtype=str)
    if sep:
        return pd.read_csv(path, dtype=str, sep=sep, engine="python", keep_default_na=False)
    if os.path.splitext(path)[1].lower() in (".tsv", ".tab"):
        return pd.read_csv(path, dtype=str, sep="\t", engine="python", keep_default_na=False)
    return pd.read_csv(path, dtype=str, keep_default_na=False)


def resolve_model_dir(path):
    """Accept a run dir, a dir containing model/, or a dir holding weights only."""
    p = os.path.abspath(path)
    for cand in (p, os.path.join(p, "model")):
        if os.path.isfile(os.path.join(cand, "config.json")):
            return cand
    raise SystemExit(f"model dir not found or missing config.json: {p}")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--output", required=True)
    ap.add_argument("--text-col", default=None)
    ap.add_argument("--id-col", default=None)
    ap.add_argument("--model", default=os.path.join(HERE, "model"))
    ap.add_argument("--max-len", type=int, default=None)
    ap.add_argument("--batch-size", type=int, default=64)
    ap.add_argument("--device", default=os.environ.get("EMO_DEVICE", "cpu"))
    ap.add_argument("--sep", default=None, help="override delimiter (python engine)")
    args = ap.parse_args()

    if not os.path.isfile(args.input):
        raise SystemExit(f"input not found: {args.input}")
    df = read_any(args.input, args.sep)
    if df.shape[0] == 0:
        out = pd.DataFrame({"id": [], "text": [], "label": [], "pred": [], "confidence": []})
        os.makedirs(os.path.dirname(os.path.abspath(args.output)) or ".", exist_ok=True)
        out.to_csv(args.output, index=False)
        print(f"wrote {args.output} rows=0", file=sys.stderr)
        return

    text_col = args.text_col or sniff(list(df.columns), TEXT_CANDIDATES, tag="text")
    if text_col not in df.columns:
        raise SystemExit(f"--text-col '{text_col}' not in {list(df.columns)}")
    id_col = args.id_col or sniff(list(df.columns), ID_CANDIDATES, must=False, tag="id")
    if id_col is None:
        df.insert(0, "__row_id__", [f"row_{i}" for i in range(len(df))])
        id_col = "__row_id__"

    meta_path = os.path.join(resolve_model_dir(args.model), "label_map.json")
    labels = LABELS
    max_len = args.max_len or 64
    if os.path.isfile(meta_path):
        meta = json.load(open(meta_path, encoding="utf-8"))
        labels = meta.get("labels", LABELS)
        max_len = args.max_len or meta.get("max_len", 64)
        if sorted(labels) != sorted(LABELS):
            raise SystemExit(f"checkpoint label set mismatch: {labels}")

    texts = df[text_col].fillna("").astype(str).tolist()
    ids = df[id_col].astype(str).tolist()

    preds = [""] * len(texts)
    conf = [""] * len(texts)
    todo = [i for i, t in enumerate(texts) if t.strip()]
    skipped = len(texts) - len(todo)
    if todo:
        try:
            import torch
            from transformers import AutoModelForSequenceClassification, AutoTokenizer
            md = resolve_model_dir(args.model)
            device = torch.device(args.device if torch.cuda.is_available() or args.device == "cpu" else "cpu")
            tok = AutoTokenizer.from_pretrained(md)
            model = AutoModelForSequenceClassification.from_pretrained(md).to(device).eval()
            label2id = {l: i for i, l in enumerate(labels)}
            with torch.no_grad():
                for start in range(0, len(todo), args.batch_size):
                    chunk = todo[start:start + args.batch_size]
                    batch_txt = [texts[i][:MAX_CHARS] for i in chunk]
                    try:
                        enc = tok(batch_txt, truncation=True, padding=True, max_length=max_len,
                                  return_tensors="pt").to(device)
                        logits = model(**enc).logits
                        pr = logits.argmax(-1).cpu().numpy()
                        pm = torch.softmax(logits.float(), -1).max(-1).values.cpu().numpy()
                        for j, i in enumerate(chunk):
                            preds[i] = labels[int(pr[j])]
                            conf[i] = f"{float(pm[j]):.6f}"
                    except Exception as exc:  # per-batch fallback -> per-row retry
                        print(f"[warn] batch@{start} failed: {exc}", file=sys.stderr)
                        for i in chunk:
                            if preds[i]:
                                continue
                            try:
                                enc = tok([texts[i][:MAX_CHARS]], truncation=True, padding=True,
                                          max_length=max_len, return_tensors="pt").to(device)
                                lg = model(**enc).logits
                                preds[i] = labels[int(lg.argmax(-1).item())]
                                conf[i] = f"{float(torch.softmax(lg.float(), -1).max().item()):.6f}"
                            except Exception as exc2:
                                print(f"[warn] row {ids[i]} failed: {exc2}", file=sys.stderr)
        except Exception as exc:
            print(f"[error] model inference unavailable: {exc}", file=sys.stderr)
    for i, t in enumerate(texts):
        if not t.strip():
            preds[i] = FALLBACK_LABEL
            conf[i] = "0.000000"

    bad = [p for p in preds if p and p not in LABELS]
    if bad:
        raise SystemExit(f"produced out-of-closed-set labels: {set(bad)}")

    out = pd.DataFrame({
        "id": ids,
        "text": texts,
        "label": df["label"].astype(str).tolist() if "label" in df.columns else "",
        "pred": preds,
        "confidence": conf,
    })
    os.makedirs(os.path.dirname(os.path.abspath(args.output)) or ".", exist_ok=True)
    out.to_csv(args.output, index=False, encoding="utf-8")
    print(f"wrote {args.output} rows={len(out)} empty_text={skipped} "
          f"macro-covered={sum(1 for p in preds if p)}/{len(out)}", file=sys.stderr)


if __name__ == "__main__":
    main()
