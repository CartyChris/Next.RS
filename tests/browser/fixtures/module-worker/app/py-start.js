import { tag } from "./shared.js";

export function run(message) {
  const w = new Worker(new URL("./py.worker.js", import.meta.url), { type: "module" });
  return new Promise((resolve, reject) => {
    w.onmessage = (e) => { resolve({ ...e.data, page: tag("page") }); w.terminate(); };
    w.onerror = (e) => reject(new Error(e.message || "worker error"));
    w.postMessage(message);
  });
}
