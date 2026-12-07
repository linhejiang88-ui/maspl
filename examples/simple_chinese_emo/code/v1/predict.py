#!/root/miniconda3/envs/py312/bin/python
"""Compat wrapper for the Builder-role CLI convention (`predict.py --input --output --pi-bin ...`).

The v1 deliverable entry is `entry.py` (offline fine-tuned checkpoint). This shim keeps the
older contract working: it calls entry.py and rewrites the output to `id,predicted_label`.
`--pi-bin / --concurrency / --timeout-s / --retries` are accepted and ignored (no LLM calls are
made); retries are honoured as entry.py's per-row fallback.
"""
import argparse, os, subprocess, sys, tempfile
import pandas as pd

HERE = os.path.dirname(os.path.abspath(__file__))
ENTRY = os.path.join(HERE, "entry.py")


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--input", required=True)
    ap.add_argument("--output", required=True)
    ap.add_argument("--text-col", default=None)
    ap.add_argument("--pi-bin", default="pi")
    ap.add_argument("--concurrency", type=int, default=4)
    ap.add_argument("--timeout-s", type=int, default=120)
    ap.add_argument("--retries", type=int, default=2)
    ap.add_argument("--model", default=os.path.join(HERE, "model"))
    ap.add_argument("--batch-size", type=int, default=64)
    ap.add_argument("--device", default="cpu")
    args = ap.parse_args()

    if not os.path.isfile(ENTRY):
        raise SystemExit(f"missing entry: {ENTRY}")
    with tempfile.NamedTemporaryFile(suffix=".csv", delete=False) as tf:
        raw = tf.name
    cmd = [sys.executable, ENTRY, "--input", args.input, "--output", raw,
           "--model", args.model, "--batch-size", str(args.batch_size), "--device", args.device]
    if args.text_col:
        cmd += ["--text-col", args.text_col]
    try:
        subprocess.run(cmd, check=True)
        df = pd.read_csv(raw, dtype=str).fillna("")
    finally:
        if os.path.exists(raw):
            os.remove(raw)
    out = pd.DataFrame({"id": df.get("id", pd.Series([], dtype=str)),
                        "predicted_label": df.get("pred", pd.Series([], dtype=str))})
    os.makedirs(os.path.dirname(os.path.abspath(args.output)) or ".", exist_ok=True)
    out.to_csv(args.output, index=False)
    print(f"wrote {args.output} rows={len(out)} filled={(out.predicted_label != '').sum()}", file=sys.stderr)


if __name__ == "__main__":
    main()
