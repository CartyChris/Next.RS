import assert from "node:assert/strict";
import { test } from "node:test";

// The lens helpers are plain TypeScript with no imports; Node strips the types.
const {
  toInline, pointerInline, nearestEnabled, lensOffset, lensReducer, snapToStep, valueRatio, lensStretch, decayVelocity,
} = await import("../src/lens-state.ts");

// Three 100px options in a 300px track that starts at x=10.
const track = { left: 10, width: 300 };
const boxes = [{ left: 10, width: 100 }, { left: 110, width: 100 }, { left: 210, width: 100 }];

const run = (events) => {
  let state = { phase: "idle" };
  const commits = [];
  for (const event of events) {
    const next = lensReducer(state, event);
    if (next.commit !== undefined) commits.push(next.commit);
    state = next.state;
  }
  return { state, commits };
};

test("geometry is measured from the inline start, so RTL mirrors it", () => {
  assert.deepEqual(boxes.map((box) => toInline(box, track, false)), [
    { start: 0, size: 100 }, { start: 100, size: 100 }, { start: 200, size: 100 }]);
  assert.deepEqual(boxes.map((box) => toInline(box, track, true)), [
    { start: 200, size: 100 }, { start: 100, size: 100 }, { start: 0, size: 100 }]);
  assert.equal(pointerInline(40, track, false), 30);
  assert.equal(pointerInline(40, track, true), 270);
});

test("the nearest enabled option wins, in LTR and RTL", () => {
  for (const rtl of [false, true]) {
    const spans = boxes.map((box) => toInline(box, track, rtl));
    const at = (x) => nearestEnabled(spans, [false, false, false], pointerInline(x, track, rtl));
    assert.equal(at(20), 0, `${rtl ? "rtl" : "ltr"}: the first physical box is option 0`);
    assert.equal(at(160), 1);
    assert.equal(at(300), 2);
    assert.equal(at(-500), 0, "a pointer past the edge picks the closest end");
    assert.equal(at(900), 2);
  }
});

test("disabled options are skipped for the closest enabled one", () => {
  const spans = boxes.map((box) => toInline(box, track, false));
  assert.equal(nearestEnabled(spans, [false, true, false], 140), 0, "x=140 is nearer option 0's center than option 2's");
  assert.equal(nearestEnabled(spans, [false, true, false], 190), 2);
  assert.equal(nearestEnabled(spans, [true, true, false], 0), 2);
  assert.equal(nearestEnabled(spans, [true, true, true], 150), -1, "nothing enabled, no preview");
  const rtl = boxes.map((box) => toInline(box, track, true));
  assert.equal(nearestEnabled(rtl, [false, true, false], pointerInline(170, track, true)), 2,
    "rtl: physical x=170 is inline 140, nearer option 2's center (inline 50) than option 0's (inline 250)");
});

test("a wrapped track: the pointer's row decides, then the nearest option in it", () => {
  // Five 60px options in a 200px track at (10, 100): three on the first 40px row, two on the second.
  const wrapped = { left: 10, width: 200, top: 100, height: 80 };
  const rows = [10, 70, 130, 10, 70].map((left, i) => ({ left, width: 60, top: i < 3 ? 100 : 140, height: 40 }));
  const spans = rows.map((box) => toInline(box, wrapped, false));
  assert.deepEqual(spans[3], { start: 0, size: 60, top: 40, height: 40 });
  const at = (x, y) => nearestEnabled(spans, [false, false, false, false, false], pointerInline(x, wrapped, false), y - wrapped.top);
  assert.equal(at(40, 160), 3, "the second row's first option, not the first row's");
  assert.equal(at(100, 160), 4);
  assert.equal(at(190, 160), 4, "past the end of the second row: its last option");
  assert.equal(at(40, 120), 0);
  assert.equal(at(160, 300), 4, "below the track: the nearest row");
  assert.equal(nearestEnabled(spans, [false, false, false, true, true], pointerInline(40, wrapped, false), 60), 0,
    "a row with nothing enabled gives way to the nearest row that has something");
  assert.equal(nearestEnabled(spans, [false, false, false, false, false], pointerInline(40, wrapped, false)), 0,
    "without a block position, only the inline axis counts (single-row tracks)");
});

