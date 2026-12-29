"""Tests for the document-router model. Run: python -m unittest discover -s tools -p 'test_*.py'"""

import hashlib
import json
import pathlib
import sys
import tempfile
import unittest

import numpy as np
import onnx
import onnxruntime as ort

sys.path.insert(0, str(pathlib.Path(__file__).resolve().parent))
import train  # noqa: E402

LABELS = ["search", "summarize", "calculate", "schedule", "code"]


class Preprocessing(unittest.TestCase):
    def test_tokens_are_ascii_lowercase_alnum_runs(self):
        self.assertEqual(train.tokenize("Hello, WORLD! 42x  a_b"), ["hello", "world", "42x", "a", "b"])

    def test_non_ascii_is_not_lowercased_or_kept(self):
        # Only A-Z are lowercased, so TS and Python agree on every input.
        self.assertEqual(train.tokenize("ÉCOLE Straße"), ["cole", "stra", "e"])

    def test_vector_is_l2_normalised_counts(self):
        vocab = {"a": 0, "b": 1, "c": 2}
        x = train.vectorize(["a a b zzz"], vocab)
        self.assertEqual(x.dtype, np.float32)
        np.testing.assert_allclose(x[0], np.array([2, 1, 0]) / np.sqrt(5), rtol=1e-6)

    def test_empty_text_is_zero_vector(self):
        x = train.vectorize(["!!!"], {"a": 0})
        self.assertEqual(x.tolist(), [[0.0]])


class Training(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.out = pathlib.Path(tempfile.mkdtemp())
        cls.report = train.main(["--out", str(cls.out)])

    def test_dataset_is_balanced_and_large_enough(self):
        rows = train.load_data(train.DATA)
        self.assertGreaterEqual(len(rows), 200)
        self.assertEqual(sorted({r["label"] for r in rows}), sorted(LABELS))

    def test_vocab_is_bounded(self):
        vocab = json.loads((self.out / "vocab.json").read_text())
        self.assertLessEqual(len(vocab), 512)
        self.assertEqual(sorted(vocab.values()), list(range(len(vocab))))

    def test_held_out_accuracy(self):
        self.assertGreaterEqual(self.report["held_out_accuracy"], 0.85)

    def test_training_is_deterministic(self):
        again = pathlib.Path(tempfile.mkdtemp())
        train.main(["--out", str(again)])
        for name in ["model.onnx", "vocab.json", "vectors.json"]:
            self.assertEqual((self.out / name).read_bytes(), (again / name).read_bytes(), name)

    def test_onnx_graph_shape(self):
        model = onnx.load(str(self.out / "model.onnx"))
        onnx.checker.check_model(model)
        self.assertEqual(model.opset_import[0].version, 17)
        self.assertEqual([n.op_type for n in model.graph.node], ["MatMul", "Add", "Softmax"])
        self.assertEqual(model.graph.input[0].name, "x")
        self.assertEqual(model.graph.output[0].name, "probs")

    def test_labels_and_preprocess_spec(self):
        self.assertEqual(json.loads((self.out / "labels.json").read_text()), LABELS)
        spec = json.loads((self.out / "preprocess.json").read_text())
        self.assertEqual(spec["version"], 1)
        self.assertEqual(spec["token_regex"], "[a-z0-9]+")
        self.assertEqual(spec["lowercase"], "ascii")
        self.assertEqual(spec["normalisation"], "l2")

    def test_parity_vectors_match_onnxruntime(self):
        vectors = json.loads((self.out / "vectors.json").read_text())
        self.assertEqual(len(vectors["cases"]), 10)
        vocab = json.loads((self.out / "vocab.json").read_text())
        session = ort.InferenceSession(str(self.out / "model.onnx"), providers=["CPUExecutionProvider"])
        for case in vectors["cases"]:
            x = train.vectorize([case["text"]], vocab)
            probs = session.run(["probs"], {"x": x})[0][0]
            np.testing.assert_allclose(probs, case["probs"], atol=1e-7)
            self.assertAlmostEqual(float(probs.sum()), 1.0, places=5)
            self.assertEqual(case["indices"], [int(i) for i in np.nonzero(x[0])[0]])

    def test_manifest_hashes(self):
        manifest = json.loads((self.out / "model-manifest.json").read_text())
        names = {"model.onnx", "vocab.json", "labels.json", "preprocess.json", "vectors.json", "MODEL_LICENSE"}
        self.assertEqual(set(manifest["artifacts"]), names)
        for name, sha in manifest["artifacts"].items():
            self.assertEqual(hashlib.sha256((self.out / name).read_bytes()).hexdigest(), sha, name)
        self.assertIn("MIT", (self.out / "MODEL_LICENSE").read_text())


if __name__ == "__main__":
    unittest.main()
