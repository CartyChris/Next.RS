// Page-side owner of the Python worker. MicroPython has no cooperative interrupt in this build,
// so a timeout or cancel terminates the worker and starts a fresh one (restart first, so no queued
// run reaches the dying worker); the run reports "Interrupted". Runs go one at a time. Generic over the worker so Node tests drive the same code
// with worker_threads.
import { parseWorkerMessage, type Output, type PyFile, type Ready, type Request, type Result } from "./protocol.ts";

export type Port = { postMessage(message: Request): void; terminate(): void };
export type Spawn = (onMessage: (data: unknown) => void, onError: (message: string) => void) => Port;
export type Hooks = { onReady?(ready: Ready): void; onRestart?(reason: string): void; onFatal?(message: string): void };
export type RunOptions = { files?: PyFile[]; timeoutMs?: number; maxOutputBytes?: number; onOutput?(output: Output): void };
export type Host = {
  run(code: string, options?: RunOptions): { id: number; result: Promise<Result> };
  cancel(id: number): void;
  ready(): Promise<Ready>;
  readonly restarts: number;
  dispose(): void;
};

type Job = { request: Extract<Request, { type: "run" }>; resolve(r: Result): void; onOutput?(o: Output): void; started: number; timer?: ReturnType<typeof setTimeout> };

export function createHost(spawn: Spawn, hooks: Hooks = {}): Host {
  let port: Port;
  let info: Ready | null = null;
  let waiting: { resolve(r: Ready): void; reject(e: Error): void }[] = [];
  let current: Job | null = null;
  let queue: Job[] = [];
  let nextId = 1;
  let restarts = 0;
  let disposed = false;

  const interrupted = (job: Job, why: string): Result => ({
    type: "result", id: job.request.id, ok: false, value: null, ms: job.started ? performance.now() - job.started : 0, outputBytes: 0, truncated: false,
    error: { type: "Interrupted", message: `interrupted: ${why}`, line: null },
  });

  function start() {
    info = null;
    port = spawn(receive, crashed);
  }

  function restart(reason: string) {
    port.terminate();
    restarts++;
    hooks.onRestart?.(reason);
    start();
  }

  function finish(job: Job, result: Result) {
    clearTimeout(job.timer);
    if (current === job) current = null;
    job.resolve(result);
    pump();
  }

  function pump() {
    if (disposed || current || !info) return;
    const job = queue.shift();
    if (!job) return;
    current = job;
    job.started = performance.now();
    job.timer = setTimeout(() => { if (current === job) { restart("timeout"); finish(job, interrupted(job, `timed out after ${job.request.timeoutMs} ms`)); } }, job.request.timeoutMs);
    port.postMessage(job.request);
  }

  function receive(data: unknown) {
    const msg = parseWorkerMessage(data);
    if (!msg) return;
    if (msg.type === "ready") {
      info = msg;
      hooks.onReady?.(msg);
      for (const w of waiting) w.resolve(msg);
      waiting = [];
      pump();
    } else if (msg.type === "fatal") {
      crashed(msg.message);
    } else if (current && msg.id === current.request.id) {
      if (msg.type === "result") finish(current, msg);
      else current.onOutput?.(msg);
    }
  }

  function crashed(message: string) {
    if (!info) {
      hooks.onFatal?.(message);
      for (const w of waiting) w.reject(new Error(message));
      waiting = [];
      return;
    }
    const job = current;
    restart("crash");
    if (job) finish(job, { ...interrupted(job, "the Python worker crashed"), error: { type: "WorkerError", message, line: null } });
  }

  start();

  return {
    run(code, options = {}) {
      const id = nextId++;
      const request = { type: "run" as const, id, code, files: options.files ?? [], timeoutMs: options.timeoutMs ?? 10_000, maxOutputBytes: options.maxOutputBytes ?? 64 * 1024 };
      const result = new Promise<Result>((resolve) => { queue.push({ request, resolve, onOutput: options.onOutput, started: 0 }); });
      pump();
      return { id, result };
    },
    cancel(id) {
      if (current && current.request.id === id) {
        const job = current;
        restart("cancel");
        finish(job, interrupted(job, "cancelled"));
        return;
      }
      const job = queue.find((j) => j.request.id === id);
      if (job) { queue = queue.filter((j) => j !== job); job.resolve(interrupted(job, "cancelled before it started")); }
    },
    ready() {
      return info ? Promise.resolve(info) : new Promise((resolve, reject) => { waiting.push({ resolve, reject }); });
    },
    get restarts() { return restarts; },
    dispose() {
      disposed = true;
      port.terminate();
      for (const job of [current, ...queue]) if (job) job.resolve(interrupted(job, "disposed"));
      current = null;
      queue = [];
    },
  };
}
