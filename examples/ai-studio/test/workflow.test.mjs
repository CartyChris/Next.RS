// Effect workflow: bounded concurrency, structured cancellation, checkpoint/resume, typed failures.
// TEST DOUBLE: `fakeProvider` below stands in for the model. The page itself streams through
// forge:ai's real mock provider (chat({ provider: "mock" })).
import { test } from "node:test";
import assert from "node:assert/strict";
import { Effect, Exit, Fiber } from "effect";
import { importTs } from "./ts.mjs";

const wf = await importTs("app/_flow/workflow.ts");

const docs = (n) => Array.from({ length: n }, (_, i) => ({ id: `d${i}`, title: `Doc ${i}`, text: `text of document ${i}` }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// TEST DOUBLE provider: instruments concurrency, call count and abort.
function fakeProvider({ delay = 10, words = 3, fail = null, hang = false } = {}) {
  const s = { active: 0, max: 0, calls: [], aborted: [] };
  s.provider = async function* (prompt, signal, doc) {
    s.calls.push(doc.id);
    s.active++;
    s.max = Math.max(s.max, s.active);
    try {
      if (fail === doc.id) throw new Error("upstream 500");
      for (let i = 0; i < words; i++) {
        await new Promise((resolve, reject) => {
          const t = setTimeout(resolve, hang ? 1e9 : delay);
          signal.addEventListener("abort", () => { clearTimeout(t); s.aborted.push(doc.id); reject(signal.reason); }, { once: true });
        });
        yield `w${i} `;
      }
    } finally {
      s.active--;
    }
  };
  return s;
}

test("concurrency never exceeds 2 and every doc is summarised once", async () => {
  const f = fakeProvider();
  const saved = [];
  const cp = await Effect.runPromise(wf.runWorkflow(docs(6), { provider: f.provider, onCheckpoint: (c) => saved.push(c) }));
  assert.equal(f.max, 2);
  assert.deepEqual([...f.calls].sort(), ["d0", "d1", "d2", "d3", "d4", "d5"]);
  assert.equal(cp.version, wf.CHECKPOINT_VERSION);
  assert.equal(Object.keys(cp.done).length, 6);
  assert.equal(cp.done.d0, "w0 w1 w2");
  assert.equal(saved.length, 6);
});

test("interrupt mid-run: finalizers abort in-flight streams, no further calls, checkpoint written", async () => {
  const f = fakeProvider({ delay: 15 });
  const finalized = [];
  let last = null;
  const fiber = Effect.runFork(
    wf.runWorkflow(docs(6), { provider: f.provider, onFinalize: (id) => finalized.push(id), onCheckpoint: (c) => { last = c; } }),
  );
  while (!last || Object.keys(last.done).length < 2) await sleep(5);
  const exit = await Effect.runPromise(Fiber.interrupt(fiber).pipe(Effect.andThen(Fiber.await(fiber))));
  assert.ok(Exit.isFailure(exit) && Exit.hasInterrupts(exit), "parent was interrupted");
  const callsAtInterrupt = f.calls.length;
  assert.ok(callsAtInterrupt < 6);
  assert.equal(f.active, 0, "no stream left running");
  assert.ok(f.aborted.length >= 1, "in-flight stream saw abort");
  for (const id of f.calls) assert.ok(finalized.includes(id), `finalizer ran for ${id}`);
  await sleep(60);
  assert.equal(f.calls.length, callsAtInterrupt, "no provider calls after interrupt");
  const restored = wf.parseCheckpoint(JSON.stringify(last));
  assert.ok(Object.keys(restored.done).length >= 2);
  globalThis.__resumeFrom = restored;
});

test("resume: only the remaining items reach the provider", async () => {
  const from = globalThis.__resumeFrom;
  assert.ok(from, "previous test produced a checkpoint");
  const f = fakeProvider();
  const cp = await Effect.runPromise(wf.runWorkflow(docs(6), { provider: f.provider, checkpoint: from }));
  const remaining = docs(6).map((d) => d.id).filter((id) => !(id in from.done));
  assert.deepEqual([...f.calls].sort(), remaining.sort());
  assert.equal(Object.keys(cp.done).length, 6);
});

test("per-item timeout fails with a typed TimeoutError", async () => {
  const f = fakeProvider({ hang: true });
  const finalized = [];
  const exit = await Effect.runPromiseExit(wf.runWorkflow(docs(1), { provider: f.provider, timeoutMs: 30, onFinalize: (id) => finalized.push(id) }));
  assert.ok(Exit.isFailure(exit));
  const err = wf.failureOf(exit);
  assert.ok(err instanceof wf.TimeoutError);
  assert.equal(err._tag, "TimeoutError");
  assert.equal(err.id, "d0");
  assert.deepEqual(finalized, ["d0"]);
  assert.deepEqual(f.aborted, ["d0"]);
});

test("provider error is typed and never retried", async () => {
  const f = fakeProvider({ fail: "d0" });
  const exit = await Effect.runPromiseExit(wf.runWorkflow(docs(1), { provider: f.provider }));
  const err = wf.failureOf(exit);
  assert.ok(err instanceof wf.ProviderError);
  assert.match(err.message, /upstream 500/);
  assert.equal(f.calls.length, 1);
});

test("validation: empty output is a typed ValidationError; validation alone retries", async () => {
  const f = fakeProvider({ words: 0 });
  let checks = 0;
  const exit = await Effect.runPromiseExit(wf.runWorkflow(docs(1), { provider: f.provider, onValidate: () => checks++ }));
  const err = wf.failureOf(exit);
  assert.ok(err instanceof wf.ValidationError);
  assert.equal(f.calls.length, 1, "provider not re-called");
  assert.equal(checks, 1 + wf.VALIDATION_RETRIES);
});

test("parseCheckpoint rejects other versions and malformed data", () => {
  assert.throws(() => wf.parseCheckpoint(JSON.stringify({ version: 99, done: {} })), /version/);
  assert.throws(() => wf.parseCheckpoint(JSON.stringify({ version: 1, done: { a: 3 } })), /checkpoint/);
  assert.throws(() => wf.parseCheckpoint("nope"), /checkpoint/);
  assert.deepEqual(wf.parseCheckpoint(JSON.stringify({ version: 1, done: { a: "x" } })), { version: 1, done: { a: "x" } });
});
