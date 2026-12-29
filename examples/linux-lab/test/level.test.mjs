// levelcheck runs as the wasm Forge compiled (.forge/wasm/levelcheck.wasm, from `forge check` or a build).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { fallbackLevel, generateLevel, guestScript, loadLevelCheck, renderLevel, toLevel, wallCount } from "../app/_linux/level.ts";

const wasmUrl = new URL("../.forge/wasm/levelcheck.wasm", import.meta.url);
const skip = existsSync(wasmUrl) ? false : ".forge/wasm/levelcheck.wasm missing (run forge check)";
const check = () => loadLevelCheck(readFileSync(wasmUrl));
const GOOD = '{"seed":7,"w":4,"h":3,"walls":[[1,1]],"gems":[[2,0]],"start":[0,0],"exit":[3,2]}';

test("the Rust module accepts a good level and names what is wrong with bad ones", { skip }, async () => {
  const c = await check();
  assert.equal(c.validate(GOOD), 0);
  assert.equal(c.validate("{"), 1);
  assert.equal(c.validate(GOOD.replace('"seed":7,', "")), 2);
  assert.equal(c.validate(GOOD.replace('"w":4', '"w":65')), 3);
  assert.equal(c.validate(GOOD.replace('"gems":[[2,0]]', '"gems":[]')), 4);
  assert.equal(c.validate(GOOD.replace("[3,2]", "[4,2]")), 5);
  assert.equal(c.validate(GOOD.replace("[2,0]", "[1,1]")), 6);
  assert.equal(c.validate("x".repeat(70000)), 1, "longer than the buffer");
});

test("the JS fallback is deterministic, in bounds and accepted", { skip }, async () => {
  const c = await check();
  for (const [w, h] of [[16, 10], [32, 20], [64, 64], [4, 3]]) {
    const a = fallbackLevel(42, w, h);
    assert.deepEqual(fallbackLevel(42, w, h), a);
    assert.equal(c.validate(JSON.stringify(a)), 0, `${w}x${h}`);
    assert.ok(a.walls.length <= wallCount(w, h));
  }
  assert.notDeepEqual(fallbackLevel(1, 16, 10), fallbackLevel(2, 16, 10));
});

test("generateLevel uses the guest's level when levelcheck accepts it, else the fallback", { skip }, async () => {
  const c = await check();
  const guest = await generateLevel(async () => ({ stdout: `${GOOD}\n`, exitCode: 0 }), c, 7, 4, 3);
  assert.equal(guest.source, "guest");
  assert.deepEqual(guest.level, toLevel(JSON.parse(GOOD)));
  const bad = await generateLevel(async () => ({ stdout: GOOD.replace("[2,0]", "[1,1]"), exitCode: 0 }), c, 7, 4, 3);
  assert.equal(bad.source, "fallback");
  assert.match(bad.reason, /levelcheck rejected.*overlapping/);
  const failed = await generateLevel(async () => ({ stdout: "", exitCode: 127 }), c, 7, 4, 3);
  assert.match(failed.reason, /exited with 127/);
  const thrown = await generateLevel(async () => { throw new Error("no guest is running"); }, c, 7, 4, 3);
  assert.match(thrown.reason, /no guest is running/);
  let aborted = false;
  const slow = await generateLevel((_cmd, signal) => new Promise((resolve) => {
    signal.addEventListener("abort", () => { aborted = true; });
    setTimeout(() => resolve({ stdout: GOOD, exitCode: 0 }), 500);
  }), c, 7, 4, 3, 20);
  assert.equal(slow.source, "fallback");
  assert.match(slow.reason, /longer than 20 ms/);
  assert.ok(aborted, "the slow guest command is aborted");
  assert.deepEqual(slow.level, fallbackLevel(7, 4, 3));
});

test("the guest script and the map", () => {
  const s = guestScript(42, 16, 10);
  assert.ok(s.startsWith(`seq 1 ${wallCount(16, 10)} | awk -v seed=42 -v w=16 -v h=10 -v gems=6 '`));
  assert.equal(s.split("'").length, 3, "one single-quoted awk program");
  assert.equal(renderLevel(toLevel(JSON.parse(GOOD))), "S.*.\n.#..\n...E");
});
