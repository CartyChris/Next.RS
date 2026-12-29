// Runs the Linux guest off the page's thread. The page starts this worker only when Boot is
// pressed, and terminates it if a stop does not finish within 5 s.
import * as sdk from "./_vendor/unkernel/web.mjs";
import { createKernelHost } from "./_linux/kernel-host.ts";
import { parseToWorker, type FromWorker } from "./_linux/protocol.ts";

const scope: { postMessage(m: FromWorker): void; onmessage: ((e: MessageEvent<unknown>) => void) | null } = self;
const handle = createKernelHost(sdk, (m) => scope.postMessage(m));
scope.onmessage = (event) => {
  const msg = parseToWorker(event.data);
  if (!msg) {
    scope.postMessage({ type: "error", message: "worker: malformed message" });
    return;
  }
  void handle(msg);
};
