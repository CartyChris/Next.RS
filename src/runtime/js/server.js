// Server runtime: bundled with the app, driven by the Rust host.
//
// Requests (per id): head(json) → write(chunk)* | pipe(handle) → end().
// Entry points, registered once with host.serve (never globals: app code cannot reach them):
// dispatch(id, json, body) per request.
// Aborts: Rust calls abort(id) when the client left or the request timed out;
//         the request's AbortSignal (ctx.signal, request.signal, React's render) fires.
// Sockets: Rust calls socket("open" | "message" | "close", sid, a, b).
//          Every socket for one URL path lives on the same worker, so a route's
//          module-level state is a consistent room.
import { host } from "./host-ref.js";
import { rt, resolveMeta } from "./shared.js";

rt.server = true;

// Captured at load, before any request runs: app code that later patches these globals or
// built-ins does not see other requests go by.
const { MapGet, MapSet, MapDelete, JSONParse, JSONStringify, ObjectDefineProperty, replaceAll } = host.intrinsics;
const { isBytes, isResponse, responseJson, headerPairs, searchOf, streamReader, cancelStream } = host.intrinsics;
const { Request, URL, AbortController } = globalThis;
const logError = globalThis.console.error;

const ESCAPES = { __proto__: null, "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" };
const escapeHtml = (s) => {
  s = String(s);
  let out = "";
  for (let i = 0; i < s.length; i++) out += ESCAPES[s[i]] ?? s[i];
  return out;
};
// JSON that is safe inside a <script> element.
const scriptJson = (value) => replaceAll(JSONStringify(value), "<", "\\u003c");
// Write a body (string, bytes, a runtime stream or another async iterable) chunk by chunk.
const writeAll = async (out, body) => {
  if (typeof body === "string" || isBytes(body)) return out.write(body);
  const read = streamReader(body);
  if (!read) {
    for await (const chunk of body) await out.write(chunk);
    return;
  }
  try {
    for (let r = await read(); !r.done; r = await read()) await out.write(r.value);
  } catch (e) {
    cancelStream(body, e).catch(() => {});
    throw e;
  }
};
const env = new Proxy({}, { get: (_, key) => (typeof key === "string" ? host.env(key) : undefined) });
const closed = () => Object.assign(new Error("client disconnected"), { __forge: "closed" });
const encode = (m) => (typeof m === "string" || m instanceof Uint8Array ? m : JSONStringify(m));

