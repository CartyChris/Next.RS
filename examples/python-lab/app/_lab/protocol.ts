// Messages between the page and the Python worker, validated once on receipt (each side parses
// what the other sends). Shared with the Node tests, which run it with type stripping.

export type PyFile = { path: string; text: string };
export type RunRequest = { type: "run"; id: number; code: string; files: PyFile[]; timeoutMs: number; maxOutputBytes: number };
export type CancelRequest = { type: "cancel"; id: number };
export type Request = RunRequest | CancelRequest;

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type PyError = { type: string; message: string; line: number | null };
export type Ready = { type: "ready"; interpreter: string; version: string; wasmBytes: number; wasmSha256: string; bootMs: number };
export type Output = { type: "stdout" | "stderr"; id: number; text: string };
export type Result = { type: "result"; id: number; ok: boolean; value: Json; error?: PyError; ms: number; outputBytes: number; truncated: boolean };
export type Fatal = { type: "fatal"; message: string };
export type WorkerMessage = Ready | Output | Result | Fatal;

export const LIMITS = { maxCodeBytes: 1 << 20, maxFiles: 64, maxFileBytes: 4 << 20, maxTimeoutMs: 120_000, maxOutputBytes: 1 << 20 };

type Fields = Record<string, unknown>;
const isObject = (v: unknown): v is Fields => typeof v === "object" && v !== null && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isInt = (v: unknown): v is number => Number.isInteger(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const PATH = /^\/lab\/[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;

function isFile(v: unknown): v is PyFile {
  return isObject(v) && isStr(v.path) && PATH.test(v.path) && !v.path.includes("..") && isStr(v.text) && v.text.length <= LIMITS.maxFileBytes;
}

export function isJson(v: unknown, depth = 0): v is Json {
  if (depth > 64) return false;
  if (v === null || typeof v === "boolean" || typeof v === "string") return true;
  if (typeof v === "number") return Number.isFinite(v);
  if (Array.isArray(v)) return v.every((x) => isJson(x, depth + 1));
  return isObject(v) && Object.values(v).every((x) => isJson(x, depth + 1));
}

/** Worker side: a run or cancel from the page, or null. Files must live under /lab/. */
export function parseRequest(data: unknown): Request | null {
  if (!isObject(data) || !isInt(data.id) || data.id < 0) return null;
  if (data.type === "cancel") return { type: "cancel", id: data.id };
  if (data.type !== "run" || !isStr(data.code) || data.code.length > LIMITS.maxCodeBytes) return null;
  if (!isInt(data.timeoutMs) || data.timeoutMs < 1 || data.timeoutMs > LIMITS.maxTimeoutMs) return null;
  if (!isInt(data.maxOutputBytes) || data.maxOutputBytes < 0 || data.maxOutputBytes > LIMITS.maxOutputBytes) return null;
  const files = data.files === undefined ? [] : data.files;
  if (!Array.isArray(files) || files.length > LIMITS.maxFiles || !files.every(isFile)) return null;
  return { type: "run", id: data.id, code: data.code, files, timeoutMs: data.timeoutMs, maxOutputBytes: data.maxOutputBytes };
}

function parseError(v: unknown): PyError | null {
  if (!isObject(v) || !isStr(v.type) || !isStr(v.message)) return null;
  if (v.line !== null && !(isInt(v.line) && v.line > 0)) return null;
  return { type: v.type, message: v.message, line: v.line };
}

/** Page side: a message from the worker, or null. */
export function parseWorkerMessage(data: unknown): WorkerMessage | null {
  if (!isObject(data)) return null;
  switch (data.type) {
    case "ready":
      if (isStr(data.interpreter) && isStr(data.version) && isNum(data.wasmBytes) && isStr(data.wasmSha256) && isNum(data.bootMs)) {
        return { type: "ready", interpreter: data.interpreter, version: data.version, wasmBytes: data.wasmBytes, wasmSha256: data.wasmSha256, bootMs: data.bootMs };
      }
      return null;
    case "stdout":
    case "stderr":
      return isInt(data.id) && isStr(data.text) ? { type: data.type, id: data.id, text: data.text } : null;
    case "result": {
      if (!isInt(data.id) || typeof data.ok !== "boolean" || !isJson(data.value) || !isNum(data.ms) || !isNum(data.outputBytes) || typeof data.truncated !== "boolean") return null;
      const base = { type: "result" as const, id: data.id, ok: data.ok, value: data.value, ms: data.ms, outputBytes: data.outputBytes, truncated: data.truncated };
      if (data.error === undefined) return data.ok ? base : null;
      const error = parseError(data.error);
      return error && !data.ok ? { ...base, error } : null;
    }
    case "fatal":
      return isStr(data.message) ? { type: "fatal", message: data.message } : null;
    default:
      return null;
  }
}

// The ONNX Runtime worker (infer.worker.ts): features in, probabilities out.
export type InferRequest = { type: "infer"; id: number; features: number[] };
export type InferReady = { type: "infer-ready"; ortVersion: string; modelSha256: string; modelBytes: number; wasmBytes: number; loadMs: number; features: number };
export type Probs = { type: "probs"; id: number; probs: number[]; ms: number };
export type InferFailure = { type: "infer-error"; id: number | null; message: string };
export type InferMessage = InferReady | Probs | InferFailure;

const isNumList = (v: unknown): v is number[] => Array.isArray(v) && v.every(isNum);

export function parseInferRequest(data: unknown): InferRequest | null {
  if (!isObject(data) || data.type !== "infer" || !isInt(data.id) || !isNumList(data.features) || data.features.length > 65_536) return null;
  return { type: "infer", id: data.id, features: data.features };
}

export function parseInferMessage(data: unknown): InferMessage | null {
  if (!isObject(data)) return null;
  if (data.type === "infer-ready" && isStr(data.ortVersion) && isStr(data.modelSha256) && isNum(data.modelBytes) && isNum(data.wasmBytes) && isNum(data.loadMs) && isInt(data.features)) {
    return { type: "infer-ready", ortVersion: data.ortVersion, modelSha256: data.modelSha256, modelBytes: data.modelBytes, wasmBytes: data.wasmBytes, loadMs: data.loadMs, features: data.features };
  }
  if (data.type === "probs" && isInt(data.id) && isNumList(data.probs) && isNum(data.ms)) return { type: "probs", id: data.id, probs: data.probs, ms: data.ms };
  if (data.type === "infer-error" && isStr(data.message) && (data.id === null || isInt(data.id))) return { type: "infer-error", id: data.id, message: data.message };
  return null;
}
