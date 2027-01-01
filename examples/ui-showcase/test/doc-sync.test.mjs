import assert from "node:assert/strict";
import { test } from "node:test";

// doc-sync.ts has no forge:* or DOM imports; Node strips the types.
const { createDocSync } = await import("../app/_lib/doc-sync.ts");

/** Test double: an in-memory /api/docs server with the real API's status codes. */
function fakeServer({ passcode = "pw", configured = true } = {}) {
  const docs = new Map();
  let rev = 0;
  const server = {
    up: true,
    signedIn: false,
    calls: [],
    docs,
    /** Another client writes the document behind our back. */
    write(id, data) {
      const etag = `"${++rev}"`;
      docs.set(id, { v: 1, data, etag });
      return etag;
    },
    async fetch(url, init = {}) {
      const method = init.method ?? "GET";
      const headers = new Headers(init.headers);
      server.calls.push({ url, method, headers, body: init.body, credentials: init.credentials });
      if (!server.up) throw new TypeError("Failed to fetch");
      const reply = (status, body, extra = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...extra } });
      if (!configured) return reply(503, { error: "document sync is not configured (set DOC_API_TOKEN and DOC_PASSCODE)" });
      if (url === "/api/docs/session") {
        if (JSON.parse(init.body).passcode !== passcode) return reply(401, { error: "wrong passcode" });
        server.signedIn = true;
        return reply(200, { ok: true });
      }
      if (!server.signedIn) return reply(401, { error: "sign in first" });
      const id = url.split("/").pop();
      const doc = docs.get(id);
      if (method === "GET") return doc ? reply(200, doc, { etag: doc.etag }) : reply(404, { error: "no such document" });
      if (doc && headers.get("if-match") !== doc.etag) return reply(412, { error: "conflict", ...doc });
      const envelope = JSON.parse(init.body);
      const etag = server.write(id, envelope.data);
      return reply(200, { v: 1, etag });
    },
  };
  return server;
}

function memoryStorage() {
  const m = new Map();
  return { m, getItem: (k) => (m.has(k) ? m.get(k) : null), setItem: (k, v) => void m.set(k, String(v)), removeItem: (k) => void m.delete(k) };
}

function setup({ online = true, signedIn = true, storage = memoryStorage() } = {}) {
  const server = fakeServer();
  server.signedIn = signedIn;
  const net = { online };
  const sync = createDocSync({ id: "relay", version: 1, fetch: server.fetch, storage, online: () => net.online });
  return { server, net, sync, storage };
}

test("saves when connected, with an envelope and the cookie only", async () => {
  const { server, sync } = setup();
  await sync.start({ n: 1 });
  assert.equal(sync.state().status, "synced");
  assert.deepEqual(server.docs.get("relay").data, { n: 1 });
  await sync.save({ n: 2 });
  assert.deepEqual(server.docs.get("relay").data, { n: 2 });
  const puts = server.calls.filter((c) => c.method === "PUT");
  assert.equal(puts.length, 2);
  assert.equal(puts[0].headers.get("if-match"), null, "first write creates");
  assert.equal(puts[1].headers.get("if-match"), '"1"', "then If-Match the last etag");
  assert.deepEqual(JSON.parse(puts[1].body), { $forge: "doc", v: 1, data: { n: 2 } });
  for (const call of server.calls) {
    assert.equal(call.headers.get("authorization"), null, "never a token header");
    assert.equal(call.credentials, "same-origin");
  }
});

test("an unchanged document is not written again", async () => {
  const { server, sync } = setup();
  await sync.start({ n: 1 });
  await sync.save({ n: 1 });
  assert.equal(server.calls.filter((c) => c.method === "PUT").length, 1);
});

test("offline queues the latest state in storage and flushes it with If-Match on reconnect", async () => {
  const { server, net, sync, storage } = setup();
  await sync.start({ n: 1 });
  net.online = false;
  await sync.save({ n: 2 });
  await sync.save({ n: 3 });
  assert.equal(sync.state().status, "offline");
  assert.deepEqual(JSON.parse(storage.m.get("forge:docsync:relay")).queued, { $forge: "doc", v: 1, data: { n: 3 } });
  assert.deepEqual(server.docs.get("relay").data, { n: 1 });

  // navigator.onLine can lie: a failed fetch also queues.
  net.online = true;
  server.up = false;
  await sync.save({ n: 4 });
  assert.equal(sync.state().status, "offline");

  server.up = true;
  await sync.flush();
  assert.equal(sync.state().status, "synced");
  assert.deepEqual(server.docs.get("relay").data, { n: 4 });
  assert.equal(server.calls.at(-1).headers.get("if-match"), '"1"');
  assert.equal(JSON.parse(storage.m.get("forge:docsync:relay")).queued, undefined);
});

test("a queue survives a reload and flushes on start", async () => {
  const storage = memoryStorage();
  const first = setup({ storage });
  await first.sync.start({ n: 1 });
  first.net.online = false;
  await first.sync.save({ n: 9 });
  const server = first.server;
  const again = createDocSync({ id: "relay", version: 1, fetch: server.fetch, storage, online: () => true });
  await again.start({ n: 9 });
  assert.equal(again.state().status, "synced");
  assert.deepEqual(server.docs.get("relay").data, { n: 9 });
});

