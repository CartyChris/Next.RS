# AI harness: offline document router

One HTML file that routes each paragraph of a local `.txt`/`.md` document to a tool label (`search`, `summarize`, `calculate`, `schedule`, `code`) with a real ONNX model running on ONNX Runtime Web (wasm, single thread) in a worker. No network: the wasm binary and model are embedded.

```bash
npm install
npm test            # preprocessing, redaction, ORT-web parity vs Python (1e-5), corrupted-model error
npm run typecheck
npm run build       # forge build --target single-html --offline → dist/index.html
npm test            # again: also checks and runs the worker inside dist/index.html
forge dev           # server build: adds the optional "Connected mode" (forge:ai providers)
```

Retrain (optional, `model/` is committed):

```bash
python3 -m venv ~/venvs/ai && ~/venvs/ai/bin/pip install numpy==2.5.5 onnx==1.24.0 onnxruntime==1.32.0
~/venvs/ai/bin/python -m unittest discover -s tools -p 'test_*.py'
~/venvs/ai/bin/python tools/train.py
```

- `tools/data.jsonl`: 200 original labelled snippets (MIT, see `model/MODEL_LICENSE`).
- `model/preprocess.json`: ASCII-only lowercasing, `[a-z0-9]+` tokens, L2-normalised counts; `app/_harness/preprocess.js` implements it for the worker and the tests.
- `model/model-manifest.json`: sha256 of every artifact; the worker refuses a model whose hash differs.
- The worker (ONNX Runtime wasm + model, about 6.9 MB) is started from `app/_harness/start-router.ts`, which the page imports on the first Route. The single-html build keeps it as a lazy chunk inside the file, decoded only then (`forge inspect dist/index.html` lists it).
- Export writes `router-session.json` with snippets, labels, probabilities, timings, model sha256 and runtime versions; emails, phone numbers, URLs with credentials and API-key-like strings are redacted.
