// Host prelude for the embedded engine. Runs once per worker, before the server bundle.
// It turns the raw `__host` ops into the web-standard globals server code expects:
// timers, console, TextEncoder/Decoder, URL, Headers/Request/Response, fetch, streams.
(() => {
  "use strict";
  const g = globalThis;
  const host = g.__host;
  delete g.__host;

  // Built-ins the runtime's own plumbing uses, captured before app code runs: app code that
  // patches `Map.prototype.get` or `JSON.parse` must not see other requests' data go by.
  const uncurry = (f) => Function.prototype.call.bind(f);
  const MapGet = uncurry(Map.prototype.get);
  const MapSet = uncurry(Map.prototype.set);
  const MapDelete = uncurry(Map.prototype.delete);
  const WeakMapGet = uncurry(WeakMap.prototype.get);
  const WeakMapSet = uncurry(WeakMap.prototype.set);
  const ArrayPush = uncurry(Array.prototype.push);
  const ArraySlice = uncurry(Array.prototype.slice);
  const ArrayFilter = uncurry(Array.prototype.filter);
  const ArrayIncludes = uncurry(Array.prototype.includes);
  const ArrayMap = uncurry(Array.prototype.map);
  const ArrayJoin = uncurry(Array.prototype.join);
  const ArrayShift = uncurry(Array.prototype.shift);
  const ArraySplice = uncurry(Array.prototype.splice);
  const ArrayFind = uncurry(Array.prototype.find);
  const ArrayFindIndex = uncurry(Array.prototype.findIndex);
  const ArraySome = uncurry(Array.prototype.some);
  const ArraySort = uncurry(Array.prototype.sort);
  const ArrayIsArray = Array.isArray;
  const StringIndexOf = uncurry(String.prototype.indexOf);
  const StringSlice = uncurry(String.prototype.slice);
  const StringToLowerCase = uncurry(String.prototype.toLowerCase);
  const StringToUpperCase = uncurry(String.prototype.toUpperCase);
  const BytesSet = uncurry(Object.getPrototypeOf(Uint8Array.prototype).set);
  const typedArrayTag = uncurry(Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag).get);
  const isBytes = (v) => typedArrayTag(v) === "Uint8Array";
  const isView = ArrayBuffer.isView;
  const ObjectEntries = Object.entries;
  const ObjectDefineProperty = Object.defineProperty;
  const decodeURIComponent = g.decodeURIComponent;
  const encodeURIComponent = g.encodeURIComponent;
  const PromiseThen = uncurry(g.Promise.prototype.then);
  const JSONParse = JSON.parse;
  const JSONStringify = JSON.stringify;
  // `s` with every `from` replaced by `to`, without String/RegExp methods app code can patch.
  const replaceAll = (s, from, to) => {
    let out = "", at = 0, i;
    while ((i = StringIndexOf(s, from, at)) >= 0) {
      out += StringSlice(s, at, i) + to;
      at = i + from.length;
    }
    return out + StringSlice(s, at);
  };
  // Every `await` and `then` looks these up: locked, so app code cannot watch other requests'
  // promises settle by replacing them.
  for (const [o, k] of [[g.Promise.prototype, "then"], [g.Promise.prototype, "constructor"], [g.Promise, Symbol.species]]) {
    const d = Object.getOwnPropertyDescriptor(o, k);
    if ("value" in d) d.writable = false;
    d.configurable = false;
    ObjectDefineProperty(o, k, d);
  }

  // The entry points Rust calls (dispatch, abort, socket). The server runtime registers them
  // once through `host.serve`; Rust reaches them only through `__forge_entry`, which it takes
  // off the global object before the bundle runs, so app code can neither see nor wrap them.
  let entry = null;
  const serve = (dispatch, abort, socket) => {
    if (entry) throw new TypeError("forge: the request handler is already registered");
    entry = { __proto__: null, dispatch, abort, socket };
  };
  g.__forge_entry = (kind, a, b, c, d) => {
    if (kind === "ready") return entry !== null && typeof entry.dispatch === "function";
    const f = entry?.[kind];
    if (typeof f === "function") f(a, b, c, d);
  };

  // The server runtime claims the raw ops exactly once; app code never sees them.
  g.__forge_take_host = () => {
    delete g.__forge_take_host;
    host.op = op;
    host.serve = serve;
    host.pipeBody = pipeBody;
    host.intrinsics = {
      MapGet,
      MapSet,
      MapDelete,
      JSONParse,
      JSONStringify,
      ObjectDefineProperty,
      replaceAll,
      isBytes,
      isResponse,
      responseJson,
      headerPairs,
      searchOf,
      streamReader,
      cancelStream,
    };
    return host;
  };

  // ---- async ops: Rust resolves them by id --------------------------------
  // Captured now: app code that replaces the global cannot see or steer op promises.
  const Promise = g.Promise;
  const PromiseResolve = Promise.resolve.bind(Promise);
  const PromiseReject = Promise.reject.bind(Promise);
  const pending = new Map();
  let opSeq = 0;
  // `start` registers the op in Rust and throws if the host refuses it (capabilities).
  const op = (start) => {
    const id = ++opSeq;
    start(id);
    return new Promise((resolve, reject) => MapSet(pending, id, [resolve, reject]));
  };
  // Give up on an in-flight op: its promise rejects now and Rust drops the late result.
  const abortOp = (id, reason) => {
    const p = MapGet(pending, id);
    if (!p) return;
    MapDelete(pending, id);
    host.cancel(id);
    p[1](reason);
  };
  // Rust takes these (and `__forge_entry`) off the global object before the server bundle runs.
  g.__forge_resolve = (id, ok, value) => {
    const p = MapGet(pending, id);
    if (!p) return;
    MapDelete(pending, id);
    if (ok) p[0](value);
    else p[1](new Error(value));
  };

  // ---- macrotasks + timers -------------------------------------------------
  // Each task remembers the owner (request) that queued it; Rust runs them one at a time.
  let tasks = [];
  let head = 0;
  const queue = (fn) => void ArrayPush(tasks, [host.owner(), fn]);
  g.__forge_tick = () => (head < tasks.length ? tasks[head][0] : null);
  g.__forge_run = () => {
    const task = tasks[head];
    tasks[head++] = undefined;
    if (head === tasks.length) {
      tasks = [];
      head = 0;
    }
    try {
      task[1]();
    } catch (e) {
      g.console.error(e);
    }
  };
  const timers = new Map(); // timer id -> [pending op id (0: queued as a task), owner tag]
  const timerOf = new Map(); // op id -> timer id
  // The request that owned these ops ended: timers never fire, other ops reject. With `keep`
  // (live request tags), queued tasks of every other request are dropped too.
  g.__forge_forget = (ids, keep) => {
    for (let i = 0; i < ids.length; i++) {
      const o = ids[i];
      const p = MapGet(pending, o);
      MapDelete(pending, o);
      const t = MapGet(timerOf, o);
      if (t !== undefined) {
        MapDelete(timerOf, o);
        if (MapGet(timers, t)?.[0] === o) MapDelete(timers, t);
      } else p?.[1](Object.assign(new Error("cancelled: the request that started this work has ended"), { name: "AbortError" }));
    }
    if (keep) {
      tasks = ArrayFilter(ArraySlice(tasks, head), (t) => t[0] === 0 || ArrayIncludes(keep, t[0]));
      head = 0;
    }
  };
  let timerSeq = 0;
  const sleep = (id, ms, who) => {
    let o;
    const p = op((x) => host.timer((o = x), ms));
    MapSet(timers, id, [o, who]);
    MapSet(timerOf, o, id);
    return PromiseThen(p, () => MapDelete(timerOf, o));
  };
  g.setTimeout = (fn, ms = 0, ...args) => {
    const id = ++timerSeq;
    ms = +ms || 0;
    const fire = () => MapDelete(timers, id) && fn(...args);
    if (ms > 0) PromiseThen(sleep(id, ms, host.owner()), fire);
    else {
      MapSet(timers, id, [0, host.owner()]);
      queue(fire);
    }
    return id;
  };
  g.setInterval = (fn, ms = 0, ...args) => {
    const id = ++timerSeq;
    const every = Math.max(1, +ms || 0);
    const who = host.owner();
    const tick = () => {
      if (MapGet(timers, id) === undefined) return;
      arm();
      fn(...args);
    };
    const arm = () => PromiseThen(sleep(id, every, who), tick);
    arm();
    return id;
  };
  // Timer ids are guessable: a request clears its own and module-level timers, not another's.
  g.clearTimeout = g.clearInterval = (id) => {
    const t = MapGet(timers, id);
    if (t === undefined) return;
    const o = t[0];
    const done = o ? host.cancel(o) : 2; // 1 cancelled, 0 refused, 2 not running in Rust
    if (done === 0 || (done === 2 && t[1] !== 0 && t[1] !== host.owner())) return;
    MapDelete(timers, id);
    if (o) {
      MapDelete(timerOf, o);
      MapDelete(pending, o);
    }
  };
  g.queueMicrotask ??= (fn) => void Promise.resolve().then(fn);
  g.MessageChannel = class MessageChannel {
    constructor() {
      const port = (other) => ({ onmessage: null, postMessage: (data) => queue(() => other().onmessage?.({ data })) });
      this.port1 = port(() => this.port2);
      this.port2 = port(() => this.port1);
    }
  };

  // ---- console / performance / crypto -------------------------------------
  const show = (v) => {
    if (typeof v === "string") return v;
    if (v instanceof Error) return `${v.name}: ${v.message}\n${v.stack ?? ""}`.trimEnd();
    try {
      return JSONStringify(v) ?? String(v);
    } catch {
      return String(v);
    }
  };
  const log = (level) => (...args) => host.log(level, ArrayJoin(ArrayMap(args, show), " "));
  g.console = { log: log(0), info: log(0), debug: log(0), warn: log(1), error: log(2), trace: log(0) };
  // FORGE_SEED: the wall clock starts at a fixed epoch and advances in real time.
  const epoch = host.epoch();
  if (epoch != null) {
    const RealDate = g.Date;
    const now = () => Math.floor(epoch + host.now());
    RealDate.now = now;
    g.Date = new Proxy(RealDate, {
      construct: (target, args, newTarget) => Reflect.construct(target, args.length ? args : [now()], newTarget),
      apply: () => new RealDate(now()).toString(),
    });
  }
  g.performance = { now: () => host.now(), timeOrigin: epoch ?? Date.now() };
  g.crypto = {
    getRandomValues(a) {
      BytesSet(new Uint8Array(a.buffer, a.byteOffset, a.byteLength), host.random(a.byteLength));
      return a;
    },
    // Built by hand: the id must not pass through Number/String/Array methods app code can patch.
    randomUUID() {
      const b = host.random(16);
      b[6] = (b[6] & 15) | 64;
      b[8] = (b[8] & 63) | 128;
      const hex = "0123456789abcdef";
      let h = "";
      for (let i = 0; i < 16; i++) h += (i === 4 || i === 6 || i === 8 || i === 10 ? "-" : "") + hex[b[i] >> 4] + hex[b[i] & 15];
      return h;
    },
  };

  // ---- text encoding --------------------------------------------------------
  const view = (v) => (isBytes(v) ? v : isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(v));
  // Bytes at the end of `b` that start a UTF-8 sequence which is not complete yet.
  const incompleteTail = (b) => {
    for (let i = 1; i <= Math.min(3, b.length); i++) {
      const c = b[b.length - i];
      if ((c & 0xc0) === 0x80) continue;
      const need = c >= 0xf0 ? 4 : c >= 0xe0 ? 3 : c >= 0xc0 ? 2 : 1;
      return i < need ? i : 0;
    }
    return 0;
  };
  g.TextEncoder = class TextEncoder {
    get encoding() {
      return "utf-8";
    }
    encode(s = "") {
      return host.encode(String(s));
    }
    // Whole characters only; `read` counts UTF-16 code units, lone surrogates become U+FFFD.
    encodeInto(s, dest) {
      s = String(s);
      let read = 0;
      let written = 0;
      for (const ch of s) {
        let c = ch.codePointAt(0);
        if (c >= 0xd800 && c <= 0xdfff) c = 0xfffd;
        const n = c < 0x80 ? 1 : c < 0x800 ? 2 : c < 0x10000 ? 3 : 4;
        if (written + n > dest.length) break;
        if (n === 1) dest[written] = c;
        else if (n === 2) (dest[written] = 0xc0 | (c >> 6)), (dest[written + 1] = 0x80 | (c & 63));
        else if (n === 3) (dest[written] = 0xe0 | (c >> 12)), (dest[written + 1] = 0x80 | ((c >> 6) & 63)), (dest[written + 2] = 0x80 | (c & 63));
        else (dest[written] = 0xf0 | (c >> 18)), (dest[written + 1] = 0x80 | ((c >> 12) & 63)), (dest[written + 2] = 0x80 | ((c >> 6) & 63)), (dest[written + 3] = 0x80 | (c & 63));
        written += n;
        read += ch.length;
      }
      return { read, written };
    }
  };
  g.TextDecoder = class TextDecoder {
    #rest = null;
    get encoding() {
      return "utf-8";
    }
    decode(input, opts) {
      let b = input == null ? new Uint8Array(0) : view(input);
      if (this.#rest) {
        const joined = new Uint8Array(this.#rest.length + b.length);
        joined.set(this.#rest);
        joined.set(b, this.#rest.length);
        b = joined;
        this.#rest = null;
      }
      if (opts?.stream) {
        const cut = incompleteTail(b);
        if (cut) {
          this.#rest = b.slice(b.length - cut);
          b = b.subarray(0, b.length - cut);
        }
      }
      return host.decode(b);
    }
  };

  const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  g.btoa = (s) => {
    s = String(s);
    let out = "";
    for (let i = 0; i < s.length; i += 3) {
      const a = s.charCodeAt(i), b = s.charCodeAt(i + 1), c = s.charCodeAt(i + 2);
      if (a > 255 || b > 255 || c > 255) throw new Error("btoa: character out of Latin1 range");
      const n = (a << 16) | ((b || 0) << 8) | (c || 0);
      out += B64[n >> 18] + B64[(n >> 12) & 63] + (i + 1 < s.length ? B64[(n >> 6) & 63] : "=") + (i + 2 < s.length ? B64[n & 63] : "=");
    }
    return out;
  };
  g.atob = (s) => {
    s = String(s).replace(/[\s=]/g, "");
    let out = "";
    for (let i = 0; i < s.length; i += 4) {
      const n = (B64.indexOf(s[i]) << 18) | (B64.indexOf(s[i + 1]) << 12) | ((B64.indexOf(s[i + 2]) & 63) << 6) | (B64.indexOf(s[i + 3]) & 63);
      out += String.fromCharCode(n >> 16);
      if (i + 2 < s.length) out += String.fromCharCode((n >> 8) & 255);
      if (i + 3 < s.length) out += String.fromCharCode(n & 255);
    }
    return out;
  };

  // ---- URL ------------------------------------------------------------------
  // The runtime parses every request's URL with these, so they use only captured built-ins.
  const dec = (s) => {
    try {
      return decodeURIComponent(replaceAll(s, "+", " "));
    } catch {
      return s;
    }
  };
  const enc = (s) => replaceAll(encodeURIComponent(s), "%20", "+");
  let paramsString;
  class URLSearchParams {
    #l = [];
    static {
      paramsString = (q) => {
        const l = q.#l;
        let out = "";
        for (let i = 0; i < l.length; i++) out += (i ? "&" : "") + enc(l[i][0]) + "=" + enc(l[i][1]);
        return out;
      };
    }
    constructor(init = "") {
      if (typeof init === "string") {
        const s = init[0] === "?" ? StringSlice(init, 1) : init;
        for (let at = 0; at <= s.length; ) {
          let end = StringIndexOf(s, "&", at);
          if (end < 0) end = s.length;
          const part = StringSlice(s, at, end);
          at = end + 1;
          if (!part) continue;
          const i = StringIndexOf(part, "=");
          ArrayPush(this.#l, i < 0 ? [dec(part), ""] : [dec(StringSlice(part, 0, i)), dec(StringSlice(part, i + 1))]);
        }
      } else if (init) {
        for (const [k, v] of Symbol.iterator in init ? init : ObjectEntries(init)) ArrayPush(this.#l, [String(k), String(v)]);
      }
    }
    get size() {
      return this.#l.length;
    }
    append(k, v) {
      ArrayPush(this.#l, [String(k), String(v)]);
    }
    delete(k) {
      this.#l = ArrayFilter(this.#l, (e) => e[0] !== k);
    }
    get(k) {
      return ArrayFind(this.#l, (e) => e[0] === k)?.[1] ?? null;
    }
    getAll(k) {
      return ArrayMap(ArrayFilter(this.#l, (e) => e[0] === k), (e) => e[1]);
    }
    has(k) {
      return ArraySome(this.#l, (e) => e[0] === k);
    }
    set(k, v) {
      const i = ArrayFindIndex(this.#l, (e) => e[0] === k);
      if (i < 0) return this.append(k, v);
      this.#l = ArrayFilter(this.#l, (e, j) => j <= i || e[0] !== k);
      this.#l[i][1] = String(v);
    }
    sort() {
      ArraySort(this.#l, (a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
    }
    forEach(fn, self) {
      const l = ArraySlice(this.#l);
      for (let i = 0; i < l.length; i++) fn.call(self, l[i][1], l[i][0], this);
    }
    *entries() {
      const l = ArraySlice(this.#l);
      for (let i = 0; i < l.length; i++) yield [l[i][0], l[i][1]];
    }
    *keys() {
      const l = ArraySlice(this.#l);
      for (let i = 0; i < l.length; i++) yield l[i][0];
    }
    *values() {
      const l = ArraySlice(this.#l);
      for (let i = 0; i < l.length; i++) yield l[i][1];
    }
    [Symbol.iterator]() {
      return this.entries();
    }
    toString() {
      return paramsString(this);
    }
  }
  // An app may assign its own object to `url.searchParams`: then it is serialized its own way.
  const queryOf = (q) => {
    try {
      return paramsString(q);
    } catch {
      return String(q);
    }
  };
  let urlSearch, urlHref;
  const searchOf = (href) => urlSearch(new URL(href));
  class URL {
    #p;
    #ser; // serialization of the untouched query: the raw query is kept until searchParams changes
    static {
      urlSearch = (u) => {
        const s = queryOf(u.searchParams);
        if (s === u.#ser) return u.#p[8] === "?" ? "" : u.#p[8];
        return s ? `?${s}` : "";
      };
      urlHref = (u) => {
        const p = u.#p;
        const auth = p[2] ? `${p[2]}${p[3] ? `:${p[3]}` : ""}@` : "";
        const search = urlSearch(u);
        return p[4] ? `${p[1]}//${auth}${p[4]}${p[7]}${search}${p[9]}` : `${p[1]}${p[7]}${search}${p[9]}`;
      };
    }
    constructor(input, base) {
      const p = host.url(String(input), base == null ? undefined : String(base));
      if (!p) throw new TypeError(`Invalid URL: ${input}`);
      this.#p = p;
      const q = new URLSearchParams(p[8]);
      this.searchParams = q;
      this.#ser = paramsString(q);
    }
    static canParse(input, base) {
      return !!host.url(String(input), base == null ? undefined : String(base));
    }
    get protocol() {
      return this.#p[1];
    }
    get username() {
      return this.#p[2];
    }
    get password() {
      return this.#p[3];
    }
    get host() {
      return this.#p[4];
    }
    get hostname() {
      return this.#p[5];
    }
    get port() {
      return this.#p[6];
    }
    get pathname() {
      return this.#p[7];
    }
    set pathname(v) {
      v = String(v);
      this.#p[7] = v[0] === "/" ? v : `/${v}`;
    }
    get search() {
      return urlSearch(this);
    }
    set search(v) {
      v = String(v);
      this.#p[8] = v && v[0] !== "?" ? `?${v}` : v;
      const q = new URLSearchParams(v);
      this.searchParams = q;
      this.#ser = paramsString(q);
    }
    get hash() {
      return this.#p[9];
    }
    set hash(v) {
      v = String(v);
      this.#p[9] = v && v[0] !== "#" ? `#${v}` : v;
    }
    get origin() {
      return this.#p[10];
    }
    get href() {
      return urlHref(this);
    }
    toString() {
      return this.href;
    }
    toJSON() {
      return this.href;
    }
  }
  g.URL = URL;
  g.URLSearchParams = URLSearchParams;

  // ---- abort ----------------------------------------------------------------
  class AbortSignal {
    aborted = false;
    reason = undefined;
    onabort = null;
    #l = new Set();
    addEventListener(type, fn) {
      if (type === "abort") this.#l.add(fn);
    }
    removeEventListener(type, fn) {
      this.#l.delete(fn);
    }
    throwIfAborted() {
      if (this.aborted) throw this.reason;
    }
    _fire(reason) {
      if (this.aborted) return;
      this.aborted = true;
      this.reason = reason;
      for (const fn of [this.onabort, ...this.#l]) fn?.call(this, { type: "abort", target: this });
    }
    static abort(reason) {
      const s = new AbortSignal();
      s._fire(reason ?? new Error("AbortError"));
      return s;
    }
    static timeout(ms) {
      const s = new AbortSignal();
      g.setTimeout(() => s._fire(new Error("TimeoutError")), ms);
      return s;
    }
  }
  g.AbortSignal = AbortSignal;
  g.AbortController = class AbortController {
    signal = new AbortSignal();
    abort(reason) {
      this.signal._fire(reason ?? new Error("AbortError"));
    }
  };

  // ---- streams (the subset React, fetch and SSE code use) -------------------
  // Chunks of every request's bodies pass through here: only captured built-ins touch them.
  const settleAll = (waiters, f) => {
    const all = ArraySplice(waiters, 0);
    for (let i = 0; i < all.length; i++) f(all[i]);
  };
  let streamReader;
  class ReadableStream {
    #src;
    #q = [];
    #waiters = [];
    #state = 0; // 0 readable, 1 closed, 2 errored
    #err;
    #hwm;
    #started = false;
    #pulling = false;
    #again = false;
    #ctrl;
    _locked = false;

    static {
      // The runtime's own reader: what `getReader().read` does, without public methods.
      streamReader = (s) => {
        if (!(#q in s)) return null;
        if (s._locked) throw new TypeError("ReadableStream is locked");
        s._locked = true;
        return () => s.#read();
      };
    }

    constructor(src = {}, strategy = {}) {
      this.#src = src;
      this.#hwm = strategy.highWaterMark ?? 1;
      const self = this;
      this.#ctrl = {
        enqueue: (chunk) => {
          if (self.#state) return;
          const w = ArrayShift(self.#waiters);
          if (w) w.resolve({ done: false, value: chunk });
          else ArrayPush(self.#q, chunk);
          self.#pull();
        },
        close: () => {
          if (self.#state) return;
          self.#state = 1;
          if (!self.#q.length) settleAll(self.#waiters, (w) => w.resolve({ done: true, value: undefined }));
        },
        error: (e) => {
          if (self.#state) return;
          self.#state = 2;
          self.#err = e;
          self.#q = [];
          settleAll(self.#waiters, (w) => w.reject(e));
        },
        get desiredSize() {
          return self.#hwm - self.#q.length;
        },
      };
      Promise.resolve()
        .then(() => src.start?.(this.#ctrl))
        .then(() => {
          this.#started = true;
          this.#pull();
        }, this.#ctrl.error);
    }

    #pull() {
      if (this.#state || !this.#started || !this.#src.pull) return;
      if (!(this.#waiters.length || this.#hwm - this.#q.length > 0)) return;
      if (this.#pulling) {
        this.#again = true;
        return;
      }
      this.#pulling = true;
      Promise.resolve()
        .then(() => this.#src.pull(this.#ctrl))
        .then(() => {
          this.#pulling = false;
          if (this.#again) {
            this.#again = false;
            this.#pull();
          }
        }, this.#ctrl.error);
    }

    #read() {
      if (this.#q.length) {
        const value = ArrayShift(this.#q);
        if (this.#state === 1 && !this.#q.length) settleAll(this.#waiters, (w) => w.resolve({ done: true, value: undefined }));
        this.#pull();
        return PromiseResolve({ done: false, value });
      }
      if (this.#state === 1) return PromiseResolve({ done: true, value: undefined });
      if (this.#state === 2) return PromiseReject(this.#err);
      return new Promise((resolve, reject) => {
        ArrayPush(this.#waiters, { resolve, reject });
        this.#pull();
      });
    }

    get locked() {
      return this._locked;
    }
    cancel(reason) {
      if (this.#state) return Promise.resolve();
      this.#state = 1;
      this.#q = [];
      settleAll(this.#waiters, (w) => w.resolve({ done: true, value: undefined }));
      return Promise.resolve(this.#src.cancel?.(reason));
    }
    getReader() {
      if (this._locked) throw new TypeError("ReadableStream is locked");
      this._locked = true;
      return {
        read: () => this.#read(),
        cancel: (r) => this.cancel(r),
        releaseLock: () => {
          this._locked = false;
        },
      };
    }
    pipeThrough(transform) {
      (async () => {
        try {
          for await (const chunk of this) await transform.writable._write(chunk);
          await transform.writable._close();
        } catch (e) {
          transform.writable._abort(e);
        }
      })();
      return transform.readable;
    }
    async pipeTo(dest) {
      for await (const chunk of this) await dest._write(chunk);
      await dest._close();
    }
    [Symbol.asyncIterator]() {
      const reader = this.getReader();
      return {
        next: () => reader.read(),
        return: async (value) => {
          await reader.cancel();
          return { done: true, value };
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
    }
    static from(iterable) {
      const it = iterable[Symbol.asyncIterator]?.() ?? iterable[Symbol.iterator]();
      return new ReadableStream({
        async pull(c) {
          const { done, value } = await it.next();
          if (done) c.close();
          else c.enqueue(value);
        },
        cancel: (r) => it.return?.(r),
      });
    }
  }
  class TransformStream {
    constructor(t = {}) {
      let out;
      this.readable = new ReadableStream({ start: (c) => void (out = c) });
      const ctl = { enqueue: (v) => out.enqueue(v), error: (e) => out.error(e), terminate: () => out.close() };
      const w = {
        _write: async (chunk) => (t.transform ? t.transform(chunk, ctl) : ctl.enqueue(chunk)),
        _close: async () => {
          await t.flush?.(ctl);
          out.close();
        },
        _abort: (e) => out.error(e),
        getWriter: () => ({ write: w._write, close: w._close, abort: w._abort, releaseLock() {} }),
      };
      this.writable = w;
    }
  }
  const cancelStream = uncurry(ReadableStream.prototype.cancel);
  g.ReadableStream = ReadableStream;
  g.TransformStream = TransformStream;
  g.TextDecoderStream = class TextDecoderStream extends TransformStream {
    constructor() {
      const d = new g.TextDecoder();
      const push = (c, s) => s && c.enqueue(s);
      super({ transform: (chunk, c) => push(c, d.decode(chunk, { stream: true })), flush: (c) => push(c, d.decode()) });
    }
  };
  g.TextEncoderStream = class TextEncoderStream extends TransformStream {
    constructor() {
      super({ transform: (chunk, c) => c.enqueue(host.encode(String(chunk))) });
    }
  };

  // ---- fetch API ------------------------------------------------------------
  // Every request's headers and body pass through these classes, so the runtime reaches them
  // only through the private helpers below, never through methods app code can patch.
  let headerPairs, hasHeader, setHeader;
  const lower = (k) => StringToLowerCase(String(k));
  class Headers {
    #l = [];
    static {
      // null when `h` is not a Headers (an app may assign its own object).
      headerPairs = (h) => (h !== null && typeof h === "object" && #l in h ? ArrayMap(h.#l, (e) => [e[0], e[1]]) : null);
      hasHeader = (h, k) => ArraySome(h.#l, (e) => e[0] === k);
      setHeader = (h, k, v) => {
        h.#l = ArrayFilter(h.#l, (e) => e[0] !== k);
        ArrayPush(h.#l, [k, String(v)]);
      };
    }
    constructor(init) {
      if (!init) return;
      const add = (e) => ArrayPush(this.#l, [lower(e[0]), String(e[1])]);
      const pairs = headerPairs(init) ?? (ArrayIsArray(init) ? init : Symbol.iterator in init ? null : ObjectEntries(init));
      if (!pairs) for (const e of init) add(ArrayIsArray(e) ? e : [...e]);
      else for (let i = 0; i < pairs.length; i++) add(ArrayIsArray(pairs[i]) ? pairs[i] : [...pairs[i]]);
    }
    append(k, v) {
      ArrayPush(this.#l, [lower(k), String(v)]);
    }
    delete(k) {
      k = lower(k);
      this.#l = ArrayFilter(this.#l, (e) => e[0] !== k);
    }
    set(k, v) {
      setHeader(this, lower(k), v);
    }
    get(k) {
      k = lower(k);
      const v = ArrayMap(ArrayFilter(this.#l, (e) => e[0] === k), (e) => e[1]);
      return v.length ? ArrayJoin(v, ", ") : null;
    }
    has(k) {
      return hasHeader(this, lower(k));
    }
    getSetCookie() {
      return ArrayMap(ArrayFilter(this.#l, (e) => e[0] === "set-cookie"), (e) => e[1]);
    }
    forEach(fn, self) {
      const l = ArraySlice(this.#l);
      for (let i = 0; i < l.length; i++) fn.call(self, l[i][1], l[i][0], this);
    }
    *entries() {
      const l = ArraySlice(this.#l);
      for (let i = 0; i < l.length; i++) yield [l[i][0], l[i][1]];
    }
    *keys() {
      const l = ArraySlice(this.#l);
      for (let i = 0; i < l.length; i++) yield l[i][0];
    }
    *values() {
      const l = ArraySlice(this.#l);
      for (let i = 0; i < l.length; i++) yield l[i][1];
    }
    [Symbol.iterator]() {
      return this.entries();
    }
  }

  // Internal body forms: null | string | Uint8Array | ReadableStream.
  const toBody = (body, headers) => {
    const type = (t) => hasHeader(headers, "content-type") || setHeader(headers, "content-type", t);
    if (body == null) return null;
    if (typeof body === "string") return type("text/plain;charset=UTF-8"), body;
    if (isBytes(body)) return body;
    if (body instanceof URLSearchParams) return type("application/x-www-form-urlencoded;charset=UTF-8"), body.toString();
    if (body instanceof ReadableStream) return body;
    if (body instanceof ArrayBuffer || isView(body)) return view(body);
    if (body[Symbol.asyncIterator] || body[Symbol.iterator]) return ReadableStream.from(body);
    throw new TypeError("unsupported body type");
  };
  const collect = async (body) => {
    if (body == null) return new Uint8Array(0);
    if (typeof body === "string") return host.encode(body);
    if (isBytes(body)) return body;
    const parts = [];
    let size = 0;
    const read = streamReader(body);
    const add = (chunk) => {
      const b = typeof chunk === "string" ? host.encode(chunk) : view(chunk);
      ArrayPush(parts, b);
      size += b.length;
    };
    if (read) for (let r = await read(); !r.done; r = await read()) add(r.value);
    else for await (const chunk of body) add(chunk);
    const out = new Uint8Array(size);
    let at = 0;
    for (let i = 0; i < parts.length; i++) BytesSet(out, parts[i], at), (at += parts[i].length);
    return out;
  };
  class Body {
    _body = null;
    get body() {
      const b = this._body;
      if (b == null || b instanceof ReadableStream) return b;
      return (this._body = ReadableStream.from([typeof b === "string" ? host.encode(b) : b]));
    }
    get bodyUsed() {
      return this._body instanceof ReadableStream && this._body.locked;
    }
    async bytes() {
      return collect(this._body);
    }
    async arrayBuffer() {
      const b = await collect(this._body);
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    }
    async text() {
      return typeof this._body === "string" ? this._body : host.decode(await collect(this._body));
    }
    async json() {
      return JSONParse(await this.text());
    }
  }
  let isResponse;
  class Response extends Body {
    #response;
    static {
      isResponse = (x) => x !== null && typeof x === "object" && #response in x;
    }
    constructor(body = null, init = {}) {
      super();
      this.status = init.status ?? 200;
      this.statusText = init.statusText ?? "";
      this.headers = new Headers(init.headers);
      this.url = "";
      this._body = toBody(body, this.headers);
    }
    get ok() {
      return this.status >= 200 && this.status < 300;
    }
    clone() {
      if (this._body instanceof ReadableStream) throw new TypeError("cannot clone a streaming Response");
      return new Response(this._body, this);
    }
    static json(data, init = {}) {
      const headers = new Headers(init.headers);
      if (!hasHeader(headers, "content-type")) setHeader(headers, "content-type", "application/json; charset=utf-8");
      return new Response(JSONStringify(data), { ...init, headers });
    }
    static redirect(url, status = 302) {
      return new Response(null, { status, headers: { location: String(url) } });
    }
  }
  const responseJson = Response.json;
  let isRequest;
  class Request extends Body {
    #request;
    static {
      isRequest = (x) => x !== null && typeof x === "object" && #request in x;
    }
    constructor(input, init = {}) {
      super();
      const from = isRequest(input) ? input : null;
      this.url = from ? from.url : String(input);
      this.method = StringToUpperCase(String(init.method ?? from?.method ?? "GET"));
      this.headers = new Headers(init.headers ?? from?.headers);
      this.signal = init.signal ?? from?.signal ?? null;
      this._body = toBody(init.body ?? from?._body ?? null, this.headers);
    }
  }
  g.Headers = Headers;
  g.Request = Request;
  g.Response = Response;

  const dropper = g.FinalizationRegistry ? new g.FinalizationRegistry((handle) => host.drop(handle)) : null;
  // Native upstream bodies of fetch() streams. Private: app code cannot name another body.
  const upstream = new WeakMap();
  // Stream an untouched upstream body straight to request `req` (false: not one).
  const pipeBody = (req, stream) => {
    const handle = WeakMapGet(upstream, stream);
    if (handle === undefined || stream._locked) return false;
    host.pipe(req, handle);
    return true;
  };
  g.fetch = async (input, init = {}) => {
    const req = new Request(input, init);
    const signal = req.signal;
    signal?.throwIfAborted();
    const body = req._body == null ? null : await collect(req._body);
    const meta = JSONStringify({ url: urlHref(new URL(req.url)), method: req.method, headers: headerPairs(req.headers) });
    let opId;
    const pendingResponse = op((o) => {
      opId = o;
      host.fetch(o, meta, body);
    });
    const onAbort = () => abortOp(opId, signal.reason);
    signal?.addEventListener("abort", onAbort);
    let parts;
    try {
      parts = JSONParse(await pendingResponse);
    } finally {
      signal?.removeEventListener("abort", onAbort);
    }
    const status = parts[0], statusText = parts[1], headers = parts[2], handle = parts[3], url = parts[4];
    const stream = new ReadableStream({
      async pull(c) {
        const chunk = await op((o) => host.read(o, handle));
        if (chunk == null) c.close();
        else c.enqueue(chunk);
      },
      cancel: () => host.drop(handle),
    });
    WeakMapSet(upstream, stream, handle);
    dropper?.register(stream, handle);
    signal?.addEventListener("abort", () => stream.cancel(signal.reason));
    const res = new Response(stream, { status, statusText, headers });
    res.url = url;
    return res;
  };
  // ---- Intl (en-US) ----
  // The engine has no ICU. Without this, `n.toLocaleString()` and `Intl.NumberFormat` render
  // differently on the server and in the browser, which breaks hydration. This covers the
  // common cases with en-US conventions; other locales fall back to them. Dates are formatted
  // in UTC: pass `timeZone: "UTC"` in shared code so the browser prints the same text.
  if (typeof g.Intl === "undefined") {
    const group = (digits) => digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
    const SYMBOLS = { USD: "$", EUR: "€", GBP: "£", JPY: "¥", CNY: "CN¥", INR: "₹", KRW: "₩", CAD: "CA$", AUD: "A$", MXN: "MX$", BRL: "R$", CHF: "CHF ", SEK: "SEK ", NOK: "NOK ", PLN: "PLN " };
    const NO_MINOR = new Set(["JPY", "KRW", "VND", "CLP", "ISK", "HUF"]);
    const UNITS = { kilobyte: "kB", megabyte: "MB", gigabyte: "GB", byte: "byte", percent: "%", second: "sec", millisecond: "ms", minute: "min", hour: "hr", day: "day", kilometer: "km", meter: "m", kilogram: "kg", celsius: "°C", fahrenheit: "°F" };
    class NumberFormat {
      constructor(locales, options = {}) {
        this.o = { style: "decimal", useGrouping: true, ...options };
      }
      resolvedOptions() {
        return { locale: "en-US", numberingSystem: "latn", ...this.o };
      }
      format(input) {
        const o = this.o;
        let n = Number(input);
        if (Number.isNaN(n)) return "NaN";
        if (!Number.isFinite(n)) return n < 0 ? "-∞" : "∞";
        const currency = o.style === "currency" ? String(o.currency ?? "USD").toUpperCase() : null;
        if (o.style === "percent") n *= 100;
        let suffix = "";
        let compact = false;
        if (o.notation === "compact" && Math.abs(n) >= 1000) {
          // Two significant digits below 100 (1.2K, 15M); rounding up may reach the next unit (999,999 → 1M).
          const steps = [[1e3, "K"], [1e6, "M"], [1e9, "B"], [1e12, "T"]];
          let at = steps.findLastIndex(([s]) => Math.abs(n) >= s);
          const scaled = (v) => v / steps[at][0];
          const rounded = Math.abs(Number(scaled(n).toFixed(Math.abs(scaled(n)) < 10 ? 1 : 0)));
          if (rounded >= 1000 && at < steps.length - 1) at += 1;
          n = scaled(n);
          suffix = steps[at][1];
          compact = true;
        }
        const baseMin = currency ? (NO_MINOR.has(currency) ? 0 : 2) : 0;
        const baseMax = currency ? baseMin : o.style === "percent" ? 0 : 3;
        let min = o.minimumFractionDigits ?? Math.min(baseMin, o.maximumFractionDigits ?? baseMin);
        let max = Math.max(min, o.maximumFractionDigits ?? Math.max(baseMax, min));
        if (compact && o.maximumFractionDigits === undefined) [min, max] = [0, Number(Math.abs(n).toFixed(1)) < 10 ? 1 : 0];
        let text;
        if (o.maximumSignificantDigits) {
          text = String(Number(Math.abs(n).toPrecision(o.maximumSignificantDigits)));
          if (text.includes("e")) text = Math.abs(n).toFixed(0);
        } else {
          text = Math.abs(n).toFixed(max);
          if (max > min) text = text.replace(/(\.\d*?)0+$/, "$1").replace(/\.$/, "");
          const decimals = text.includes(".") ? text.length - text.indexOf(".") - 1 : 0;
          if (decimals < min) text += (decimals ? "" : ".") + "0".repeat(min - decimals);
        }
        let [whole, fraction] = text.split(".");
        if (o.minimumIntegerDigits) whole = whole.padStart(o.minimumIntegerDigits, "0");
        if (o.useGrouping !== false) whole = group(whole);
        let body = fraction ? `${whole}.${fraction}` : whole;
        const zero = Number(text) === 0;
        const sign = n < 0 && !zero ? "-" : (o.signDisplay === "always" || (o.signDisplay === "exceptZero" && !zero)) && n >= 0 ? "+" : "";
        body += suffix;
        if (currency) body = (SYMBOLS[currency] ?? `${currency} `) + body;
        else if (o.style === "percent") body += "%";
        else if (o.style === "unit" && o.unit) {
          const unit = UNITS[o.unit] ?? o.unit;
          body += o.unit === "percent" || unit.startsWith("°") ? unit : ` ${unit}${unit === "day" || unit === "byte" ? (Number(text) === 1 ? "" : "s") : ""}`;
        }
        return sign + body;
      }
      formatToParts(input) {
        return [{ type: "literal", value: this.format(input) }];
      }
      static supportedLocalesOf() {
        return ["en-US"];
      }
    }

    const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    const two = (v) => String(v).padStart(2, "0");
    class DateTimeFormat {
      constructor(locales, options = {}) {
        let o = { ...options };
        const ds = { full: { weekday: "long", month: "long", day: "numeric", year: "numeric" }, long: { month: "long", day: "numeric", year: "numeric" }, medium: { month: "short", day: "numeric", year: "numeric" }, short: { month: "numeric", day: "numeric", year: "2-digit" } }[o.dateStyle];
        const ts = { full: { hour: "numeric", minute: "2-digit", second: "2-digit", zone: true }, long: { hour: "numeric", minute: "2-digit", second: "2-digit", zone: true }, medium: { hour: "numeric", minute: "2-digit", second: "2-digit" }, short: { hour: "numeric", minute: "2-digit" } }[o.timeStyle];
        if (ds || ts) o = { ...o, ...ds, ...ts };
        const any = ["weekday", "year", "month", "day", "hour", "minute", "second"].some((k) => o[k] !== undefined);
        if (!any) o = { ...o, year: "numeric", month: "numeric", day: "numeric" };
        this.o = o;
      }
      resolvedOptions() {
        return { locale: "en-US", calendar: "gregory", numberingSystem: "latn", timeZone: "UTC", ...this.o };
      }
      format(input) {
        const o = this.o;
        const d = input === undefined ? new Date() : new Date(input);
        if (Number.isNaN(d.getTime())) throw new RangeError("Invalid time value");
        const [y, m, day, wd] = [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCDay()];
        const year = o.year === "2-digit" ? two(y % 100) : o.year ? String(y) : "";
        const weekday = o.weekday ? (o.weekday === "long" ? DAYS[wd] : o.weekday === "narrow" ? DAYS[wd][0] : DAYS[wd].slice(0, 3)) : "";
        let date = "";
        if (o.month === "long" || o.month === "short" || o.month === "narrow") {
          const name = o.month === "long" ? MONTHS[m] : o.month === "narrow" ? MONTHS[m][0] : MONTHS[m].slice(0, 3);
          date = o.day ? `${name} ${o.day === "2-digit" ? two(day) : day}` : name;
          if (year) date += o.day ? `, ${year}` : ` ${year}`;
        } else {
          const parts = [];
          if (o.month) parts.push(o.month === "2-digit" ? two(m + 1) : String(m + 1));
          if (o.day) parts.push(o.day === "2-digit" ? two(day) : String(day));
          if (year) parts.push(year);
          date = parts.join("/");
        }
        if (weekday) date = date ? `${weekday}, ${date}` : weekday;
        let time = "";
        if (o.hour !== undefined || o.minute !== undefined || o.second !== undefined) {
          const h24 = o.hour12 === false || o.hourCycle === "h23";
          const hours = d.getUTCHours();
          const h = h24 ? hours : hours % 12 || 12;
          const parts = [];
          if (o.hour !== undefined) parts.push(o.hour === "2-digit" || (h24 && o.minute !== undefined) ? two(h) : String(h));
          if (o.minute !== undefined) parts.push(o.hour !== undefined || o.minute === "2-digit" ? two(d.getUTCMinutes()) : String(d.getUTCMinutes()));
          if (o.second !== undefined) parts.push(parts.length || o.second === "2-digit" ? two(d.getUTCSeconds()) : String(d.getUTCSeconds()));
          time = parts.join(":");
          if (!h24 && o.hour !== undefined) time += hours < 12 ? " AM" : " PM";
          if (o.zone || o.timeZoneName) time += " UTC";
        }
        const joiner = o.dateStyle === "long" || o.dateStyle === "full" ? " at " : ", ";
        return date && time ? date + joiner + time : date || time;
      }
      formatToParts(input) {
        return [{ type: "literal", value: this.format(input) }];
      }
      static supportedLocalesOf() {
        return ["en-US"];
      }
    }

    class PluralRules {
      constructor(locales, options = {}) {
        this.ordinal = options.type === "ordinal";
      }
      select(n) {
        if (!this.ordinal) return n === 1 ? "one" : "other";
        const [ten, hundred] = [n % 10, n % 100];
        if (ten === 1 && hundred !== 11) return "one";
        if (ten === 2 && hundred !== 12) return "two";
        if (ten === 3 && hundred !== 13) return "few";
        return "other";
      }
    }
    class RelativeTimeFormat {
      constructor(locales, options = {}) {
        this.auto = options.numeric === "auto";
      }
      format(value, unit) {
        const u = String(unit).replace(/s$/, "");
        if (this.auto && u === "day" && Math.abs(value) <= 1) return ["yesterday", "today", "tomorrow"][value + 1];
        if (this.auto && value === 0) return u === "second" ? "now" : `this ${u}`;
        const count = `${new NumberFormat().format(Math.abs(value))} ${u}${Math.abs(value) === 1 ? "" : "s"}`;
        return value < 0 || Object.is(value, -0) ? `${count} ago` : `in ${count}`;
      }
    }
    class ListFormat {
      constructor(locales, options = {}) {
        this.word = options.type === "disjunction" ? "or" : "and";
      }
      format(items) {
        const list = [...items].map(String);
        if (list.length < 3) return list.join(` ${this.word} `);
        return `${list.slice(0, -1).join(", ")}, ${this.word} ${list[list.length - 1]}`;
      }
    }
    g.Intl = { NumberFormat, DateTimeFormat, PluralRules, RelativeTimeFormat, ListFormat, getCanonicalLocales: () => ["en-US"] };
    Number.prototype.toLocaleString = function (locales, options) {
      return new NumberFormat(locales, options).format(this);
    };
    const dateDefaults = { year: "numeric", month: "numeric", day: "numeric" };
    const timeDefaults = { hour: "numeric", minute: "2-digit", second: "2-digit" };
    const has = (o, keys) => o && keys.some((k) => o[k] !== undefined);
    Date.prototype.toLocaleDateString = function (locales, options) {
      return new DateTimeFormat(locales, has(options, ["weekday", "year", "month", "day", "dateStyle"]) ? options : { ...options, ...dateDefaults }).format(this);
    };
    Date.prototype.toLocaleTimeString = function (locales, options) {
      return new DateTimeFormat(locales, has(options, ["hour", "minute", "second", "timeStyle"]) ? options : { ...options, ...timeDefaults }).format(this);
    };
    Date.prototype.toLocaleString = function (locales, options) {
      const given = has(options, ["weekday", "year", "month", "day", "hour", "minute", "second", "dateStyle", "timeStyle"]);
      return new DateTimeFormat(locales, given ? options : { ...options, ...dateDefaults, ...timeDefaults }).format(this);
    };
  }
})();
