import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

// forge:ai remainingBudget against the vectors that src/budget.rs (remaining_budget) also asserts.
const { remainingBudget } = await import("../../src/runtime/js/ai.js");
const vectors = JSON.parse(await readFile(new URL("../fixtures/budget-vectors.json", import.meta.url), "utf8"));

test("remainingBudget matches the Rust fixture", () => {
  assert.ok(vectors.length >= 200);
  for (const { capacity, usage, reserve, expected } of vectors) {
    assert.equal(remainingBudget(capacity, usage, reserve), expected, JSON.stringify({ capacity, usage, reserve }));
  }
});

test("remainingBudget rejects non-u32 inputs with a RangeError naming the argument", () => {
  const bad = [-1, 1.5, 2 ** 32, NaN, "3", Infinity, null, undefined, 3n];
  for (const value of bad) {
    for (const [index, name] of ["capacity", "usage", "reserve"].entries()) {
      const args = [10, 1, 1];
      args[index] = value;
      assert.throws(() => remainingBudget(...args), (e) => e instanceof RangeError && e.message.includes(name), `${name}=${String(value)}`);
    }
  }
  assert.equal(remainingBudget(2 ** 32 - 1, 0, 0), 2 ** 32 - 1);
  assert.equal(remainingBudget(-0, 0, 0), 0);
});
