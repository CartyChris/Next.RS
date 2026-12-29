# Feature vector for the document router, the same as model/preprocess.json describes and
# examples/ai-harness/app/_harness/preprocess.js implements: ASCII-only lowercasing, maximal
# [a-z0-9]+ runs as tokens, counts over vocab.json indices (unknown tokens dropped), L2 norm.
import json
import math

EXPECTED = {"version": 1, "lowercase": "ascii", "token_regex": "[a-z0-9]+", "normalisation": "l2", "dtype": "float32"}


def check_spec(spec):
    for key in EXPECTED:
        if spec.get(key) != EXPECTED[key]:
            raise ValueError("unsupported preprocess.json: %s must be %r, got %r" % (key, EXPECTED[key], spec.get(key)))


def tokenize(text):
    tokens = []
    cur = []
    for c in text:
        if "A" <= c <= "Z":
            c = chr(ord(c) + 32)
        if "a" <= c <= "z" or "0" <= c <= "9":
            cur.append(c)
        elif cur:
            tokens.append("".join(cur))
            cur = []
    if cur:
        tokens.append("".join(cur))
    return tokens


def features(text, vocab):
    size = 0
    for i in vocab.values():
        if not isinstance(i, int) or i < 0:
            raise ValueError("vocab.json: bad index")
        size = max(size, i + 1)
    counts = [0.0] * size
    for token in tokenize(text):
        i = vocab.get(token)
        if i is not None:
            counts[i] += 1.0
    norm = math.sqrt(sum(c * c for c in counts))
    return [c / norm if norm > 0 else 0.0 for c in counts]


def load(vocab_path, spec_path):
    with open(spec_path) as f:
        check_spec(json.load(f))
    with open(vocab_path) as f:
        return json.load(f)
