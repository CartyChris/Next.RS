import { test } from "node:test";
import assert from "node:assert/strict";
import { redact, redactDeep } from "../app/_harness/redact.js";

test("emails", () => {
  assert.equal(redact("mail ana.b+x@example.co.uk now"), "mail [email] now");
});

test("phone numbers, but not plain arithmetic or dates", () => {
  assert.equal(redact("call +1 (415) 555-0134 or 020 7946 0958"), "call [phone] or [phone]");
  assert.equal(redact("what is 17 times 23 and 1440 / 36"), "what is 17 times 23 and 1440 / 36");
  assert.equal(redact("due 2026-12-20"), "due 2026-12-20");
});

test("URLs carrying tokens are removed whole; plain URLs stay", () => {
  assert.equal(redact("see https://x.io/a?id=3&token=abc123 ok"), "see [url] ok");
  assert.equal(redact("https://api.example.com/v1?api_key=zz&x=1"), "[url]");
  assert.equal(redact("docs at https://example.com/guide?page=2."), "docs at https://example.com/guide?page=2.");
});

test("API keys and long secrets", () => {
  assert.equal(redact("key sk-proj-AbCdEf0123456789xyz end"), "key [secret] end");
  assert.equal(redact("AIzaSyA1b2C3d4E5f6G7h8I9j0KlMnOpQrStUv"), "[secret]");
  assert.equal(redact("sha 0123456789abcdef0123456789abcdef01"), "sha [secret]");
  assert.equal(redact("b64 QWxhZGRpbjpvcGVuIHNlc2FtZQ9876543210abcd=="), "b64 [secret]");
  // 32 hex chars or fewer is not "long"
  assert.equal(redact("id 0123456789abcdef0123456789abcdef"), "id 0123456789abcdef0123456789abcdef");
  assert.equal(redact("supercalifragilisticexpialidociousness"), "supercalifragilisticexpialidociousness");
});

test("redactDeep rewrites every string in a session but keeps numbers", () => {
  const out = redactDeep({ a: ["x@y.io", 3], b: { c: "sk-0123456789abcdefghij" }, n: 0.5 });
  assert.deepEqual(out, { a: ["[email]", 3], b: { c: "[secret]" }, n: 0.5 });
});

test("exported sessions redact text but keep hashes, labels and timings", async () => {
  const { redactSession } = await import("../app/_harness/redact.js");
  const sha = "a".repeat(64);
  const out = redactSession({
    format: "nextrs-ai-harness-session/1",
    document: { name: "Ana (ana@corp.io) notes.md", snippets: 1 },
    model: { sha256: sha, labels: ["code"] },
    runtime: { onnxruntimeWeb: "1.31.1", backend: "wasm", threads: 1 },
    timings: { loadMs: 3, totalMs: 1.5 },
    snippets: [{ index: 0, text: "token sk-abcdefghijklmnop1234", label: "code", probs: { code: 1 }, ms: 1.5 }],
  });
  assert.equal(out.document.name, "Ana ([email]) notes.md");
  assert.equal(out.snippets[0].text, "token [secret]");
  assert.equal(out.model.sha256, sha);
  assert.deepEqual(out.snippets[0].probs, { code: 1 });
  assert.equal(out.redacted, true);
});
