"""Train the offline document router: bag-of-words + multinomial logistic regression -> ONNX.

Deterministic: fixed seed, fixed split, full-batch gradient descent. Usage:
    python tools/train.py [--out model]
"""

import argparse
import hashlib
import json
import pathlib
import re

import numpy as np
import onnx
import onnxruntime as ort
from onnx import TensorProto, helper, numpy_helper

HERE = pathlib.Path(__file__).resolve().parent
DATA = HERE / "data.jsonl"
DEFAULT_OUT = HERE.parent / "model"
LABELS = ["search", "summarize", "calculate", "schedule", "code"]
TOKEN_RE = re.compile(r"[a-z0-9]+")
ASCII_LOWER = str.maketrans("ABCDEFGHIJKLMNOPQRSTUVWXYZ", "abcdefghijklmnopqrstuvwxyz")
MAX_VOCAB = 512
SEED = 20261220
EPOCHS = 600
LEARNING_RATE = 1.0
L2 = 1e-4

PREPROCESS = {
    "version": 1,
    "lowercase": "ascii",
    "token_regex": "[a-z0-9]+",
    "features": "term counts over vocab.json indices; out-of-vocabulary tokens are dropped",
    "normalisation": "l2",
    "zero_vector": "texts with no in-vocabulary token stay all zeros",
    "dtype": "float32",
}

PARITY_TEXTS = [
    "Find the cheapest train tickets to Berlin",
    "Summarize these notes from the planning call",
    "What is 48 divided by 6 plus 3",
    "Schedule a review with Ana next Tuesday at 2",
    "Write a Python function that sorts a list of tuples",
    "TL;DR this article about solar panels, PLEASE!",
    "Remind me to book a flight and look up hotels",
    "",
    "Ünïcödé text with SOME ascii: fix the bug in main.rs",
    "calculate calculate calculate 1 2 3",
]

LICENSE = """MIT License

Copyright (c) 2026 Next.RS contributors

The training data (tools/data.jsonl) was written for this example and is original.
The model weights in model.onnx were trained only on that data by tools/train.py.

Permission is hereby granted, free of charge, to any person obtaining a copy of this
model, its data and associated files (the "Software"), to deal in the Software without
restriction, including without limitation the rights to use, copy, modify, merge,
publish, distribute, sublicense, and/or sell copies of the Software, and to permit
persons to whom the Software is furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all copies
or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR
PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE
FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
DEALINGS IN THE SOFTWARE.
"""


def load_data(path):
    rows = [json.loads(line) for line in pathlib.Path(path).read_text().splitlines() if line.strip()]
    for row in rows:
        if not isinstance(row.get("text"), str) or row.get("label") not in LABELS:
            raise ValueError(f"bad row: {row!r}")
    return rows


def tokenize(text):
    return TOKEN_RE.findall(text.translate(ASCII_LOWER))


def split(rows):
    """Every fifth example of each label is held out (stratified 80/20, no randomness)."""
    train_rows, test_rows, seen = [], [], {}
    for row in rows:
        n = seen.get(row["label"], 0)
        seen[row["label"]] = n + 1
        (test_rows if n % 5 == 4 else train_rows).append(row)
    return train_rows, test_rows


def build_vocab(rows):
    counts = {}
    for row in rows:
        for tok in tokenize(row["text"]):
            counts[tok] = counts.get(tok, 0) + 1
    ranked = sorted(counts, key=lambda t: (-counts[t], t))[:MAX_VOCAB]
    return {tok: i for i, tok in enumerate(sorted(ranked))}


def vectorize(texts, vocab):
    x = np.zeros((len(texts), len(vocab)), dtype=np.float64)
    for r, text in enumerate(texts):
        for tok in tokenize(text):
            i = vocab.get(tok)
            if i is not None:
                x[r, i] += 1.0
        norm = np.sqrt(np.sum(x[r] * x[r]))
        if norm > 0:
            x[r] /= norm
    return x.astype(np.float32)


def softmax(z):
    z = z - z.max(axis=1, keepdims=True)
    e = np.exp(z)
    return e / e.sum(axis=1, keepdims=True)


