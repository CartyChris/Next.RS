import { shared } from "./shared.js";
globalThis.__heavyLoaded = true;
export function run() { return shared + " HEAVY_MARKER"; }
