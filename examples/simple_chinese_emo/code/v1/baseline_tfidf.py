#!/root/miniconda3/envs/py312/bin/python
"""Deterministic CPU fallback/comparison baseline: char+word TF-IDF -> LinearSVC (class-balanced).

Same 5-fold stratified split as train.py --mode cv so numbers are directly comparable.
Writes code/v1/metrics/tfidf_cv.json. Trains on train.csv only.
"""
import json, os, re, time
import numpy as np
import pandas as pd
from sklearn.feature_extraction.text import TfidfVectorizer
from sklearn.linear_model import SGDClassifier
from sklearn.metrics import classification_report, f1_score
from sklearn.model_selection import StratifiedKFold
from sklearn.svm import LinearSVC
from sklearn.feature_extraction import FeatureHasher

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, *[".."] * 4))
TRAIN_CSV = os.path.join(REPO, "examples", "simple_chinese_emo", "data", "train.csv")
LABELS = ["伤心", "关心", "厌恶", "平静", "开心", "惊讶", "生气", "疑问"]
SEED = 20261205


def feats(texts):
    """Whitespace tokens (CJK has no spaces, so char n-grams carry the signal) + char 2-4 grams."""
    return [re.sub(r"\s+", " ", t).strip() for t in texts]


def build(matrices):
    from sklearn.pipeline import FeatureUnion
    return matrices


def main():
    df = pd.read_csv(TRAIN_CSV, dtype=str).fillna("")
    texts = df["text"].str.strip().tolist()
    y = df["label"].str.strip().map(LABELS.index).to_numpy()
    char = TfidfVectorizer(analyzer="char_wb", ngram_range=(2, 4), sublinear_tf=True,
                           min_df=2, max_features=200000)
    word = TfidfVectorizer(analyzer="word", token_pattern=r"\S+", ngram_range=(1, 1),
                           sublinear_tf=True, min_df=1, max_features=50000)
    Xc = char.fit_transform(texts)
    Xw = word.fit_transform(texts)
    from scipy.sparse import hstack
    X = hstack([Xc, Xw]).tocsr()
    skf = StratifiedKFold(5, shuffle=True, random_state=SEED)
    oof = np.zeros_like(y)
    t0 = time.time()
    for tr, ev in skf.split(X, y):
        m = LinearSVC(C=1.0, class_weight="balanced", max_iter=5000, random_state=SEED)
        m.fit(X[tr], y[tr])
        oof[ev] = m.predict(X[ev])
    macro = round(float(f1_score(y, oof, average="macro")), 4)
    rep = classification_report(y, oof, target_names=LABELS, digits=4, zero_division=0)
    os.makedirs(os.path.join(HERE, "metrics"), exist_ok=True)
    json.dump({"model": "tfidf_char2-4_word1-2_LinearSVC_C1_balanced", "folds": 5, "seed": SEED,
               "macro_f1": macro, "accuracy": round(float((oof == y).mean()), 4), "report": rep,
               "seconds": round(time.time() - t0, 1), "vocab": {"char": Xc.shape[1], "word": Xw.shape[1]}},
              open(os.path.join(HERE, "metrics", "tfidf_cv.json"), "w"), ensure_ascii=False, indent=2)
    print(f"[tfidf] OOF macro-F1={macro} acc={(oof == y).mean():.4f} in {time.time()-t0:.1f}s")
    print(rep)


if __name__ == "__main__":
    main()
