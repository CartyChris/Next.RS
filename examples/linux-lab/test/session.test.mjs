import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { gzipSync } from "node:zlib";
import { inflateKernel, LinuxSession, STOP_MS } from "../app/_linux/session.ts";

function fakeWorker() {
  const w = { sent: [], terminated: false, onmessage: null, onerror: null };
  w.postMessage = (m) => w.sent.push(m);
  w.terminate = () => { w.terminated = true; };
  w.reply = (data) => w.onmessage?.({ data });
  return w;
}
function events() {
  const seen = [];
  return { seen, progress: (s) => seen.push(["progress", s]), booted: (ms) => seen.push(["booted", ms]), output: (t) => seen.push(["output", t]), exited: (code, reason, forced) => seen.push(["exited", code, reason, forced]), error: (m) => seen.push(["error", m]) };
}

test("boot, console, exec and a clean stop", async () => {
  const w = fakeWorker();
  const ev = events();
  const s = new LinuxSession(ev, () => w);
  const kernel = new ArrayBuffer(4);
  s.boot(kernel, 256, null);
  assert.deepEqual(w.sent[0], { type: "boot", kernel, memoryMiB: 256, image: null });
  assert.throws(() => s.boot(kernel, 256, null), /already running/);
  w.reply({ type: "booted", ms: 300 });
  w.reply({ type: "output", text: "base ~ # " });
  w.reply({ type: "bogus" });
  s.input("ls\n");
  assert.deepEqual(w.sent[1], { type: "input", data: "ls\n" });
  const job = s.exec("uname -m");
  assert.deepEqual(w.sent[2], { type: "exec", id: 1, command: "uname -m", input: null, binary: false });
  w.reply({ type: "exec-result", id: 1, stdout: "aarch64\n", stderr: "", bytes: null, exitCode: 0 });
  assert.deepEqual(await job, { stdout: "aarch64\n", stderr: "", bytes: null, exitCode: 0 });
  const failing = s.exec("false");
  w.reply({ type: "exec-error", id: 2, message: "ENOENT" });
  await assert.rejects(failing, /ENOENT/);
  const stopping = s.stop();
  assert.deepEqual(w.sent.at(-1), { type: "stop" });
  w.reply({ type: "exited", code: 0, reason: "stopped by the page" });
  assert.deepEqual(await stopping, { forced: false });
  assert.ok(w.terminated && !s.running);
  assert.deepEqual(ev.seen, [["booted", 300], ["output", "base ~ # "], ["exited", 0, "stopped by the page", false]]);
});

test("a stop that gets no exit terminates the worker after 5 s", async () => {
  mock.timers.enable({ apis: ["setTimeout"] });
  try {
    const w = fakeWorker();
    const ev = events();
    const s = new LinuxSession(ev, () => w);
    s.boot(new ArrayBuffer(4), 256, null);
    const job = s.exec("sleep 100");
    const stopping = s.stop();
    mock.timers.tick(STOP_MS - 1);
    assert.equal(w.terminated, false);
    mock.timers.tick(1);
    assert.deepEqual(await stopping, { forced: true });
    assert.ok(w.terminated && !s.running);
    await assert.rejects(job, /the guest stopped/);
    assert.equal(STOP_MS, 5000);
    assert.deepEqual(ev.seen.at(-1), ["exited", null, "no exit within 5 s: worker terminated", true]);
    // A late exit from the dead worker changes nothing.
    w.reply({ type: "exited", code: 0, reason: "late" });
    assert.equal(ev.seen.filter((e) => e[0] === "exited").length, 1);
  } finally {
    mock.timers.reset();
  }
});

test("a failed boot frees the session for another try; later errors only report", () => {
  const used = [fakeWorker(), fakeWorker()];
  const queue = [...used];
  const ev = events();
  const s = new LinuxSession(ev, () => queue.shift());
  s.boot(new ArrayBuffer(4), 256, null);
  used[0].reply({ type: "error", message: "this engine cannot run the guest: no JSPI" });
  assert.ok(used[0].terminated && !s.running);
  assert.deepEqual(ev.seen, [["error", "this engine cannot run the guest: no JSPI"], ["exited", null, "this engine cannot run the guest: no JSPI", false]]);
  s.boot(new ArrayBuffer(4), 256, null);
  assert.ok(s.running);
  assert.equal(used[1].sent[0].type, "boot");
  used[1].reply({ type: "booted", ms: 1 });
  used[1].reply({ type: "error", message: "worker: malformed message" });
  assert.ok(s.running && !used[1].terminated, "an error after boot leaves the guest running");
});

test("the kernel payload inflates from a gzip data URL and must be wasm", async () => {
  const wasm = Uint8Array.from([0, 97, 115, 109, 1, 0, 0, 0, 9, 9]);
  const url = `data:application/octet-stream;base64,${gzipSync(wasm).toString("base64")}`;
  assert.deepEqual(new Uint8Array(await inflateKernel(url)), wasm);
  const text = `data:application/octet-stream;base64,${gzipSync(Buffer.from("not wasm")).toString("base64")}`;
  await assert.rejects(inflateKernel(text), /not a WebAssembly module/);
});
