// The guest side of linux.worker.ts: one unkernel kernel at a time, driven by ToWorker messages.
// Kept apart from the worker's globals so Node tests can run it on the real SDK.
import type { CreateKernelOptions, KernelInstance, SupportReport } from "unkernel/web";
import { blobDevice } from "./blockdev.ts";
import type { FromWorker, ToWorker } from "./protocol.ts";

export interface Sdk {
  checkSupport(): Promise<SupportReport>;
  createKernel(opts: CreateKernelOptions & { worker?: false }): Promise<KernelInstance>;
}

// The base shell asks for the cursor position (ESC[6n) at every prompt; answer like a terminal.
const CURSOR_QUERY = "\x1b[6n";
const CURSOR_REPLY = "\x1b[1;1R";

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function createKernelHost(sdk: Sdk, post: (m: FromWorker) => void) {
  let kernel: KernelInstance | null = null;
  let starting = false;

  async function boot(msg: Extract<ToWorker, { type: "boot" }>) {
    if (kernel || starting) return post({ type: "error", message: "a guest is already running" });
    starting = true;
    try {
      const support = await sdk.checkSupport();
      if (!support.ok) return post({ type: "error", message: `this engine cannot run the guest: ${support.problems.join("; ")}` });
      post({ type: "progress", stage: "starting the kernel" });
      const t0 = performance.now();
      // No `net`: the guest has no network device. One CPU, no GL/Vulkan/sound.
      const k = await sdk.createKernel({
        kernel: new Uint8Array(msg.kernel),
        cpus: 1,
        memoryMiB: msg.memoryMiB,
        worker: false,
        ...(msg.image ? { distro: blobDevice(msg.image) } : {}),
      });
      kernel = k;
      const decoder = new TextDecoder();
      k.onOutput((bytes: Uint8Array) => {
        const text = decoder.decode(bytes, { stream: true });
        if (text.includes(CURSOR_QUERY)) k.write(CURSOR_REPLY);
        post({ type: "output", text });
      });
      void k.exited.then(
        (r) => { kernel = null; post({ type: "exited", code: r.code, reason: r.reason }); },
        (e: unknown) => { kernel = null; post({ type: "exited", code: null, reason: message(e) }); },
      );
      post({ type: "booted", ms: Math.round(performance.now() - t0) });
    } catch (e) {
      post({ type: "error", message: `boot failed: ${message(e)}` });
    } finally {
      starting = false;
    }
  }

  async function exec(msg: Extract<ToWorker, { type: "exec" }>) {
    const k = kernel;
    if (!k) return post({ type: "exec-error", id: msg.id, message: "no guest is running" });
    try {
      const input = msg.input ?? undefined;
      if (msg.binary) {
        const r = await k.exec("/bin/sh", ["-c", msg.command], { input, encoding: "buffer" });
        post({ type: "exec-result", id: msg.id, stdout: "", stderr: new TextDecoder().decode(r.stderr), bytes: r.stdout, exitCode: r.exitCode });
      } else {
        const r = await k.exec("/bin/sh", ["-c", msg.command], { input });
        post({ type: "exec-result", id: msg.id, stdout: r.stdout, stderr: r.stderr, bytes: null, exitCode: r.exitCode });
      }
    } catch (e) {
      post({ type: "exec-error", id: msg.id, message: message(e) });
    }
  }

  return function handle(msg: ToWorker): Promise<void> | void {
    switch (msg.type) {
      case "boot":
        return boot(msg);
      case "input":
        kernel?.write(msg.data);
        return;
      case "exec":
        return exec(msg);
      case "stop":
        if (kernel) kernel.stop({ reason: "stopped by the page" });
        else post({ type: "exited", code: null, reason: "not running" });
        return;
    }
  };
}
