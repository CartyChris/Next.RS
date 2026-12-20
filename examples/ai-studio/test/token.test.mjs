// LiveKit room token: pure-JS SHA-256/HMAC (RFC 4231 vectors), HS256 JWT claims, session gate.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHmac, randomBytes } from "node:crypto";
import { importTs } from "./ts.mjs";

const lk = await importTs("app/_lib/livekit-token.ts");
const hex = (b) => Buffer.from(b).toString("hex");
const bytes = (s) => new TextEncoder().encode(s);
const fill = (n, v) => new Uint8Array(n).fill(v);

test("HMAC-SHA256 matches RFC 4231 test cases 1-4, 6, 7", () => {
  const cases = [
    [fill(20, 0x0b), bytes("Hi There"), "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7"],
    [bytes("Jefe"), bytes("what do ya want for nothing?"), "5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843"],
    [fill(20, 0xaa), fill(50, 0xdd), "773ea91e36800e46854db8ebd09181a72959098b3ef8c122d9635514ced565fe"],
    [Uint8Array.from({ length: 25 }, (_, i) => i + 1), fill(50, 0xcd), "82558a389a443c0ea4cc819899f2083a85f0faa3e578f8077a2e3ff46729665b"],
    [fill(131, 0xaa), bytes("Test Using Larger Than Block-Size Key - Hash Key First"), "60e431591ee0b67f0d8a26aacbf5b77f8e0bc6213728c5140546040f0ee37f54"],
    [fill(131, 0xaa), bytes("This is a test using a larger than block-size key and a larger than block-size data. The key needs to be hashed before being used by the HMAC algorithm."), "9b09ffa71b942fcb27635fbcd5b0e944bfdc63644f0713938a7f51535c3a35e2"],
  ];
  for (const [key, data, want] of cases) assert.equal(hex(lk.hmacSha256(key, data)), want);
});

test("HMAC-SHA256 agrees with node:crypto on random lengths", () => {
  for (let n = 0; n < 300; n += 7) {
    const key = randomBytes(n % 150), data = randomBytes(n);
    assert.equal(hex(lk.hmacSha256(key, data)), createHmac("sha256", key).update(data).digest("hex"));
  }
});

