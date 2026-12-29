// Copied from examples/ai-harness/app/_harness/preprocess.js: the JavaScript reference that
// preprocess.py must match.
// Shared by the worker (bundled by forge) and the Node tests. Must match model/preprocess.json
// and tools/train.py exactly: ASCII-only lowercasing, [a-z0-9]+ tokens, L2-normalised counts.

const TOKEN = /[a-z0-9]+/g;
const UPPER = /[A-Z]/g;

/** @param {string} text */
export function tokenize(text) {
  return text.replace(UPPER, (c) => String.fromCharCode(c.charCodeAt(0) + 32)).match(TOKEN) ?? [];
}

/** @param {Record<string, number> | Map<string, number>} vocab */
export function vocabMap(vocab) {
  if (vocab instanceof Map) return vocab;
  if (vocab === null || typeof vocab !== "object" || Array.isArray(vocab)) throw new Error("vocab.json must be an object of token → index");
  const map = new Map();
  for (const [token, i] of Object.entries(vocab)) {
    if (!Number.isInteger(i) || i < 0) throw new Error(`vocab.json: bad index for "${token}"`);
    map.set(token, i);
  }
  return map;
}

/** @param {string} text @param {Record<string, number> | Map<string, number>} vocab */
export function vectorize(text, vocab) {
  const map = vocabMap(vocab);
  let size = 0;
  for (const i of map.values()) size = Math.max(size, i + 1);
  const counts = new Float64Array(size);
  for (const token of tokenize(text)) {
    const i = map.get(token);
    if (i !== undefined) counts[i] += 1;
  }
  let sum = 0;
  for (let i = 0; i < size; i++) sum += counts[i] * counts[i];
  const norm = Math.sqrt(sum);
  const x = new Float32Array(size);
  for (let i = 0; i < size; i++) x[i] = norm > 0 ? counts[i] / norm : 0;
  return x;
}

const EXPECTED = { version: 1, lowercase: "ascii", token_regex: "[a-z0-9]+", normalisation: "l2", dtype: "float32" };

/** Throws unless `spec` describes exactly the preprocessing implemented here. */
export function validateSpec(spec) {
  if (spec === null || typeof spec !== "object") throw new Error("Unsupported preprocess.json: not an object");
  for (const [key, want] of Object.entries(EXPECTED)) {
    if (spec[key] !== want) throw new Error(`Unsupported preprocess.json: ${key} must be ${JSON.stringify(want)}, got ${JSON.stringify(spec[key])}`);
  }
  return spec;
}

/** Paragraphs: blank-line separated, trimmed, empty ones dropped. */
export function splitSnippets(text) {
  return text.replace(/\r\n?/g, "\n").split(/\n\s*\n/).map((s) => s.trim()).filter(Boolean);
}
