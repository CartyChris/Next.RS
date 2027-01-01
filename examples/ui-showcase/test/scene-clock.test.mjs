import assert from "node:assert/strict";
import { test } from "node:test";

// The scene clock is plain TypeScript with no imports; Node strips the types.
const { createClock, tickClock, pauseClock, resumeClock, MAX_STEP_MS } = await import("../app/_lib/scene-clock.ts");

const ticks = (clock, times) => {
  const steps = [];
  for (const now of times) {
    const next = tickClock(clock, now);
    clock = next.clock;
    steps.push(next.dt);
  }
  return { clock, steps };
};

test("the first frame starts the clock without a step", () => {
  const { clock, steps } = ticks(createClock(), [1000, 1016, 1032]);
  assert.deepEqual(steps, [0, 16, 16]);
  assert.equal(clock.time, 32);
});

test("a paused clock does not advance, and resuming does not jump", () => {
  let { clock } = ticks(createClock(), [0, 16, 32]);
  clock = pauseClock(clock);
  const paused = ticks(clock, [5000, 9000]);
  assert.deepEqual(paused.steps, [0, 0]);
  assert.equal(paused.clock.time, 32);
  const resumed = ticks(resumeClock(paused.clock), [12000, 12016]);
  assert.deepEqual(resumed.steps, [0, 16], "the frame after resume starts fresh, not from before the pause");
  assert.equal(resumed.clock.time, 48);
});

test("pause and resume are idempotent", () => {
  const clock = ticks(createClock(), [0, 16]).clock;
  assert.deepEqual(pauseClock(pauseClock(clock)), pauseClock(clock));
  assert.deepEqual(resumeClock(resumeClock(clock)), resumeClock(clock));
});

test("a long gap (a background tab) advances at most one step", () => {
  const { steps } = ticks(createClock(), [0, 16, 4000]);
  assert.equal(steps[2], MAX_STEP_MS);
  assert.deepEqual(ticks(createClock(), [100, 90]).steps, [0, 0], "time never runs backwards");
});