const env = { LIVEKIT_API_KEY: "APItest", LIVEKIT_API_SECRET: "test-secret-0123456789abcdef", LIVEKIT_URL: "wss://example.livekit.cloud", STUDIO_SESSION_TOKEN: "demo-session" };
const req = (headers = {}, body = { room: "studio" }) =>
  new Request("http://localhost/api/livekit/token", { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
const b64json = (s) => JSON.parse(Buffer.from(s, "base64url").toString("utf8"));

test("issues a short-lived HS256 room token for an authenticated session", async () => {
  const now = 1_800_000_000_000;
  const res = await lk.issueToken(req({ authorization: "Bearer demo-session" }), env, now);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get("cache-control"), "no-store");
  const body = await res.json();
  assert.equal(body.url, env.LIVEKIT_URL);
  assert.ok(!JSON.stringify(body).includes(env.LIVEKIT_API_SECRET), "secret never sent");
  const [h, p, s] = body.token.split(".");
  assert.deepEqual(b64json(h), { alg: "HS256", typ: "JWT" });
  const claims = b64json(p);
  assert.equal(claims.iss, "APItest");
  assert.equal(claims.sub, body.identity);
  assert.equal(claims.nbf, now / 1000);
  assert.ok(claims.exp - claims.nbf <= 600 && claims.exp > claims.nbf);
  assert.equal(body.room, "studio-studio", "every granted room carries the app prefix");
  assert.deepEqual(claims.video, { roomJoin: true, room: "studio-studio", canPublish: true, canSubscribe: true, canPublishData: true, canPublishSources: ["microphone"] });
  const want = createHmac("sha256", env.LIVEKIT_API_SECRET).update(`${h}.${p}`).digest("base64url");
  assert.equal(s, want, "signature verifies with the test secret");
});

test("session cookie also authenticates", async () => {
  const res = await lk.issueToken(req({ cookie: "x=1; studio_session=demo-session" }), env);
  assert.equal(res.status, 200);
});

test("401 without (or with a wrong) session, and when no session is configured", async () => {
  for (const [headers, e] of [[{}, env], [{ authorization: "Bearer nope" }, env], [{ cookie: "studio_session=demo-sessio" }, env], [{ authorization: "Bearer demo-session" }, { ...env, STUDIO_SESSION_TOKEN: undefined }]]) {
    const res = await lk.issueToken(req(headers), e);
    assert.equal(res.status, 401);
    assert.ok(!(await res.text()).includes("eyJ"), "no token in a 401");
  }
});

test("400 for a bad room name, 503 when LiveKit keys are missing", async () => {
  assert.equal((await lk.issueToken(req({ authorization: "Bearer demo-session" }, { room: "../x" }), env)).status, 400);
  assert.equal((await lk.issueToken(req({ authorization: "Bearer demo-session" }), { ...env, LIVEKIT_API_SECRET: undefined })).status, 503);
});

// Seeded, so a failure reproduces: mulberry32.
function rng(seed) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test("HMAC-SHA256 agrees with node:crypto on 1000 seeded random keys (0-200 bytes) and messages (0-300 bytes)", () => {
  const rand = rng(0x5eed);
  const randBytes = (n) => Uint8Array.from({ length: n }, () => Math.floor(rand() * 256));
  const lengths = [0, 1, 63, 64, 65, 200];
  for (let i = 0; i < 1000; i++) {
    const keyLen = i < lengths.length ? lengths[i] : Math.floor(rand() * 201);
    const msgLen = i < lengths.length ? [0, 300, 55, 56, 64, 119][i] : Math.floor(rand() * 301);
    const key = randBytes(keyLen), data = randBytes(msgLen);
    assert.equal(hex(lk.hmacSha256(key, data)), createHmac("sha256", key).update(data).digest("hex"), `case ${i}: key ${keyLen} B, message ${msgLen} B`);
  }
});

test("a malformed session cookie is no session (401), not a crash", async () => {
  for (const cookie of ["studio_session=%E0%A4%A", "studio_session=%", "studio_session=%zz"]) {
    const res = await lk.issueToken(req({ cookie }), env, Date.now(), lk.memoryBrake());
    assert.equal(res.status, 401, cookie);
  }
});

test("rooms are validated, then prefixed with studio-", async () => {
  const auth = { authorization: "Bearer demo-session" };
  const res = await lk.issueToken(req(auth, { room: "foo" }), env, Date.now(), lk.memoryBrake());
  const body = await res.json();
  assert.equal(body.room, "studio-foo");
  assert.equal(b64json(body.token.split(".")[1]).video.room, "studio-foo");
  for (const room of ["../x", "", "a".repeat(65), "studio foo"]) {
    assert.equal((await lk.issueToken(req(auth, { room }), env, Date.now(), lk.memoryBrake())).status, 400, room);
  }
});

const from = (address, headers) => {
  const r = req(headers);
  Object.defineProperty(r, "remoteAddress", { value: address });
  return r;
};

test("wrong session tokens brake only the guessing client", async () => {
  const brake = lk.memoryBrake();
  const now = 1_800_000_000_000;
  for (let i = 0; i < 20; i++) {
    const res = await lk.issueToken(from("10.0.0.2", { authorization: `Bearer guess-${i}`, "x-forwarded-for": `198.51.100.${i}` }), env, now, brake);
    assert.equal(res.status, 401);
  }
  assert.equal((await lk.issueToken(from("10.0.0.2", { authorization: "Bearer nope" }), env, now, brake)).status, 429);
  assert.equal((await lk.issueToken(from("10.0.0.2", { authorization: "Bearer demo-session" }), env, now, brake)).status, 429, "braked even when right");
  assert.equal((await lk.issueToken(from("10.0.0.1", { authorization: "Bearer demo-session" }), env, now, brake)).status, 200, "others unaffected");
  assert.equal((await lk.issueToken(from("10.0.0.2", { authorization: "Bearer demo-session" }), env, now + 61_000, brake)).status, 200, "the window ends");
});
