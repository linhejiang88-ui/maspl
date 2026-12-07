"""Train the v1 Chinese emotion classifier (chinese-roberta-wwm-ext fine-tune) from train.csv ONLY.

Modes
  --mode cv     : k-fold stratified out-of-fold (OOF) evaluation; per-epoch OOF macro-F1; optional lr sweep
  --mode final  : retrain on ALL of train.csv for --epochs and save the checkpoint to --out-dir

Data rule: only examples/simple_chinese_emo/data/train.csv is read. eval.csv / dev.csv are never touched.
"""
import argparse, json, os, random, sys, time
import numpy as np
import pandas as pd
import torch
import torch.nn.functional as F
from sklearn.metrics import classification_report, confusion_matrix, f1_score
from sklearn.model_selection import StratifiedKFold
from transformers import AutoModelForSequenceClassification, AutoTokenizer, get_linear_schedule_with_warmup

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, *[".."] * 4))  # code/v1 -> simple_chinese_emo -> examples -> repo root
TRAIN_CSV = os.path.join(REPO, "examples", "simple_chinese_emo", "data", "train.csv")
LABELS = ["伤心", "关心", "厌恶", "平静", "开心", "惊讶", "生气", "疑问"]
BASE = os.environ.get("EMO_BASE",
    "/mnt/workspace/work_dir/data/ms/models/dienstag--chinese-roberta-wwm-ext/snapshots/master")


def set_seed(s):
    random.seed(s); np.random.seed(s); torch.manual_seed(s)
    if torch.cuda.is_available():
        torch.cuda.manual_seed_all(s)


def load_train():
    df = pd.read_csv(TRAIN_CSV, dtype=str).fillna("")
    df["label"] = df["label"].str.strip()
    bad = sorted(set(df["label"]) - set(LABELS))
    if bad:
        raise SystemExit(f"unexpected labels in train.csv: {bad}")
    return df["text"].str.strip().tolist(), df["label"].map(LABELS.index).to_numpy(), df["id"].tolist()


def encode(texts, tok, max_len, device):
    enc = tok(texts, truncation=True, padding="max_length", max_length=max_len, return_tensors="pt")
    return {k: v.to(device) for k, v in enc.items()}


def gather(X, idx):
    return {k: v[idx] for k, v in X.items()}