def fit(x, y, classes):
    rng = np.random.default_rng(SEED)
    w = rng.normal(0.0, 0.01, size=(x.shape[1], classes))
    b = np.zeros(classes)
    onehot = np.eye(classes)[y]
    x64 = x.astype(np.float64)
    for _ in range(EPOCHS):
        grad = (softmax(x64 @ w + b) - onehot) / len(y)
        w -= LEARNING_RATE * (x64.T @ grad + L2 * w)
        b -= LEARNING_RATE * grad.sum(axis=0)
    return w.astype(np.float32), b.astype(np.float32)


def export_onnx(w, b, path):
    graph = helper.make_graph(
        [
            helper.make_node("MatMul", ["x", "W"], ["logits_raw"]),
            helper.make_node("Add", ["logits_raw", "b"], ["logits"]),
            helper.make_node("Softmax", ["logits"], ["probs"], axis=1),
        ],
        "document_router",
        [helper.make_tensor_value_info("x", TensorProto.FLOAT, ["N", w.shape[0]])],
        [helper.make_tensor_value_info("probs", TensorProto.FLOAT, ["N", w.shape[1]])],
        initializer=[numpy_helper.from_array(w, "W"), numpy_helper.from_array(b, "b")],
    )
    model = helper.make_model(graph, opset_imports=[helper.make_opsetid("", 17)], producer_name="nextrs-ai-harness")
    model.ir_version = 8
    onnx.checker.check_model(model)
    pathlib.Path(path).write_bytes(model.SerializeToString())


def write_json(path, value):
    pathlib.Path(path).write_text(json.dumps(value, indent=2, sort_keys=False) + "\n")


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", default=str(DEFAULT_OUT))
    args = parser.parse_args(argv)
    out = pathlib.Path(args.out)
    out.mkdir(parents=True, exist_ok=True)

    rows = load_data(DATA)
    train_rows, test_rows = split(rows)
    vocab = build_vocab(train_rows)
    index = {label: i for i, label in enumerate(LABELS)}
    x_train = vectorize([r["text"] for r in train_rows], vocab)
    y_train = np.array([index[r["label"]] for r in train_rows])
    w, b = fit(x_train, y_train, len(LABELS))

    x_test = vectorize([r["text"] for r in test_rows], vocab)
    y_test = np.array([index[r["label"]] for r in test_rows])
    train_acc = float(np.mean(np.argmax(x_train @ w + b, axis=1) == y_train))
    test_acc = float(np.mean(np.argmax(x_test @ w + b, axis=1) == y_test))
    print(f"examples {len(rows)} (train {len(train_rows)}, held out {len(test_rows)}), vocab {len(vocab)}")
    print(f"train accuracy {train_acc:.4f}, held-out accuracy {test_acc:.4f}")
    assert test_acc >= 0.85, f"held-out accuracy {test_acc:.4f} < 0.85"

    export_onnx(w, b, out / "model.onnx")
    write_json(out / "vocab.json", vocab)
    write_json(out / "labels.json", LABELS)
    write_json(out / "preprocess.json", PREPROCESS)
    (out / "MODEL_LICENSE").write_text(LICENSE)

    session = ort.InferenceSession(str(out / "model.onnx"), providers=["CPUExecutionProvider"])
    cases = []
    for text in PARITY_TEXTS:
        x = vectorize([text], vocab)
        probs = session.run(["probs"], {"x": x})[0][0]
        cases.append({
            "text": text,
            "indices": [int(i) for i in np.nonzero(x[0])[0]],
            "label": LABELS[int(np.argmax(probs))],
            "probs": [float(p) for p in probs],
        })
    write_json(out / "vectors.json", {"runtime": f"onnxruntime {ort.__version__} CPU", "cases": cases})

    names = ["model.onnx", "vocab.json", "labels.json", "preprocess.json", "vectors.json", "MODEL_LICENSE"]
    manifest = {
        "name": "document-router",
        "version": 1,
        "opset": 17,
        "labels": LABELS,
        "vocab_size": len(vocab),
        "train_examples": len(train_rows),
        "held_out_examples": len(test_rows),
        "held_out_accuracy": round(test_acc, 4),
        "seed": SEED,
        "license": "MIT",
        "artifacts": {n: hashlib.sha256((out / n).read_bytes()).hexdigest() for n in names},
    }
    write_json(out / "model-manifest.json", manifest)
    return manifest


if __name__ == "__main__":
    main()
