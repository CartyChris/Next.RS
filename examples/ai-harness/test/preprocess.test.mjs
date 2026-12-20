import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { tokenize, vectorize, validateSpec, splitSnippets } from "../app/_harness/preprocess.js";

const json = (p) => JSON.parse(readFileSync(new URL(p, import.meta.url), "utf8"));
const spec = json("../model/preprocess.json");
const vocab = json("../model/vocab.json");

test("tokens are ASCII-lowercased [a-z0-9]+ runs (same cases as tools/test_train.py)", () => {
  assert.deepEqual(tokenize("Hello, WORLD! 42x  a_b"), ["hello", "world", "42x", "a", "b"]);
  assert.deepEqual(tokenize("ÉCOLE Straße"), ["cole", "stra", "e"]);
  assert.deepEqual(tokenize("İI"), ["i"]);
});

test("vector is float32 L2-normalised term counts; empty stays zero", () => {
  const x = vectorize("a a b zzz", { a: 0, b: 1, c: 2 });
  assert.ok(x instanceof Float32Array);
  assert.deepEqual(Array.from(x), Array.from(new Float32Array([2 / Math.sqrt(5), 1 / Math.sqrt(5), 0])));
  assert.deepEqual(Array.from(vectorize("!!!", { a: 0 })), [0]);
});

test("indices of the parity texts match Python", () => {
  for (const c of json("../model/vectors.json").cases) {
    const x = vectorize(c.text, vocab);
    const nz = [];
    x.forEach((v, i) => { if (v !== 0) nz.push(i); });
    assert.deepEqual(nz, c.indices, c.text);
  }
});

test("the shipped preprocess.json is accepted, others are rejected", () => {
  assert.equal(validateSpec(spec), spec);
  assert.throws(() => validateSpec({ ...spec, version: 2 }), /preprocess\.json/);
  assert.throws(() => validateSpec({ ...spec, token_regex: "\\w+" }), /token_regex/);
  assert.throws(() => validateSpec(null), /preprocess\.json/);
});

test("documents split into trimmed paragraphs", () => {
  assert.deepEqual(splitSnippets("  one\nline two\n\n\n three \r\n\r\nfour\n"), ["one\nline two", "three", "four"]);
  assert.deepEqual(splitSnippets(" \n\n "), []);
});
