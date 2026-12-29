// Messages between the page and router.worker.ts, validated on receipt.

export type Scored = { label: string; p: number };
export type RouteRequest = { type: "route"; runId: number; snippets: string[] };
export type Ready = { type: "ready"; loadMs: number; modelSha256: string; modelBytes: number; wasmBytes: number; ortVersion: string; labels: string[] };
export type Result = { type: "result"; runId: number; index: number; label: string; top: Scored[]; ms: number };
export type Done = { type: "done"; runId: number; totalMs: number };
export type Failure = { type: "error"; runId: number | null; message: string };
export type WorkerMessage = Ready | Result | Done | Failure;

type Fields = Record<string, unknown>;
const isObject = (v: unknown): v is Fields => typeof v === "object" && v !== null;
const isNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === "string";
const isScored = (v: unknown): v is Scored => isObject(v) && isStr(v.label) && isNum(v.p);

export function parseRequest(data: unknown): RouteRequest | null {
  if (!isObject(data) || data.type !== "route" || !isNum(data.runId) || !Array.isArray(data.snippets)) return null;
  const snippets = data.snippets;
  if (!snippets.every(isStr)) return null;
  return { type: "route", runId: data.runId, snippets };
}

export function parseWorkerMessage(data: unknown): WorkerMessage | null {
  if (!isObject(data)) return null;
  switch (data.type) {
    case "ready":
      if (isNum(data.loadMs) && isStr(data.modelSha256) && isNum(data.modelBytes) && isNum(data.wasmBytes) && isStr(data.ortVersion) && Array.isArray(data.labels) && data.labels.every(isStr)) {
        return { type: "ready", loadMs: data.loadMs, modelSha256: data.modelSha256, modelBytes: data.modelBytes, wasmBytes: data.wasmBytes, ortVersion: data.ortVersion, labels: data.labels };
      }
      return null;
    case "result":
      if (isNum(data.runId) && isNum(data.index) && isStr(data.label) && Array.isArray(data.top) && data.top.every(isScored) && isNum(data.ms)) {
        return { type: "result", runId: data.runId, index: data.index, label: data.label, top: data.top, ms: data.ms };
      }
      return null;
    case "done":
      return isNum(data.runId) && isNum(data.totalMs) ? { type: "done", runId: data.runId, totalMs: data.totalMs } : null;
    case "error":
      if (isStr(data.message) && (data.runId === null || isNum(data.runId))) return { type: "error", runId: data.runId, message: data.message };
      return null;
    default:
      return null;
  }
}
