import { test } from "node:test";
import assert from "node:assert/strict";
import { guestFileName, guestPath, parseFromWorker, parseToWorker, shellQuote } from "../app/_linux/protocol.ts";

test("page -> worker messages are checked at the boundary", () => {
  const kernel = new ArrayBuffer(8);
  assert.deepEqual(parseToWorker({ type: "boot", kernel, memoryMiB: 256, image: null }), { type: "boot", kernel, memoryMiB: 256, image: null });
  const image = new Blob(["x"]);
  assert.equal(parseToWorker({ type: "boot", kernel, memoryMiB: 512, image })?.type, "boot");
  for (const bad of [
    { type: "boot", kernel: new Uint8Array(8), memoryMiB: 256, image: null },
    { type: "boot", kernel, memoryMiB: 32, image: null },
    { type: "boot", kernel, memoryMiB: 8192, image: null },
    { type: "boot", kernel, memoryMiB: 256, image: "alpine.erofs" },
    { type: "input" },
    { type: "exec", id: 1, command: "ls", input: "text", binary: false },
    { type: "exec", id: 1, command: "ls", input: null },
    { type: "nope" },
    null,
    "stop",
  ]) assert.equal(parseToWorker(bad), null, JSON.stringify(bad));
  assert.deepEqual(parseToWorker({ type: "exec", id: 3, command: "cat", input: new Uint8Array([1]), binary: true }),
    { type: "exec", id: 3, command: "cat", input: new Uint8Array([1]), binary: true });
  assert.deepEqual(parseToWorker({ type: "stop", extra: 1 }), { type: "stop" });
});

test("worker -> page messages are checked at the boundary", () => {
  assert.deepEqual(parseFromWorker({ type: "booted", ms: 12 }), { type: "booted", ms: 12 });
  assert.deepEqual(parseFromWorker({ type: "exited", code: null, reason: "halt" }), { type: "exited", code: null, reason: "halt" });
  assert.deepEqual(parseFromWorker({ type: "exec-result", id: 1, stdout: "a", stderr: "", bytes: null, exitCode: 0 }),
    { type: "exec-result", id: 1, stdout: "a", stderr: "", bytes: null, exitCode: 0 });
  for (const bad of [
    { type: "exited", code: 1.5, reason: "x" },
    { type: "exec-result", id: 1, stdout: "a", stderr: "", bytes: [1], exitCode: 0 },
    { type: "output", text: 3 },
    { type: "booted", ms: Number.NaN },
    {},
  ]) assert.equal(parseFromWorker(bad), null, JSON.stringify(bad));
});

test("shell words, imported file names and export paths", () => {
  assert.equal(shellQuote("a b"), "'a b'");
  assert.equal(shellQuote("it's"), "'it'\\''s'");
  assert.equal(guestFileName("notes.txt"), "notes.txt");
  assert.equal(guestFileName("C:\\Users\\me\\my file (1).txt"), "my_file__1_.txt");
  assert.equal(guestFileName(".bashrc"), null);
  assert.equal(guestFileName(""), null);
  assert.equal(guestFileName("x".repeat(100))?.length, 64);
  assert.equal(guestPath("/tmp/notes.txt"), "/tmp/notes.txt");
  for (const bad of ["tmp/x", "/tmp/../etc/shadow", "/a\nb", "/" + "a".repeat(300)]) assert.equal(guestPath(bad), null, bad);
});
