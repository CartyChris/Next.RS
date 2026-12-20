// Server-only: LiveKit room tokens (HS256 JWT). Forge's QuickJS server runtime provides
// crypto.getRandomValues but not crypto.subtle, so HMAC-SHA256 is a small pure-JS
// implementation, checked against the RFC 4231 vectors and node:crypto in test/token.test.mjs.

export const TOKEN_TTL_S = 600; // <= 10 minutes
export const SESSION_COOKIE = "studio_session";
const ROOM_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** Every granted room is `ROOM_PREFIX + <requested name>`, so tokens never reach rooms outside this app. */
export const ROOM_PREFIX = "studio-";
/** Wrong session tokens one client may send per window before it gets 429s. */
export const MAX_FAILURES = 20;
const FAIL_WINDOW_MS = 60_000;

/** Failed-attempt counter per client. The route backs it with forge:cache (shared by all workers). */
export interface Brake {
  failures(client: string, now: number): number;
  fail(client: string, now: number): void;
}

/** In-memory brake (one per process or test). */
export function memoryBrake(): Brake {
  const seen = new Map<string, { count: number; reset: number }>();
  const live = (client: string, now: number) => {
    const e = seen.get(client);
    return e && e.reset > now ? e : null;
  };
  return {
    failures: (client, now) => live(client, now)?.count ?? 0,
    fail(client, now) {
      const e = live(client, now);
      seen.set(client, { count: (e?.count ?? 0) + 1, reset: e?.reset ?? now + FAIL_WINDOW_MS });
    },
  };
}
const defaultBrake = memoryBrake();

/** The TCP peer; `x-forwarded-for` (its last hop) only with STUDIO_TRUST_PROXY=1 behind a proxy you run. */
export function clientKey(request: Request, env: Record<string, string | undefined>): string {
  if (env.STUDIO_TRUST_PROXY === "1") {
    const hop = (request.headers.get("x-forwarded-for") ?? "").split(",").pop()?.trim();
    if (hop) return hop;
  }
  return request.remoteAddress ?? "unknown";
}

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3,
  0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13,
  0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208,
  0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256(data: Uint8Array): Uint8Array {
  const len = data.length;
  const total = Math.ceil((len + 9) / 64) * 64;
  const m = new Uint8Array(total);
  m.set(data);
  m[len] = 0x80;
  const dv = new DataView(m.buffer);
  dv.setUint32(total - 8, Math.floor(len / 0x20000000));
  dv.setUint32(total - 4, (len * 8) >>> 0);
  const h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
  const w = new Uint32Array(64);
  const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = dv.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [a, b, c, d, e, f, g, hh] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (hh + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }
  const out = new Uint8Array(32);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 8; i++) ov.setUint32(i * 4, h[i]);
  return out;
}

export function hmacSha256(key: Uint8Array, data: Uint8Array): Uint8Array {
  const k = new Uint8Array(64);
  k.set(key.length > 64 ? sha256(key) : key);
  const inner = new Uint8Array(64 + data.length);
  const outer = new Uint8Array(64 + 32);
  for (let i = 0; i < 64; i++) {
    inner[i] = k[i] ^ 0x36;
    outer[i] = k[i] ^ 0x5c;
  }
  inner.set(data, 64);
  outer.set(sha256(inner), 64);
  return sha256(outer);
}

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
function base64url(b: Uint8Array): string {
  let s = "";
  for (let i = 0; i < b.length; i += 3) {
    const n = (b[i] << 16) | ((b[i + 1] ?? 0) << 8) | (b[i + 2] ?? 0);
    s += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + (i + 1 < b.length ? B64[(n >> 6) & 63] : "") + (i + 2 < b.length ? B64[n & 63] : "");
  }
  return s;
}
const utf8 = (s: string) => new TextEncoder().encode(s);
const part = (v: unknown) => base64url(utf8(JSON.stringify(v)));

export function signJwt(claims: Record<string, unknown>, secret: string): string {
  const unsigned = `${part({ alg: "HS256", typ: "JWT" })}.${part(claims)}`;
  return `${unsigned}.${base64url(hmacSha256(utf8(secret), utf8(unsigned)))}`;
}

function sameString(a: string, b: string): boolean {
  const x = utf8(a), y = utf8(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

function presentedSession(request: Request): string | null {
  const auth = request.headers.get("authorization");
  if (auth?.startsWith("Bearer ")) return auth.slice(7).trim();
  for (const c of (request.headers.get("cookie") ?? "").split(";")) {
    const i = c.indexOf("=");
    if (i > 0 && c.slice(0, i).trim() === SESSION_COOKIE) {
      try {
        return decodeURIComponent(c.slice(i + 1).trim());
      } catch {
        return null; // malformed percent-encoding: no session
      }
    }
  }
  return null;
}

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });

/** POST handler body: `{ room? }` -> `{ token, url, identity, room, expiresAt }`. */
export async function issueToken(
  request: Request,
  env: Record<string, string | undefined>,
  now = Date.now(),
  brake: Brake = defaultBrake,
): Promise<Response> {
  const expected = env.STUDIO_SESSION_TOKEN;
  const presented = presentedSession(request);
  if (!expected || presented === null) return json(401, { error: "unauthenticated" });
  const client = clientKey(request, env);
  if (brake.failures(client, now) >= MAX_FAILURES) return json(429, { error: "too many failed attempts; try again in a minute" });
  if (!sameString(presented, expected)) {
    brake.fail(client, now);
    return json(401, { error: "unauthenticated" });
  }
  const apiKey = env.LIVEKIT_API_KEY, secret = env.LIVEKIT_API_SECRET, url = env.LIVEKIT_URL;
  if (!apiKey || !secret || !url) return json(503, { error: "LiveKit is not configured on this server" });
  let room = "studio";
  try {
    const body: unknown = await request.json();
    const r: unknown = typeof body === "object" && body !== null ? Reflect.get(body, "room") : undefined;
    if (r !== undefined) room = typeof r === "string" ? r : "";
  } catch {
    // empty or non-JSON body: default room
  }
  if (!ROOM_RE.test(room)) return json(400, { error: "room must match [A-Za-z0-9_-]{1,64}" });
  room = ROOM_PREFIX + room;
  const rnd = crypto.getRandomValues(new Uint8Array(9));
  const identity = `user-${base64url(rnd)}`;
  const nbf = Math.floor(now / 1000), exp = nbf + TOKEN_TTL_S;
  const token = signJwt(
    {
      iss: apiKey, sub: identity, nbf, exp, jti: identity,
      // Microphone only: camera and screen share are capability-gated off server-side too.
      video: { roomJoin: true, room, canPublish: true, canSubscribe: true, canPublishData: true, canPublishSources: ["microphone"] },
    },
    secret,
  );
  return json(200, { token, url, identity, room, expiresAt: exp });
}
