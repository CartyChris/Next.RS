// Shared by the boot tests: whether this Node has standard JSPI, and the network trap.
import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { createHash } from "node:crypto";

const [major, minor] = process.versions.node.split(".").map(Number);
export const jspi = major > 24 || (major === 24 && minor >= 20);
export const needsNode24 = jspi ? false : `needs Node >= 24.20 for JSPI (this is ${process.version}); run the suite with a Node 24 binary: <node24> --test test/*.test.mjs`;

/** Replaces fetch and WebSocket with traps that record any attempt. */
export function blockNetwork() {
  const attempts = [];
  globalThis.fetch = async (input) => { attempts.push(`fetch ${String(input?.url ?? input)}`); throw new Error("network blocked by the test"); };
  globalThis.WebSocket = class { constructor(u) { attempts.push(`WebSocket ${u}`); throw new Error("network blocked by the test"); } };
  return attempts;
}

export const lock = () => JSON.parse(readFileSync(new URL("../linux.lock.json", import.meta.url), "utf8"));
export const sha256 = (b) => createHash("sha256").update(b).digest("hex");
export const gunzip = (b) => gunzipSync(b);
export const stripAnsi = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");

/** Resolves when `get()` matches `re`, polling every 20 ms. */
export function waitFor(get, re, ms) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const m = stripAnsi(get()).match(re);
      if (m) { clearInterval(iv); resolve(m); } else if (Date.now() - t0 > ms) { clearInterval(iv); reject(new Error(`timeout waiting for ${re}; last output: ${stripAnsi(get()).slice(-400)}`)); }
    }, 20);
  });
}
