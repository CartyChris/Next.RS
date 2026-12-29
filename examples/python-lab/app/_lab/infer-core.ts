// The router model on ONNX Runtime Web, set up exactly as in examples/ai-harness: wasm CPU path,
// one thread, no proxy worker, wasm and model bytes supplied by the caller (embedded in the page).
// Here the features come from preprocess.py, so this only runs the session. Shared with Node tests.
import type * as Ort from "onnxruntime-web/wasm";

export const ORT_VERSION = "1.31.1";
export type Classifier = { features: number; run(x: Float32Array): Promise<number[]>; release(): Promise<void> };

export async function createClassifier(ort: typeof Ort, wasmBinary: ArrayBuffer, modelBytes: Uint8Array, labels: number): Promise<Classifier> {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmBinary = wasmBinary;
  ort.env.logLevel = "error";
  const session = await ort.InferenceSession.create(modelBytes, { executionProviders: ["wasm"] });
  const meta = session.inputMetadata[0];
  const shape = meta && meta.isTensor ? meta.shape : [];
  const features = typeof shape[1] === "number" ? shape[1] : 0;
  if (features <= 0) throw new Error("the model does not declare a fixed feature count");
  return {
    features,
    async run(x) {
      if (x.length !== features) throw new Error(`expected ${features} features, got ${x.length}`);
      const out = await session.run({ x: new ort.Tensor("float32", x, [1, features]) });
      const t = out.probs;
      if (!t || t.type !== "float32") throw new Error("the model has no float32 'probs' output");
      const probs = Array.from(t.data, Number);
      t.dispose();
      if (probs.length !== labels) throw new Error(`the model returned ${probs.length} scores for ${labels} labels`);
      return probs;
    },
    release: () => session.release(),
  };
}
