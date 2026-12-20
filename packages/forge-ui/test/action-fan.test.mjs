import assert from "node:assert/strict";
import { test } from "node:test";

// The ActionFan state machine is plain TypeScript with no imports; Node strips the types.
const { fanReducer, fanExpanded } = await import("../src/fan-state.ts");

const run = (events, reducedMotion = false) => {
  let state = { phase: "closed" };
  const fired = [];
  for (const event of events) {
    const next = fanReducer(state, event, { reducedMotion });
    if (next.fire) fired.push(next.fire);
    state = next.state;
  }
  return { state, fired };
};

test("toggle opens through an animation, settled finishes it", () => {
  assert.deepEqual(run([{ type: "toggle" }]).state, { phase: "opening" });
  assert.deepEqual(run([{ type: "toggle" }, { type: "settled" }]).state, { phase: "open" });
  assert.deepEqual(run([{ type: "toggle" }, { type: "settled" }, { type: "toggle" }]).state, { phase: "closing" });
  assert.deepEqual(run([{ type: "toggle" }, { type: "settled" }, { type: "toggle" }, { type: "settled" }]).state, { phase: "closed" });
});

test("a second toggle within the same animation is ignored", () => {
  assert.deepEqual(run([{ type: "toggle" }, { type: "toggle" }]).state, { phase: "opening" });
  assert.deepEqual(run([{ type: "toggle" }, { type: "settled" }, { type: "toggle" }, { type: "toggle" }]).state, { phase: "closing" });
});

test("an action fires once and fuses the fan; repeats during the close are ignored", () => {
  const out = run([{ type: "toggle" }, { type: "activate", id: "copy" }, { type: "activate", id: "copy" }, { type: "activate", id: "reset" }]);
  assert.deepEqual(out.fired, ["copy"]);
  assert.deepEqual(out.state, { phase: "closing" });
  const later = run([{ type: "toggle" }, { type: "settled" }, { type: "activate", id: "reset" }, { type: "settled" }, { type: "toggle" },
    { type: "settled" }, { type: "activate", id: "copy" }]);
  assert.deepEqual(later.fired, ["reset", "copy"], "each opening allows one action");
});

test("hidden actions never fire", () => {
  assert.deepEqual(run([{ type: "activate", id: "copy" }]).fired, []);
  assert.deepEqual(run([{ type: "toggle" }, { type: "settled" }, { type: "close" }, { type: "activate", id: "copy" }]).fired, []);
});

test("close (Escape, outside click) works from opening and open, and is a no-op when closed", () => {
  assert.deepEqual(run([{ type: "toggle" }, { type: "close" }]).state, { phase: "closing" });
  assert.deepEqual(run([{ type: "close" }]).state, { phase: "closed" });
  assert.deepEqual(run([{ type: "settled" }]).state, { phase: "closed" });
});

test("reduced motion skips the animation phases", () => {
  assert.deepEqual(run([{ type: "toggle" }], true).state, { phase: "open" });
  assert.deepEqual(run([{ type: "toggle" }, { type: "toggle" }], true).state, { phase: "closed" });
  const out = run([{ type: "toggle" }, { type: "activate", id: "a" }, { type: "activate", id: "a" }], true);
  assert.deepEqual(out.fired, ["a"]);
  assert.deepEqual(out.state, { phase: "closed" });
});

test("aria-expanded and interactivity follow the phase", () => {
  assert.deepEqual(["closed", "opening", "open", "closing"].map(fanExpanded), [false, true, true, false]);
});