test("412 keeps both copies; Keep mine overwrites with the server etag", async () => {
  const { server, sync } = setup();
  await sync.start({ n: 1 });
  server.write("relay", { n: "theirs" });
  await sync.save({ n: "mine" });
  const state = sync.state();
  assert.equal(state.status, "conflict");
  assert.deepEqual(state.conflict, { local: { n: "mine" }, server: { n: "theirs" } });
  await sync.save({ n: "mine, edited" }); // edits during a conflict wait
  assert.deepEqual(server.docs.get("relay").data, { n: "theirs" });
  assert.deepEqual(sync.state().conflict.local, { n: "mine, edited" });
  await sync.keepMine();
  assert.equal(sync.state().status, "synced");
  assert.deepEqual(server.docs.get("relay").data, { n: "mine, edited" });
});

test("Use server returns the server copy and drops the queue", async () => {
  const { server, sync, storage } = setup();
  await sync.start({ n: 1 });
  server.write("relay", { n: "theirs" });
  await sync.save({ n: "mine" });
  assert.deepEqual(sync.useServer(), { n: "theirs" });
  assert.equal(sync.state().status, "synced");
  assert.equal(JSON.parse(storage.m.get("forge:docsync:relay")).queued, undefined);
  // The app applies it and saves: same content, so nothing is written.
  const puts = () => server.calls.filter((c) => c.method === "PUT").length;
  const before = puts();
  await sync.save({ n: "theirs" });
  assert.equal(puts(), before);
  // The next real edit goes on top of the server's etag.
  await sync.save({ n: "next" });
  assert.deepEqual(server.docs.get("relay").data, { n: "next" });
});

test("on start, a server copy that differs from the local one is a conflict", async () => {
  const { server, sync } = setup();
  server.write("relay", { n: "server" });
  await sync.start({ n: "local" });
  assert.deepEqual(sync.state().conflict, { local: { n: "local" }, server: { n: "server" } });
});

test("signed out until a passcode opens a session, then it syncs", async () => {
  const { server, sync } = setup({ signedIn: false });
  await sync.start({ n: 1 });
  assert.equal(sync.state().status, "signed-out");
  assert.equal(await sync.signIn("wrong"), false);
  assert.equal(sync.state().status, "signed-out");
  assert.match(sync.state().error ?? "", /passcode/);
  assert.equal(await sync.signIn("pw"), true);
  assert.equal(sync.state().status, "synced");
  assert.deepEqual(server.docs.get("relay").data, { n: 1 });
});

test("listeners hear every state change; parse validates the server copy", async () => {
  const server = fakeServer();
  server.signedIn = true;
  server.write("relay", { n: "bad" });
  const seen = [];
  const sync = createDocSync({
    id: "relay", version: 1, fetch: server.fetch, storage: memoryStorage(), online: () => true,
    parse: (data) => ({ n: typeof data?.n === "number" ? data.n : 0 }),
  });
  const stop = sync.subscribe((s) => seen.push(s.status));
  await sync.start({ n: 0 });
  stop();
  assert.equal(sync.state().status, "synced", "parsed server copy equals local");
  assert.ok(seen.includes("saving") && seen.at(-1) === "synced");
});

test("a server copy newer than the app is an error, not data", async () => {
  const server = fakeServer();
  server.signedIn = true;
  server.docs.set("relay", { v: 7, data: {}, etag: '"x"' });
  const sync = createDocSync({ id: "relay", version: 1, fetch: server.fetch, storage: memoryStorage(), online: () => true });
  await sync.start({});
  assert.equal(sync.state().status, "error");
  assert.match(sync.state().error ?? "", /version 7/);
});

test("a server without sync configured stops sync: later edits stay local and send nothing", async () => {
  const server = fakeServer({ configured: false });
  const storage = memoryStorage();
  const sync = createDocSync({ id: "relay", version: 1, fetch: server.fetch, storage, online: () => true });
  await sync.start({ n: 1 });
  assert.equal(sync.state().status, "error");
  assert.match(sync.state().error ?? "", /not configured/);
  await sync.save({ n: 2 });
  await sync.save({ n: 3 });
  await sync.flush();
  assert.deepEqual(server.calls.map((c) => c.method), ["GET"], "one request, no retries");
  assert.deepEqual(JSON.parse(storage.m.get("forge:docsync:relay")).queued, { $forge: "doc", v: 1, data: { n: 3 } });
  assert.equal(sync.state().status, "error");
});

test("signed out, edits wait for the passcode instead of being refused one by one", async () => {
  const { server, sync } = setup({ signedIn: false });
  await sync.start({ n: 1 });
  await sync.save({ n: 2 });
  await sync.flush();
  assert.deepEqual(server.calls.map((c) => c.method), ["GET"]);
  assert.equal(await sync.signIn("pw"), true);
  assert.equal(sync.state().status, "synced");
  assert.deepEqual(server.docs.get("relay").data, { n: 2 });
});
