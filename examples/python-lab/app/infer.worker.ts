// ONNX Runtime Web for the router model, as in examples/ai-harness: single-thread wasm from bytes
// embedded in the build, the model checked against model-manifest.json before use.
import * as ort from "onnxruntime-web/wasm";
import { createClassifier, ORT_VERSION, type Classifier } from "./_lab/infer-core.ts";
import { parseInferRequest, type InferMessage } from "./_lab/protocol.ts";
import labels from "../model/labels.json";
import manifest from "../model/model-manifest.json";

const WASM_URL = new URL("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm", import.meta.url);
const MODEL_URL = new URL("../model/model.onnx", import.meta.url);

const post = (message: InferMessage) => postMessage(message);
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

async function load(): Promise<Classifier> {
  const start = performance.now();
  const [wasm, model] = await Promise.all([bytes(WASM_URL, "ONNX Runtime wasm"), bytes(MODEL_URL, "model")]);
  const modelSha256 = await sha256(model);
  if (modelSha256 !== manifest.artifacts["model.onnx"]) throw new Error(`Embedded model sha256 ${modelSha256} does not match model-manifest.json`);
  const classifier = await createClassifier(ort, wasm, new Uint8Array(model), labels.length);
  post({ type: "infer-ready", ortVersion: ORT_VERSION, modelSha256, modelBytes: model.byteLength, wasmBytes: wasm.byteLength, loadMs: performance.now() - start, features: classifier.features });
  return classifier;
}

const ready = load();
ready.catch((e: unknown) => post({ type: "infer-error", id: null, message: errorText(e) }));

addEventListener("message", async (event: MessageEvent<unknown>) => {
  const request = parseInferRequest(event.data);
  if (!request) return;
  try {
    const classifier = await ready;
    const start = performance.now();
    const probs = await classifier.run(Float32Array.from(request.features));
    post({ type: "probs", id: request.id, probs, ms: performance.now() - start });
  } catch (e) {
    post({ type: "infer-error", id: request.id, message: errorText(e) });
  }
});