def train_one(Xall, Yall, tr_idx, ev_idx, device, args, weights, seed):
    """Fine-tune on tr_idx (global row ids); returns {epoch: preds aligned to ev_idx}."""
    set_seed(seed)
    model = AutoModelForSequenceClassification.from_pretrained(BASE, num_labels=len(LABELS))
    model.to(device)
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=0.01)
    steps = max(1, len(tr_idx) // args.batch_size)
    total = steps * args.epochs
    sch = get_linear_schedule_with_warmup(opt, max(1, int(0.1 * total)), total)
    g = torch.Generator(); g.manual_seed(seed)
    out = {}
    for ep in range(1, args.epochs + 1):
        model.train()
        order = torch.randperm(len(tr_idx), generator=g).tolist()
        for i in range(0, len(order), args.batch_size):
            b = torch.tensor([tr_idx[order[j]] for j in range(i, min(i + args.batch_size, len(order)))],
                             dtype=torch.long, device=device)
            opt.zero_grad(set_to_none=True)
            logits = model(**gather(Xall, b)).logits
            loss = F.cross_entropy(logits, Yall[b], weight=weights)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step(); sch.step()
        model.eval()
        preds = []
        with torch.no_grad():
            for i in range(0, len(ev_idx), 256):
                b = torch.tensor(ev_idx[i:i + 256], dtype=torch.long, device=device)
                preds.append(model(**gather(Xall, b)).logits.argmax(-1).cpu())
        out[ep] = torch.cat(preds).numpy()
    del model
    if device.type == "cuda":
        torch.cuda.empty_cache()
    return out


def do_cv(texts, y, tok, device, args, weights):
    skf = StratifiedKFold(n_splits=args.folds, shuffle=True, random_state=args.seed)
    splits = list(skf.split(np.zeros(len(y)), y))
    results = {}
    Xall = encode(texts, tok, args.max_len, device)
    Yall = torch.tensor(y, dtype=torch.long, device=device)
    for lr in args.lrs:
        args.lr = lr  # train_one reads args.lr; without this the sweep silently reuses the default
        oof = {ep: np.full(len(y), -1, dtype=int) for ep in range(1, args.epochs + 1)}
        t0 = time.time()
        for fi, (tr, ev) in enumerate(splits):
            per_ep = train_one(Xall, Yall, list(tr), list(ev),
                               device, args, weights, args.seed + 100 * fi)
            for ep, p in per_ep.items():
                oof[ep][ev] = p
            sys.stderr.write(f"lr={lr} fold{fi} done {time.time()-t0:.0f}s\n"); sys.stderr.flush()
        table = {}
        for ep in range(1, args.epochs + 1):
            assert (oof[ep] >= 0).all()
            table[ep] = round(float(f1_score(y, oof[ep], average="macro")), 4)
        best = max(table, key=table.get)
        results[str(lr)] = {"per_epoch_oof_macro_f1": table, "best_epoch": best,
                            "best_oof_macro_f1": table[best],
                            "oof_pred_best": oof[best].tolist()}
        print(f"[cv] lr={lr} OOF macro-F1 per epoch: {table}  best_epoch={best} ({table[best]:.4f})", flush=True)
    return results


def gather_all(X, idx):
    t = torch.as_tensor(idx, dtype=torch.long, device=next(iter(X.values())).device)
    return {k: v[t] for k, v in X.items()}


def report(y, pred, out_path=None):
    lines = classification_report(y, pred, target_names=LABELS, digits=4, zero_division=0)
    cm = confusion_matrix(y, pred).tolist()
    macro = round(float(f1_score(y, pred, average="macro")), 4)
    acc = round(float((y == pred).mean()), 4)
    if out_path:
        os.makedirs(os.path.dirname(out_path), exist_ok=True)
        json.dump({"macro_f1": macro, "accuracy": acc, "report": lines,
                   "confusion": cm, "labels": LABELS}, open(out_path, "w"), ensure_ascii=False, indent=2)
    return macro, acc, lines, cm


def do_relabel(texts, y, tok, device, args, weights):
    """Label-noise probe (train.csv only).

    For each candidate label L: take the k train rows the OOF model most confidently
    predicted as *another* class while gold==L, flip them to that other class, retrain on
    folds 1..n-1 and score fold 0. Positive delta => the flips were likely mislabels.
    Uses only train.csv; fold 0 is untouched gold and never part of any flip decision beyond
    what the OOF sweep (also train-only) already produced.
    """
    Xall = encode(texts, tok, args.max_len, device)
    Yall = torch.tensor(y, dtype=torch.long, device=device)
    skf = StratifiedKFold(n_splits=args.folds, shuffle=True, random_state=args.seed)
    splits = list(skf.split(np.zeros(len(y)), y))
    tr0, ev0 = splits[0]
    other = [i for i in range(len(y)) if i not in set(ev0.tolist())]

    def score(labels_vec, seed_off=0):
        yy = labels_vec.copy()
        preds = []
        for fi in range(1, args.folds):
            tr, ev = splits[fi]
            tr = [i for i in tr if i in set(other)]
            per_ep = train_one(Xall, torch.tensor(yy, dtype=torch.long, device=device), tr, list(ev),
                               device, args, weights, args.seed + 100 * fi + seed_off)
            best_ep = args.epochs
            preds.append((ev, per_ep[best_ep]))
        allp = np.zeros(len(y), dtype=int)
        for ev, p in preds:
            allp[ev] = p
        return round(float(f1_score(yy[ev0], allp[ev0], average="macro")), 4), allp

    base, oof_like = score(y)
    print(f"[relabel] baseline fold0 macro-F1={base}", flush=True)
    rows = []
    for li, lab in enumerate(LABELS):
        gold = np.where(y == li)[0]
        gold_in = gold[~np.isin(gold, ev0)]
        if len(gold_in) == 0:
            continue
        wrong = [i for i in gold_in if oof_like[i] != li]
        wrong.sort(key=lambda i: -int(oof_like[i] == li) )
        flip_to = np.array([oof_like[i] for i in wrong][: args.flip_k])
        if len(flip_to) < 3:
            continue
        yy = y.copy()
        idx = np.array(wrong[: args.flip_k])
        yy[idx] = flip_to[: len(idx)]
        f1, _ = score(yy, seed_off=0)
        rows.append({"label": lab, "n_wrong_in_train": len(wrong), "flipped": len(idx),
                     "fold0_macro_f1": f1, "delta": round(f1 - base, 4)})
        print(f"[relabel] {lab}: flipped {len(idx)} -> fold0 macro-F1 {f1} (delta {f1-base:+.4f})", flush=True)
    os.makedirs(args.metrics, exist_ok=True)
    json.dump({"baseline_fold0_macro_f1": base, "flip_k": args.flip_k, "epochs": args.epochs,
               "lr": args.lr, "per_label": rows},
              open(os.path.join(args.metrics, "relabel_probe.json"), "w"), ensure_ascii=False, indent=2)
    return rows


def do_final(texts, y, tok, device, args, weights, out_dir):
    all_idx = list(range(len(y)))
    Xall = encode(texts, tok, args.max_len, device)
    Yall = torch.tensor(y, dtype=torch.long, device=device)
    # hold out a last-mile validation split purely to sanity-check the recipe (metrics come from OOF)
    skf = StratifiedKFold(n_splits=args.folds, shuffle=True, random_state=args.seed)
    tr, ev = next(iter(skf.split(np.zeros(len(y)), y)))
    set_seed(args.seed)
    model = AutoModelForSequenceClassification.from_pretrained(BASE, num_labels=len(LABELS))
    model.to(device)
    opt = torch.optim.AdamW(model.parameters(), lr=args.lr, weight_decay=0.01)
    steps = max(1, len(all_idx) // args.batch_size)
    total = steps * args.epochs
    sch = get_linear_schedule_with_warmup(opt, max(1, int(0.1 * total)), total)
    g = torch.Generator(); g.manual_seed(args.seed)
    best = {"f1": -1.0, "epoch": 0, "state": None}
    hist = []
    for ep in range(1, args.epochs + 1):
        model.train()
        order = torch.randperm(len(all_idx), generator=g).tolist()
        for i in range(0, len(order), args.batch_size):
            b = torch.tensor([all_idx[order[j]] for j in range(i, min(i + args.batch_size, len(order)))],
                             dtype=torch.long, device=device)
            opt.zero_grad(set_to_none=True)
            logits = model(**gather_all(Xall, b)).logits
            loss = F.cross_entropy(logits, Yall[b], weight=weights)
            loss.backward()
            torch.nn.utils.clip_grad_norm_(model.parameters(), 1.0)
            opt.step(); sch.step()
        model.eval()
        with torch.no_grad():
            p = model(**gather_all(Xall, ev)).logits.argmax(-1).cpu().numpy()
        f1h = round(float(f1_score(y[ev], p, average="macro")), 4)
        hist.append({"epoch": ep, "holdout_macro_f1": f1h})
        print(f"[final] epoch {ep} holdout(fold0) macro-F1={f1h}", flush=True)
        # recipe (lr/epochs) comes from the OOF sweep; fold-0 here is in-train so it is a
        # memorisation diagnostic, not a selector. --select last keeps the final-epoch weights.
        if args.select == "last" or f1h >= best["f1"]:
            best = {"f1": f1h, "epoch": ep,
                    "state": {k: v.detach().cpu().clone() for k, v in model.state_dict().items()}}
    model.load_state_dict(best["state"])
    os.makedirs(out_dir, exist_ok=True)
    tokenizer_dir = os.path.join(out_dir, "tokenizer")
    os.makedirs(tokenizer_dir, exist_ok=True)
    torch.save(model.state_dict(), os.path.join(out_dir, "pytorch_model.bin"))
    model.save_pretrained(out_dir)
    tok.save_pretrained(out_dir)
    json.dump({"labels": LABELS, "label_to_id": {l: i for i, l in enumerate(LABELS)},
               "base": BASE, "max_len": args.max_len, "best_epoch": best["epoch"],
               "holdout_macro_f1_at_best": best["f1"], "epochs": args.epochs, "lr": args.lr,
               "seed": args.seed, "class_weights": weights.tolist(), "history": hist},
              open(os.path.join(out_dir, "label_map.json"), "w"), ensure_ascii=False, indent=2)
    return best, hist


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--mode", choices=["cv", "final", "relabel"], required=True)
    ap.add_argument("--folds", type=int, default=5)
    ap.add_argument("--epochs", type=int, default=8)
    ap.add_argument("--lrs", type=str, default="3e-5")
    ap.add_argument("--lr", type=float, default=3e-5)
    ap.add_argument("--batch-size", type=int, default=32)
    ap.add_argument("--max-len", type=int, default=64)
    ap.add_argument("--seed", type=int, default=20261205)
    ap.add_argument("--class-weights", type=str, default="balanced", choices=["balanced", "none"])
    ap.add_argument("--select", type=str, default="last", choices=["last", "holdout"])
    ap.add_argument("--flip-k", type=int, default=20)
    ap.add_argument("--out-dir", type=str, default=os.path.join(HERE, "model"))
    ap.add_argument("--metrics", type=str, default=os.path.join(HERE, "metrics"))
    args = ap.parse_args()

    texts, y, ids = load_train()
    print(f"train rows={len(texts)} labels={dict(zip(*np.unique(y, return_counts=True)))}", flush=True)
    device = torch.device("cuda" if torch.cuda.is_available() else "cpu")
    print("device", device, flush=True)
    tok = AutoTokenizer.from_pretrained(BASE)
    if args.class_weights == "balanced":
        cnt = np.bincount(y, minlength=len(LABELS)).astype(float)
        w = len(y) / (len(LABELS) * cnt)
        weights = torch.tensor(w, dtype=torch.float32, device=device)
    else:
        weights = None
    args.lrs = [float(v) for v in args.lrs.split(",")]

    if args.mode == "cv":
        res = do_cv(texts, y, tok, device, args, weights)
        os.makedirs(args.metrics, exist_ok=True)
        best_lr = max(res, key=lambda k: res[k]["best_oof_macro_f1"])
        os.makedirs(args.metrics, exist_ok=True)
        oof = np.array(res[best_lr]["oof_pred_best"])
        macro, acc, lines, cm = report(y, oof)
        summary = {"best_lr": float(best_lr), "best_epoch": res[best_lr]["best_epoch"],
                   "best_oof_macro_f1": res[best_lr]["best_oof_macro_f1"], "sweep": res,
                   "config": {"folds": args.folds, "epochs": args.epochs, "batch_size": args.batch_size,
                              "max_len": args.max_len, "seed": args.seed,
                              "class_weights": args.class_weights, "base": BASE}}
        for k in list(res):
            res[k].pop("oof_pred_best", None)
        json.dump(summary, open(os.path.join(args.metrics, "cv_summary.json"), "w"),
                  ensure_ascii=False, indent=2)
        report(y, oof, os.path.join(args.metrics, "cv_oof.json"))
        open(os.path.join(args.metrics, "cv_report.txt"), "w").write(
            f"OOF (lr={best_lr}, epoch={res[best_lr]['best_epoch']}) macro-F1={macro} acc={acc}\n{lines}\n"
            f"confusion rows=true {LABELS} cols=pred\n{cm}\n")
        print(lines, flush=True)
        print("BEST lr=%s epoch=%s oof_macro_f1=%s" % (best_lr, res[best_lr]["best_epoch"],
              res[best_lr]["best_oof_macro_f1"]), flush=True)
    elif args.mode == "relabel":
        do_relabel(texts, y, tok, device, args, weights)
    else:
        best, hist = do_final(texts, y, tok, device, args, weights, args.out_dir)
        print(f"saved {args.out_dir} best_epoch={best['epoch']} holdout={best['f1']}", flush=True)


if __name__ == "__main__":
    main()
