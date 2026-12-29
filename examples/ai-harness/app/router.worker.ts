// Runs the document router off the main thread. Everything it needs is embedded in the build:
// the ONNX Runtime Web wasm binary, the model and its preprocessing files.
import * as ort from "onnxruntime-web/wasm";
import { createRouter, ORT_VERSION, type Router } from "./_harness/router-core.js";
import { parseRequest, type WorkerMessage } from "./_harness/protocol";
import vocab from "../model/vocab.json";
import labels from "../model/labels.json";
import spec from "../model/preprocess.json";
import manifest from "../model/model-manifest.json";

const WASM_URL = new URL("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm", import.meta.url);
const MODEL_URL = new URL("../model/model.onnx", import.meta.url);

const post = (message: WorkerMessage) => postMessage(message);
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

async function bytes(url: URL, what: string): Promise<ArrayBuffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Could not read the embedded ${what} (HTTP ${res.status})`);
  return res.arrayBuffer();
}

async function sha256(data: ArrayBuffer): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", data));
  return Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join("");
}

async function load(): Promise<Router> {
  const start = performance.now();
  const [wasmBinary, model] = await Promise.all([bytes(WASM_URL, "ONNX Runtime wasm"), bytes(MODEL_URL, "model")]);
  const modelSha256 = await sha256(model);
  const want = manifest.artifacts["model.onnx"];
  if (modelSha256 !== want) throw new Error(`Embedded model sha256 ${modelSha256} does not match model-manifest.json (${want})`);
  const router = await createRouter(ort, { wasmBinary, modelBytes: new Uint8Array(model), vocab, labels, spec });
  post({
    type: "ready", loadMs: performance.now() - start, modelSha256, modelBytes: model.byteLength,
    wasmBytes: wasmBinary.byteLength, ortVersion: ORT_VERSION, labels: router.labels,
  });
  return router;
}

const ready = load();
ready.catch((e: unknown) => post({ type: "error", runId: null, message: errorText(e) }));

addEventListener("message", async (event: MessageEvent<unknown>) => {
  const request = parseRequest(event.data);
  if (!request) return;
  const { runId, snippets } = request;
  try {
    const router = await ready;
    const start = performance.now();
    for (let index = 0; index < snippets.length; index++) {
      const r = await router.classify(snippets[index]);
      post({ type: "result", runId, index, label: r.label, top: r.top, ms: r.ms });
    }
    post({ type: "done", runId, totalMs: performance.now() - start });
  } catch (e) {
    post({ type: "error", runId, message: errorText(e) });
  }
});
