// The page's handle on one Linux worker: boot, console input, commands over vsock (exec), and a
// stop that is forced (worker.terminate) when the guest has not exited within STOP_MS.
import { parseFromWorker, type FromWorker, type ToWorker } from "./protocol.ts";

export const STOP_MS = 5000;

export interface WorkerLike {
  postMessage(m: ToWorker): void;
  terminate(): void;
  onmessage: ((e: MessageEvent<unknown>) => void) | null;
  onerror: ((e: ErrorEvent) => void) | null;
}

export interface SessionEvents {
  progress(stage: string): void;
  booted(ms: number): void;
  output(text: string): void;
  exited(code: number | null, reason: string, forced: boolean): void;
  error(message: string): void;
}

export interface ExecResult {
  stdout: string;
  stderr: string;
  bytes: Uint8Array | null;
  exitCode: number | null;
}

type Pending = { resolve(r: ExecResult): void; reject(e: Error): void };

const startWorker = (): WorkerLike => new Worker(new URL("../linux.worker.ts", import.meta.url), { type: "module" });

export class LinuxSession {
  #worker: WorkerLike | null = null;
  #pending = new Map<number, Pending>();
  #nextId = 1;
  #exited: (() => void) | null = null;
  #booted = false;
  readonly #events: SessionEvents;
  readonly #start: () => WorkerLike;

  constructor(events: SessionEvents, start: () => WorkerLike = startWorker) {
    this.#events = events;
    this.#start = start;
  }

  get running(): boolean {
    return this.#worker !== null;
  }

  boot(kernel: ArrayBuffer, memoryMiB: number, image: Blob | null): void {
    if (this.#worker) throw new Error("already running");
    const w = this.#start();
    this.#worker = w;
    this.#booted = false;
    w.onmessage = (e) => {
      const msg = parseFromWorker(e.data);
      if (msg) this.#receive(msg);
    };
    w.onerror = (e) => {
      this.#events.error(`worker: ${e.message || "failed to start"}`);
      this.#end(null, "worker error", true);
    };
    w.postMessage({ type: "boot", kernel, memoryMiB, image });
  }

  input(data: string): void {
    this.#worker?.postMessage({ type: "input", data });
  }

  exec(command: string, opts: { input?: Uint8Array; binary?: boolean; signal?: AbortSignal } = {}): Promise<ExecResult> {
    const w = this.#worker;
    if (!w) return Promise.reject(new Error("no guest is running"));
    const id = this.#nextId++;
    return new Promise<ExecResult>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      opts.signal?.addEventListener("abort", () => {
        if (this.#pending.delete(id)) reject(new Error("aborted"));
      });
      w.postMessage({ type: "exec", id, command, input: opts.input ?? null, binary: opts.binary ?? false });
    });
  }

  /** Resolves with `forced: true` when the worker had to be terminated after STOP_MS. */
  stop(): Promise<{ forced: boolean }> {
    const w = this.#worker;
    if (!w) return Promise.resolve({ forced: false });
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.#exited = null;
        this.#end(null, `no exit within ${STOP_MS / 1000} s: worker terminated`, true);
        resolve({ forced: true });
      }, STOP_MS);
      this.#exited = () => { clearTimeout(timer); resolve({ forced: false }); };
      w.postMessage({ type: "stop" });
    });
  }

  #receive(msg: FromWorker) {
    switch (msg.type) {
      case "progress": return this.#events.progress(msg.stage);
      case "booted":
        this.#booted = true;
        return this.#events.booted(msg.ms);
      case "output": return this.#events.output(msg.text);
      case "error":
        this.#events.error(msg.message);
        // A failed boot leaves an idle worker; drop it so Boot can start again.
        if (!this.#booted) this.#end(null, msg.message, false);
        return;
      case "exited": return this.#end(msg.code, msg.reason, false);
      case "exec-result":
      case "exec-error": {
        const job = this.#pending.get(msg.id);
        if (!job) return;
        this.#pending.delete(msg.id);
        if (msg.type === "exec-error") job.reject(new Error(msg.message));
        else job.resolve({ stdout: msg.stdout, stderr: msg.stderr, bytes: msg.bytes, exitCode: msg.exitCode });
      }
    }
  }

  #end(code: number | null, reason: string, forced: boolean) {
    const w = this.#worker;
    if (!w) return;
    this.#worker = null;
    w.terminate();
    for (const job of this.#pending.values()) job.reject(new Error("the guest stopped"));
    this.#pending.clear();
    this.#events.exited(code, reason, forced);
    const done = this.#exited;
    this.#exited = null;
    done?.();
  }
}

/** The kernel bundle from its gzip data (a data: URL in the single HTML, a hashed asset otherwise). */
export async function inflateKernel(url: URL | string): Promise<ArrayBuffer> {
  const res = await fetch(url);
  if (!res.ok || !res.body) throw new Error(`kernel payload: ${res.status}`);
  const bytes = await new Response(res.body.pipeThrough(new DecompressionStream("gzip"))).arrayBuffer();
  const head = new Uint8Array(bytes, 0, Math.min(4, bytes.byteLength));
  if (head.join() !== "0,97,115,109") throw new Error("kernel payload is not a WebAssembly module");
  return bytes;
}