export function createServer({ routes, apis, notFound, renderers, dev, links = "history" }) {
  rt.mode = links;
  const pages = new Map(routes.map((r) => [r.id, r]));
  if (notFound) MapSet(pages, notFound.id, notFound);
  const apiById = new Map(apis.map((a) => [a.id, a]));
  renderers = {
    vanilla: async (state) =>
      (await state.mod.page.render?.({ params: state.params, data: state.data, pathname: state.pathname, search: state.search })) ?? "",
    ...renderers,
  };

  const context = (req, signal, body) => {
    const url = new URL(req.url);
    const request = new Request(req.url, { method: req.method, headers: req.headers, body: body ?? null, signal });
    // The TCP peer's IP (API and socket routes); null when unknown. Forwarded headers are never consulted.
    ObjectDefineProperty(request, "remoteAddress", { value: req.remoteAddress ?? null, enumerable: true });
    return { params: req.params, url, searchParams: url.searchParams, request, signal, env };
  };

  // → { data } | { redirect, status } | { notFound }
  async function load(route, req, signal) {
    if (!route.loader?.loader) return { data: null };
    try {
      return { data: (await route.loader.loader(context(req, signal))) ?? null };
    } catch (e) {
      if (e?.__forge === "redirect") return { redirect: e.location, status: e.status };
      if (e?.__forge === "not-found") return { notFound: true };
      throw e;
    }
  }

  async function page(req, out, signal) {
    let route = MapGet(pages, req.route);
    let status = 200;
    let params = req.params;
    let res = route ? await load(route, req, signal) : { notFound: true };
    if (res.redirect) return out.head({ status: res.status, headers: [["location", res.redirect]] });
    if (res.notFound) {
      if (!notFound) return out.head({ status: 404, builtin: "not-found" });
      [route, status, params, res] = [notFound, 404, {}, { data: null }];
    }
    const ssr = !!route.mod;
    const boot = scriptJson({ schemaVersion: 1, route: route.id, params, data: res.data, pathname: req.pathname, ssr });
    if (!ssr) return out.head({ status, page: { meta: {}, boot, route: route.id, ssr } });
    const search = searchOf(req.url);
    const state = { route: route.id, kind: route.kind, params, data: res.data, pathname: req.pathname, search, mod: route.mod };
    const meta = resolveMeta([...route.mod.layouts, route.mod.page], state);
    // Render the shell first: if it throws we can still answer with a clean 500.
    const body = await renderers[route.kind](state, { nonce: req.nonce, stream: req.stream, signal });
    out.head({ status, page: { meta, boot, route: route.id, ssr } });
    await writeAll(out, body);
  }

  async function data(req, out, signal) {
    const res = await load(MapGet(pages, req.route), req, signal);
    const payload = res.redirect ? { redirect: res.redirect } : res.notFound ? { notFound: true } : { data: res.data };
    out.head({ status: 200, headers: [["content-type", "application/json; charset=utf-8"]] });
    await out.write(JSONStringify(payload));
  }

  async function api(req, out, signal, body) {
    const mod = MapGet(apiById, req.route).mod;
    const handler = mod[req.method] ?? (req.method === "HEAD" ? mod.GET : undefined);
    if (typeof handler !== "function") {
      const allow = Object.keys(mod).filter((k) => /^[A-Z]+$/.test(k)).join(", ");
      return out.head({ status: 405, headers: [["allow", allow]] });
    }
    const ctx = context(req, signal, body);
    let res = await handler(ctx.request, ctx);
    if (!isResponse(res)) res = responseJson(res ?? null);
    out.head({ status: res.status, headers: headerPairs(res.headers) ?? [...res.headers] });
    const b = res._body;
    if (b == null) return;
    // An untouched upstream body: Rust streams it directly.
    if (typeof b === "string" || isBytes(b) || !out.pipe(b)) await writeAll(out, b);
  }

  // Prerender support: the concrete params a dynamic route should be built for.
  async function paths(req, out) {
    const list = (await MapGet(pages, req.route)?.loader?.staticParams?.()) ?? [];
    out.head({ status: 200, headers: [["content-type", "application/json"]] });
    await out.write(JSONStringify(list));
  }

  const kinds = { page, data, api, paths };
  const controllers = new Map();

  const abort = (id) => {
    const c = MapGet(controllers, id);
    MapDelete(controllers, id);
    c?.abort(Object.assign(new Error("request aborted: client disconnected or timed out"), { name: "AbortError" }));
  };

  const dispatch = (id, json, body) => {
    let sent = false;
    const controller = new AbortController();
    MapSet(controllers, id, controller);
    const out = {
      head: (o) => ((sent = true), host.head(id, JSONStringify(o))),
      // Resolves when the client can take more; throws if it went away (stops rendering).
      async write(chunk) {
        const r = host.write(id, chunk);
        if (r === 2) throw closed();
        if (r === 1) await host.op((o) => host.drain(o, id));
      },
      pipe: (stream) => host.pipeBody(id, stream),
    };
    (async () => {
      try {
        const req = JSONParse(json);
        await kinds[req.kind](req, out, controller.signal, body);
      } catch (e) {
        // A request that ran out of heap answers 500, then the worker is rebuilt.
        if (e?.name === "InternalError" && e?.message === "out of memory") host.oom();
        if (e?.__forge === "closed" || controller.signal.aborted) return;
        logError(e);
        if (!sent) {
          const detail = dev ? `${e?.name ?? "Error"}: ${e?.message ?? e}\n${e?.stack ?? ""}` : "Internal Server Error";
          out.head({ status: 500, headers: [["content-type", "text/html; charset=utf-8"]] });
          await out.write(`<!doctype html><title>Server error</title><pre>${escapeHtml(detail)}</pre>`).catch(() => {});
        }
      } finally {
        MapDelete(controllers, id);
        host.end(id);
      }
    })();
  };

  // ---- WebSockets ----
  const sockets = new Map();
  const decode = (data, binary) => {
    if (binary) return data;
    try {
      return JSONParse(data);
    } catch {
      return data;
    }
  };
  const guard = (ws, fn) => {
    try {
      const r = fn();
      if (r && typeof r.then === "function") r.catch((e) => fail(ws, e));
    } catch (e) {
      fail(ws, e);
    }
  };
  const fail = (ws, e) => {
    logError(e);
    host.wsClose(ws.id, 1011, dev ? String(e?.message ?? e).slice(0, 120) : "server error");
  };

  const socket = (kind, sid, a, b) => {
    if (kind === "open") {
      const req = JSONParse(a);
      const handlers = MapGet(apiById, req.route)?.mod.socket;
      if (!handlers) return host.wsClose(sid, 1011, "route has no socket handler");
      const ctx = context(req);
      const ws = {
        id: sid,
        params: req.params,
        url: ctx.url,
        /** Per-connection state for your handlers. */
        data: {},
        send: (msg) => host.wsSend(sid, encode(msg)),
        close: (code = 1000, reason = "") => host.wsClose(sid, code, reason),
        subscribe: (topic) => host.subscribe(sid, topic),
        unsubscribe: (topic) => host.unsubscribe(sid, topic),
        /** Send to every subscriber of `topic` except this socket. */
        publish: (topic, msg) => host.publish(topic, encode(msg), sid),
      };
      MapSet(sockets, sid, { ws, handlers, ctx });
      guard(ws, () => handlers.open?.(ws, ctx));
    } else if (kind === "message") {
      const s = MapGet(sockets, sid);
      if (s) guard(s.ws, () => s.handlers.message?.(s.ws, decode(a, b), s.ctx));
    } else {
      const s = MapGet(sockets, sid);
      MapDelete(sockets, sid);
      if (s) guard(s.ws, () => s.handlers.close?.(s.ws, a, b));
    }
  };

  host.serve(dispatch, abort, socket);
}
