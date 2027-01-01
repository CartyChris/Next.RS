globalThis.WORKER_HEAVY_LOADED = (globalThis.WORKER_HEAVY_LOADED ?? 0) + 1;
export function run(x) { return "HEAVY_MARKER:" + x; }
