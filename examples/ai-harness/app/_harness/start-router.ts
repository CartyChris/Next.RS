// The router worker bundles ONNX Runtime Web's wasm and the model (megabytes). The page imports
// this module on the first Route, so a single-html build keeps all of it in a lazy chunk that is
// only decoded then.
export function startRouter(): Worker {
  return new Worker(new URL("../router.worker.ts", import.meta.url), { type: "module" });
}
