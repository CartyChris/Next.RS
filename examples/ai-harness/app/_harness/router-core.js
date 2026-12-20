// The document router on ONNX Runtime Web: wasm CPU path, one thread, no proxy worker, wasm and
// model bytes supplied by the caller (embedded in the single HTML file). Shared by the worker
// and test/parity.test.mjs, which runs it on the real runtime in Node.
import { validateSpec, vectorize, vocabMap } from "./preprocess.js";

export const ORT_VERSION = "1.31.1";

function message(error) {
  if (error instanceof Error) return error.message;
  return typeof error === "string" ? error : "unknown error";
}

/** Single-threaded wasm CPU path with the given wasm bytes; never fetches anything itself. */
export function configureOrt(ort, wasmBinary) {
  ort.env.wasm.numThreads = 1;
  ort.env.wasm.proxy = false;
  ort.env.wasm.wasmBinary = wasmBinary;
  ort.env.logLevel = "error";
}

export async function createRouter(ort, { wasmBinary, modelBytes, vocab, labels, spec }) {
  validateSpec(spec);
  const map = vocabMap(vocab);
  if (!Array.isArray(labels) || labels.length === 0 || !labels.every((l) => typeof l === "string")) {
    throw new Error("labels.json must be a non-empty array of strings");
  }
  configureOrt(ort, wasmBinary);
  let session;
  try {
    session = await ort.InferenceSession.create(modelBytes, { executionProviders: ["wasm"] });
  } catch (error) {
    throw new Error(`Could not load the router model (${modelBytes.byteLength} bytes): ${message(error)}`);
  }
  const features = vectorize("", map).length;
  const shape = session.inputMetadata?.[0]?.shape;
  const expected = Array.isArray(shape) ? shape[1] : undefined;
  if (typeof expected === "number" && expected !== features) {
    await session.release();
    throw new Error(`The router model expects ${expected} features but vocab.json has ${features}`);
  }

  async function classify(text) {
    const start = performance.now();
    const x = new ort.Tensor("float32", vectorize(text, map), [1, features]);
    const out = await session.run({ x });
    const probs = Array.from(out.probs.data);
    out.probs.dispose?.();
    if (probs.length !== labels.length) throw new Error(`The router model returned ${probs.length} scores for ${labels.length} labels`);
    const top = probs.map((p, i) => ({ label: labels[i], p })).sort((a, b) => b.p - a.p);
    return { label: top[0].label, probs, top, ms: performance.now() - start };
  }

  return { classify, features, labels, release: () => session.release() };
}
