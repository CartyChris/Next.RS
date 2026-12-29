// Messages between the page and linux.worker.ts. Each side checks what it receives once, here.

export type ToWorker =
  | { type: "boot"; kernel: ArrayBuffer; memoryMiB: number; image: Blob | null }
  | { type: "input"; data: string }
  | { type: "exec"; id: number; command: string; input: Uint8Array | null; binary: boolean }
  | { type: "stop" };

export type FromWorker =
  | { type: "progress"; stage: string }
  | { type: "booted"; ms: number }
  | { type: "output"; text: string }
  | { type: "exec-result"; id: number; stdout: string; stderr: string; bytes: Uint8Array | null; exitCode: number | null }
  | { type: "exec-error"; id: number; message: string }
  | { type: "exited"; code: number | null; reason: string }
  | { type: "error"; message: string };

const isObject = (v: unknown): v is object => typeof v === "object" && v !== null;
const get = (v: object, k: string): unknown => Reflect.get(v, k);
const str = (v: object, k: string): string | null => { const x = get(v, k); return typeof x === "string" ? x : null; };
const num = (v: object, k: string): number | null => { const x = get(v, k); return typeof x === "number" && Number.isFinite(x) ? x : null; };
const codeOrNull = (v: object, k: string): number | null | undefined => {
  const x = get(v, k);
  return x === null ? null : typeof x === "number" && Number.isInteger(x) ? x : undefined;
};
const bytesOrNull = (v: object, k: string): Uint8Array | null | undefined => {
  const x = get(v, k);
  return x === null ? null : x instanceof Uint8Array ? x : undefined;
};

export function parseToWorker(v: unknown): ToWorker | null {
  if (!isObject(v)) return null;
  switch (get(v, "type")) {
    case "boot": {
      const kernel = get(v, "kernel");
      const memoryMiB = num(v, "memoryMiB");
      const image = get(v, "image");
      if (!(kernel instanceof ArrayBuffer) || memoryMiB === null || memoryMiB < 64 || memoryMiB > 4096) return null;
      if (image !== null && !(image instanceof Blob)) return null;
      return { type: "boot", kernel, memoryMiB, image };
    }
    case "input": {
      const data = str(v, "data");
      return data === null ? null : { type: "input", data };
    }
    case "exec": {
      const id = num(v, "id");
      const command = str(v, "command");
      const input = bytesOrNull(v, "input");
      const binary = get(v, "binary");
      if (id === null || command === null || input === undefined || typeof binary !== "boolean") return null;
      return { type: "exec", id, command, input, binary };
    }
    case "stop":
      return { type: "stop" };
    default:
      return null;
  }
}

export function parseFromWorker(v: unknown): FromWorker | null {
  if (!isObject(v)) return null;
  switch (get(v, "type")) {
    case "progress": {
      const stage = str(v, "stage");
      return stage === null ? null : { type: "progress", stage };
    }
    case "booted": {
      const ms = num(v, "ms");
      return ms === null ? null : { type: "booted", ms };
    }
    case "output": {
      const text = str(v, "text");
      return text === null ? null : { type: "output", text };
    }
    case "exec-result": {
      const id = num(v, "id");
      const stdout = str(v, "stdout");
      const stderr = str(v, "stderr");
      const bytes = bytesOrNull(v, "bytes");
      const exitCode = codeOrNull(v, "exitCode");
      if (id === null || stdout === null || stderr === null || bytes === undefined || exitCode === undefined) return null;
      return { type: "exec-result", id, stdout, stderr, bytes, exitCode };
    }
    case "exec-error": {
      const id = num(v, "id");
      const message = str(v, "message");
      return id === null || message === null ? null : { type: "exec-error", id, message };
    }
    case "exited": {
      const code = codeOrNull(v, "code");
      const reason = str(v, "reason");
      return code === undefined || reason === null ? null : { type: "exited", code, reason };
    }
    case "error": {
      const message = str(v, "message");
      return message === null ? null : { type: "error", message };
    }
    default:
      return null;
  }
}

/** One shell word: single-quoted, with embedded quotes closed and escaped. */
export const shellQuote = (s: string): string => `'${s.replaceAll("'", "'\\''")}'`;

/** A guest file name for an imported file: letters, digits, `.`, `_`, `-`; no leading dot. */
export function guestFileName(name: string): string | null {
  const base = name.split(/[\\/]/).pop() ?? "";
  const safe = base.replace(/[^A-Za-z0-9._-]/g, "_").slice(0, 64);
  return /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(safe) ? safe : null;
}

/** An absolute guest path to export: no `..` segments, no NUL or newline. */
export function guestPath(path: string): string | null {
  if (!path.startsWith("/") || path.length > 256 || /[\0\n\r]/.test(path)) return null;
  return path.split("/").some((seg) => seg === "..") ? null : path;
}
