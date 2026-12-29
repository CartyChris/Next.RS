// Node port of app/py.worker.ts for the restart tests: same py-core and protocol, same package
// loader and micropython.wasm, run in a worker_threads Worker instead of a browser Worker.
import { parentPort, workerData } from "node:worker_threads";
import { loadMicroPython } from "@micropython/micropython-webassembly-pyscript";
import { bootPython } from "../../app/_lab/py-core.ts";
import { parseRequest } from "../../app/_lab/protocol.ts";

const start = performance.now();
const ready = bootPython(loadMicroPython, workerData.wasmPath, "WASM, in Node");
ready.then(
  (py) => parentPort.postMessage({ type: "ready", interpreter: py.interpreter, version: py.version, wasmBytes: workerData.wasmBytes, wasmSha256: workerData.wasmSha256, bootMs: performance.now() - start }),
  (e) => parentPort.postMessage({ type: "fatal", message: String(e) }),
);
parentPort.on("message", async (data) => {
  const request = parseRequest(data);
  if (!request || request.type === "cancel") return;
  const py = await ready;
  parentPort.postMessage(py.run(request, (m) => parentPort.postMessage(m)));
});
