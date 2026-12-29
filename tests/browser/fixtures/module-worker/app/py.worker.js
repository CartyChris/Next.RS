// Needs a module worker: a static import, top-level await, and import() of its own code.
import { tag } from "./shared.js";
const violations = [];
self.addEventListener?.("securitypolicyviolation", (e) => violations.push(`${e.violatedDirective} ${e.blockedURI}`));
const boot = await Promise.resolve("booted");
self.onmessage = async (e) => {
  const heavyBefore = globalThis.WORKER_HEAVY_LOADED ?? 0;
  const heavy = await import("./heavy.js");
  self.postMessage({ boot, doc: typeof document, heavyBefore, heavyAfter: globalThis.WORKER_HEAVY_LOADED ?? 0, out: heavy.run(e.data), tag: tag("worker"), violations });
};
