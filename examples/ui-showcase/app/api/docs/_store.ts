// Server side of Relay's document API: sessions, validation and the document store.
//
// Storage: forge:cache, the process-wide key-value store every worker shares. Route handlers
// have no file system, so documents live in memory: they survive across requests and workers,
// not a restart of `forge start` (and the store holds at most 10,000 keys in all).
import { get, set } from "forge:cache";
import { migrateState } from "forge:file";
import { DEFAULT_PLAYGROUND } from "../../_lib/relay-state";

/** The document version this server writes. Older documents are upgraded on read. */
export const CURRENT_VERSION = 1;
/** Largest accepted request body, in bytes. */
export const MAX_BYTES = 256 * 1024;
export const SESSION_COOKIE = "forge_docs";
export const SESSION_SECONDS = 30 * 60;
const DOC_SECONDS = 365 * 86400;
const SESSION_PREFIX = "docs:session:";
const DOC_PREFIX = "docs:doc:";

export interface StoredDoc {
  v: number;
  data: unknown;
  etag: string;
  rev: number;
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  Response.json(body, { status, headers: { "cache-control": "no-store", ...headers } });

/** Version 0 is state saved without the envelope; it predates the playground, so add it. */
function migrate(data: unknown, from: number): unknown {
  if (from !== 0) throw new Error(`no upgrade from version ${from}`);
  const old = record(data) ?? {};
  return { scheme: old.scheme ?? old.theme ?? "system", playground: record(old.playground) ?? DEFAULT_PLAYGROUND };
}

/** The document as clients see it: always at CURRENT_VERSION. */
export function view(doc: StoredDoc) {
  const data = migrateState({ $forge: "doc", v: doc.v, data: doc.data }, { version: CURRENT_VERSION, migrate });
  return { v: CURRENT_VERSION, data, etag: doc.etag };
}

export const docId = (id: string | undefined) => (id && /^[a-z0-9][a-z0-9-]{0,63}$/.test(id) ? id : null);

export function readDoc(id: string): StoredDoc | null {
  const doc = record(get(DOC_PREFIX + id));
  if (!doc || !Number.isInteger(doc.v) || typeof doc.etag !== "string" || !Number.isInteger(doc.rev)) return null;
  return { v: Number(doc.v), data: doc.data, etag: doc.etag, rev: Number(doc.rev) };
}

export function writeDoc(id: string, v: number, data: unknown, previous: StoredDoc | null): StoredDoc {
  const rev = (previous?.rev ?? 0) + 1;
  const doc = { v, data, rev, etag: `"${rev}-${randomHex(6)}"` };
  set(DOC_PREFIX + id, doc, { ttl: DOC_SECONDS });
  return doc;
}

/** The envelope `encodeState` writes, at most CURRENT_VERSION. A string is the error message. */
export function parseEnvelope(value: unknown): { v: number; data: unknown } | string {
  const body = record(value);
  if (!body || body.$forge !== "doc" || !("data" in body)) return 'expected { "$forge": "doc", "v": <version>, "data": ... }';
  if (!Number.isInteger(body.v) || Number(body.v) < 0) return "v must be a whole number";
  if (Number(body.v) > CURRENT_VERSION) return `version ${body.v} is newer than this server reads (${CURRENT_VERSION})`;
  return { v: Number(body.v), data: body.data };
}

export const isJson = (request: Request) => /^application\/json\b/i.test(request.headers.get("content-type") ?? "");

function randomHex(bytes: number) {
  const b = crypto.getRandomValues(new Uint8Array(bytes));
  return Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");
}

/** Compares without stopping at the first difference. */
export function sameSecret(a: string, b: string) {
  let diff = a.length ^ b.length;
  for (let i = 0; i < Math.max(a.length, b.length); i++) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

function cookie(request: Request, name: string) {
  for (const part of (request.headers.get("cookie") ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

/** A fresh session token and its Set-Cookie header (HttpOnly, SameSite=Strict, /api/docs only). */
export function newSession(request: Request) {
  const token = randomHex(32);
  set(SESSION_PREFIX + token, { scope: "docs" }, { ttl: SESSION_SECONDS });
  const secure = new URL(request.url).protocol === "https:" || request.headers.get("x-forwarded-proto") === "https";
  return `${SESSION_COOKIE}=${token}; Path=/api/docs; Max-Age=${SESSION_SECONDS}; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
}

/**
 * `null` when the request may use the document API: a live session cookie, or (for scripts)
 * `Authorization: Bearer $DOC_API_TOKEN`. Otherwise the error response to send.
 */
export function authorize(request: Request, env: ForgeContext["env"]): Response | null {
  const token = env.DOC_API_TOKEN;
  if (!token) return json({ error: "document sync is not configured (set DOC_API_TOKEN and DOC_PASSCODE)" }, 503);
  const bearer = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
  if (bearer) {
    const client = clientKey(request, env);
    if (tooManyFailures(client)) return braked();
    if (sameSecret(bearer, token)) return null;
    tooManyFailures(client, true);
    return json({ error: "wrong token" }, 401);
  }
  const session = cookie(request, SESSION_COOKIE);
  if (session && /^[0-9a-f]{64}$/.test(session) && record(get(SESSION_PREFIX + session))?.scope === "docs") return null;
  return json({ error: "sign in first: POST /api/docs/session" }, 401);
}

/** Wrong passcodes or tokens one client may send per minute before it gets 429s. */
export const MAX_FAILURES = 20;
const FAIL_WINDOW_MS = 60_000;

/**
 * Who is guessing: the TCP peer (`request.remoteAddress`). `x-forwarded-for` is ignored unless
 * `DOC_TRUST_PROXY=1` says a proxy you run sits in front; then its last hop (the one the proxy added) counts.
 */
export function clientKey(request: Request, env: ForgeContext["env"]) {
  if (env.DOC_TRUST_PROXY === "1") {
    const hop = (request.headers.get("x-forwarded-for") ?? "").split(",").pop()?.trim();
    if (hop) return hop;
  }
  return request.remoteAddress ?? "unknown";
}

/**
 * A brake on guessing, per client: `true` once it has failed MAX_FAILURES times in its current
 * one-minute window. Pass `fail` to record a failure. Check before comparing secrets.
 */
export function tooManyFailures(client: string, fail = false) {
  const key = `docs:fail:${client}`;
  const now = Date.now();
  const entry = record(get(key));
  const live = entry && Number(entry.reset) > now ? entry : null;
  const count = live ? Number(live.count) : 0;
  const reset = live ? Number(live.reset) : now + FAIL_WINDOW_MS;
  if (fail) set(key, { count: count + 1, reset }, { ttl: Math.max(1, Math.ceil((reset - now) / 1000)) });
  return count >= MAX_FAILURES;
}

export const braked = () => json({ error: "too many failed attempts; try again in a minute" }, 429, { "retry-after": "60" });
