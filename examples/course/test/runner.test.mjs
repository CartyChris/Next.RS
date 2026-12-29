import test from "node:test";
import assert from "node:assert/strict";
import { COURSE } from "../app/_course/course.js";
import { createSim, step } from "../app/_course/sim.js";
import { existsSync } from "node:fs";
import { createRunner } from "../app/_course/runner.js";

// The real forge:game loop. Its source exists only inside the Next.RS repository;
// a project scaffolded with `forge new -t course` skips these two tests.
const GAME = new URL("../../../src/runtime/js/game.js", import.meta.url);
const skip = existsSync(GAME) ? false : "forge:game source is only available in the Next.RS repository";

// Fake timers for the real forge:game loop: requestAnimationFrame, performance.now and document.hidden.
function fakeClock() {
  let now = 0, queue = [], nextId = 1;
  const listeners = new Map();
  const doc = {
    hidden: false,
    addEventListener(type, fn) { (listeners.get(type) ?? listeners.set(type, new Set()).get(type)).add(fn); },
    removeEventListener(type, fn) { listeners.get(type)?.delete(fn); },
    dispatch(type) { for (const fn of [...(listeners.get(type) ?? [])]) fn(); },
    count: () => [...listeners.values()].reduce((n, s) => n + s.size, 0),
  };
  globalThis.document = doc;
  globalThis.performance = { now: () => now };
  globalThis.requestAnimationFrame = (fn) => { const id = nextId++; queue.push({ id, fn }); return id; };
  globalThis.cancelAnimationFrame = (id) => { queue = queue.filter((f) => f.id !== id); };
  return {
    doc,
    advance(ms, frameMs = 16) {
      for (let t = 0; t < ms; t += frameMs) {
        now += frameMs;
        const frames = queue; queue = [];
        for (const f of frames) f.fn(now);
      }
    },
    skip(ms) { now += ms; },
    pending: () => queue.length,
  };
}

test("hidden tab pauses; resuming restarts the loop without simulating elapsed wall time", { skip }, async () => {
  const clock = fakeClock();
  const { loop } = await import(GAME.href);
  let sim = createSim(COURSE);
  let paused = 0, renders = 0;
  const runner = createRunner({
    loop, doc: clock.doc, step: 1 / 120,
    update(dt) { sim = step(sim, { right: 1, forward: 0, yaw: 0 }, dt, COURSE); },
    render() { renders++; },
    onHidden() { paused++; },
  });
  runner.start();
  clock.advance(1000);
  const awake = sim.time;
  assert.ok(awake > 0.9 && awake < 1.05, `${awake}`);

  clock.doc.hidden = true;
  clock.doc.dispatch("visibilitychange");
  assert.equal(paused, 1);
  assert.equal(runner.running, false);
  clock.skip(60_000);
  clock.advance(500);
  assert.equal(sim.time, awake, "no simulation while hidden");

  clock.doc.hidden = false;
  clock.doc.dispatch("visibilitychange");
  assert.equal(runner.running, false, "becoming visible does not auto-resume");
  clock.skip(30_000);
  runner.start();
  clock.advance(160);
  assert.ok(sim.time - awake < 0.2, `resumed sim advanced ${sim.time - awake}s after 90s of wall time`);
  assert.ok(renders > 0);

  runner.dispose();
  assert.equal(clock.doc.count(), 0, "loop and runner listeners removed");
  assert.equal(clock.pending(), 0);
});

test("stop is idempotent and start after stop begins a fresh loop", { skip }, async () => {
  const clock = fakeClock();
  const { loop } = await import(GAME.href);
  let steps = 0;
  const runner = createRunner({ loop, doc: clock.doc, step: 1 / 60, update() { steps++; }, render() {} });
  runner.start(); runner.start();
  clock.advance(100);
  const first = steps;
  runner.stop(); runner.stop();
  clock.skip(10_000);
  runner.start();
  clock.advance(32);
  assert.ok(steps - first <= 3, `${steps - first}`);
  runner.dispose();
});