test("the lens stays inside the track", () => {
  assert.equal(lensOffset(150, 100, 300), 100);
  assert.equal(lensOffset(10, 100, 300), 0);
  assert.equal(lensOffset(290, 100, 300), 200);
  assert.equal(lensOffset(50, 400, 300), 0, "a lens wider than the track sits at the start");
});

test("release commits once, only when the selection changes", () => {
  assert.deepEqual(run([{ type: "down", origin: 0, preview: 0 }, { type: "move", preview: 2 }, { type: "up" }]).commits, [2]);
  assert.deepEqual(run([{ type: "down", origin: 1, preview: 1 }, { type: "move", preview: 2 }, { type: "move", preview: 1 }, { type: "up" }]).commits,
    [], "back where it started: no change");
  const twice = run([{ type: "down", origin: 0, preview: 2 }, { type: "up" }, { type: "up" }, { type: "move", preview: 1 }]);
  assert.deepEqual(twice.commits, [2], "a second release, or moves after release, change nothing");
  assert.deepEqual(twice.state, { phase: "idle" });
});

test("cancel and Escape restore the previous value", () => {
  const out = run([{ type: "down", origin: 0, preview: 0 }, { type: "move", preview: 2 }, { type: "cancel" }, { type: "up" }]);
  assert.deepEqual(out.commits, []);
  assert.deepEqual(out.state, { phase: "idle" });
  assert.deepEqual(run([{ type: "down", origin: 1, preview: 2 }]).state, { phase: "dragging", origin: 1, preview: 2 });
  assert.deepEqual(run([{ type: "down", origin: 1, preview: -1 }]).state, { phase: "idle" }, "no enabled option, no drag");
  assert.deepEqual(run([{ type: "down", origin: 0, preview: 1 }, { type: "move", preview: -1 }]).state,
    { phase: "dragging", origin: 0, preview: 1 }, "a move with no enabled option keeps the last preview");
});

test("slider values snap to the step and are exact at both bounds", () => {
  assert.equal(snapToStep(0, 0, 1, 0.1), 0);
  assert.equal(snapToStep(1, 0, 1, 0.1), 1);
  assert.equal(snapToStep(0.30000000000000004, 0, 1, 0.1), 0.3);
  assert.equal(snapToStep(0.7, 0, 1, 0.1), 0.7);
  assert.equal(snapToStep(0.66, 0, 1, 0.1), 0.7);
  assert.equal(snapToStep(-3, 0, 1, 0.1), 0, "clamped below");
  assert.equal(snapToStep(7, 0, 1, 0.1), 1, "clamped above");
  for (let i = 0; i <= 10; i++) assert.equal(snapToStep(i / 10, 0, 1, 0.1), Number((i / 10).toFixed(1)));
  assert.equal(snapToStep(-0.96, -1, 1, 0.1), -1);
  assert.equal(snapToStep(0.35, 0.05, 1.05, 0.1), 0.35);
  assert.equal(snapToStep(10, 0, 10, 3), 9, "like the native range, max snaps down to the last step");
  assert.equal(snapToStep(0.123, 0, 1, "any"), 0.123);
  assert.equal(snapToStep(5, 10, 0, 1), 10, "max below min becomes min, as in HTML");
});

test("valueRatio maps a value into 0…1", () => {
  assert.equal(valueRatio(0, 0, 1), 0);
  assert.equal(valueRatio(1, 0, 1), 1);
  assert.equal(valueRatio(0.25, 0, 1), 0.25);
  assert.equal(valueRatio(5, 0, 0), 0);
  assert.equal(valueRatio(2, 0, 1), 1);
});

test("the slider lens stretches with velocity and settles to exactly 1", () => {
  assert.equal(lensStretch(0), 1);
  assert.ok(lensStretch(0.5) > 1);
  assert.equal(lensStretch(-0.5), lensStretch(0.5));
  assert.ok(lensStretch(1000) <= 1.6, "the stretch is bounded");
  let velocity = 3;
  let frames = 0;
  while (velocity !== 0 && frames < 1000) {
    velocity = decayVelocity(velocity, 16);
    frames++;
  }
  assert.equal(velocity, 0, "velocity reaches rest");
  assert.ok(frames < 120, `settles within two seconds, took ${frames} frames`);
  assert.equal(lensStretch(velocity), 1);
});
