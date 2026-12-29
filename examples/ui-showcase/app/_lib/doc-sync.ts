// Server sync for a versioned document (the server target's /api/docs API).
//
// Saves go to the server while it is reachable. Offline (navigator.onLine false, or a fetch
// that fails) the latest state waits in localStorage and is sent with If-Match on the next
// flush. A 412 keeps both copies until the user picks one. Auth is the HttpOnly session
// cookie /api/docs/session sets; this file never sees or sends a token.
// No forge:* or DOM imports, so `node --test` loads it with a fake fetch.

export type SyncStatus = "idle" | "saving" | "synced" | "offline" | "signed-out" | "conflict" | "error";

export interface SyncState<T> {
  status: SyncStatus;
  conflict: { local: T; server: T } | null;
  error: string | null;
}

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;
type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

export interface DocSyncOptions<T> {
  id: string;
  /** The document version this app writes; the server upgrades older copies to it. */
  version: number;
  fetch?: Fetch;
  storage?: StorageLike | null;
  online?: () => boolean;
  /** Validates the server's copy into the app's type (default: as is). */
  parse?: (data: unknown) => T;
  base?: string;
}

export interface DocSync<T> {
  /** Compare with the server copy and send what is pending. */
  start(local: T): Promise<void>;
  /** The app's latest state: sent now, or queued. */
  save(local: T): Promise<void>;
  /** Send the queue (call on reconnect). */
  flush(): Promise<void>;
  /** Opens a session with the server's passcode, then starts. */
  signIn(passcode: string): Promise<boolean>;
  /** Resolve a conflict by overwriting the server copy. */
  keepMine(): Promise<void>;
  /** Resolve a conflict by taking the server copy, which the app should apply. */
  useServer(): T | null;
  state(): SyncState<T>;
  subscribe(listener: (state: SyncState<T>) => void): () => void;
}

interface Envelope {
  $forge: "doc";
  v: number;
  data: unknown;
}

interface Saved {
  etag?: string;
  queued?: Envelope;
  synced?: string;
}

interface ServerCopy {
  v: number;
  data: unknown;
  etag: string;
}

const record = (value: unknown): Record<string, unknown> | null =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;

function serverCopy(value: unknown): ServerCopy | null {
  const r = record(value);
  if (!r || typeof r.v !== "number" || !Number.isInteger(r.v) || typeof r.etag !== "string" || !("data" in r)) return null;
  return { v: r.v, data: r.data, etag: r.etag };
}

function envelope(value: unknown): Envelope | undefined {
  const r = record(value);
  return r && r.$forge === "doc" && typeof r.v === "number" && "data" in r ? { $forge: "doc", v: r.v, data: r.data } : undefined;
}

const errorOf = (body: unknown, fallback: string) => {
  const message = record(body)?.error;
  return typeof message === "string" ? message : fallback;
};

export function createDocSync<T>(options: DocSyncOptions<T>): DocSync<T> {
  const { id, version } = options;
  const base = options.base ?? "/api/docs";
  const doFetch: Fetch = options.fetch ?? ((url, init) => globalThis.fetch(url, init));
  const storage = options.storage === undefined ? safeStorage() : options.storage;
  const online = options.online ?? (() => globalThis.navigator?.onLine !== false);
  const parse = options.parse ?? ((data: unknown) => data as T);
  const key = `forge:docsync:${id}`;
  const url = `${base}/${encodeURIComponent(id)}`;

  let saved: Saved = load();
  let local: T | undefined;
  let conflict: { local: T; server: T; etag: string } | null = null;
  let state: SyncState<T> = { status: "idle", conflict: null, error: null };
  let running: Promise<void> | null = null;
  let again = false;
  const listeners = new Set<(s: SyncState<T>) => void>();

  function load(): Saved {
    try {
      const r = record(JSON.parse(storage?.getItem(key) ?? "null"));
      if (!r) return {};
      return {
        etag: typeof r.etag === "string" ? r.etag : undefined,
        queued: envelope(r.queued),
        synced: typeof r.synced === "string" ? r.synced : undefined,
      };
    } catch {
      return {};
    }
  }
  function persist() {
    try {
      storage?.setItem(key, JSON.stringify(saved));
    } catch {
      // Storage full or blocked: the queue lives in memory for this tab.
    }
  }
  function set(status: SyncStatus, error: string | null = null) {
    state = { status, error, conflict: conflict && { local: conflict.local, server: conflict.server } };
    for (const listener of listeners) listener(state);
  }
  const text = (data: unknown) => JSON.stringify(parse(data));

  async function call(init: RequestInit & { headers?: Record<string, string> }, to = url) {
    const res = await doFetch(to, { credentials: "same-origin", cache: "no-store", ...init });
    const body: unknown = await res.json().catch(() => null);
    return { status: res.status, body };
  }

  /** The server copy at this app's version, or a reason it can't be used. */
  function fromServer(body: unknown): ServerCopy | string {
    const copy = serverCopy(body);
    if (!copy) return "the server sent an unreadable document";
    if (copy.v !== version) return `the server holds document version ${copy.v}; this app reads version ${version}`;
    return copy;
  }

  function enterConflict(copy: ServerCopy, mine: T) {
    conflict = { local: mine, server: parse(copy.data), etag: copy.etag };
    set("conflict");
  }

  function queue(data: T) {
    saved = { ...saved, queued: { $forge: "doc", v: version, data } };
    persist();
  }

  async function sendOnce() {
    const sending = saved.queued;
    if (!sending || conflict) return;
    if (!online()) return set("offline");
    set("saving");
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (saved.etag) headers["if-match"] = saved.etag;
    let res;
    try {
      res = await call({ method: "PUT", headers, body: JSON.stringify(sending) });
    } catch {
      return set("offline");
    }
    if (res.status === 200) {
      const etag = record(res.body)?.etag;
      if (typeof etag !== "string") return set("error", "the server sent no etag");
      saved = { etag, synced: text(sending.data), queued: saved.queued === sending ? undefined : saved.queued };
      persist();
      return set(saved.queued ? "idle" : "synced");
    }
    if (res.status === 412) {
      const copy = fromServer(res.body);
      if (typeof copy === "string") return set("error", copy);
      return enterConflict(copy, parse((saved.queued ?? sending).data));
    }
    if (res.status === 401) return set("signed-out");
    set("error", errorOf(res.body, `saving failed (${res.status})`));
  }

  // Signed out or stopped by the server: edits wait here until start() or signIn() succeeds.
  const stopped = () => state.status === "signed-out" || state.status === "error";

  function flush(): Promise<void> {
    if (stopped()) return Promise.resolve();
    if (running) {
      again = true;
      return running;
    }
    running = (async () => {
      do {
        again = false;
        await sendOnce();
      } while ((again || state.status === "idle") && saved.queued && !conflict && state.status !== "offline");
    })().finally(() => {
      running = null;
    });
    return running;
  }

  async function start(mine: T) {
    local = mine;
    if (!online()) {
      if (text(mine) !== saved.synced) queue(mine);
      return set("offline");
    }
    set("saving");
    let res;
    try {
      res = await call({ method: "GET" });
    } catch {
      if (text(mine) !== saved.synced) queue(mine);
      return set("offline");
    }
    if (res.status === 401) return set("signed-out");
    if (res.status === 404) {
      queue(mine);
      return flush();
    }
    if (res.status !== 200) return set("error", errorOf(res.body, `loading failed (${res.status})`));
    const copy = fromServer(res.body);
    if (typeof copy === "string") return set("error", copy);
    if (text(copy.data) === text(mine)) {
      saved = { etag: copy.etag, synced: text(mine) };
      persist();
      return set("synced");
    }
    if (copy.etag === saved.etag) {
      // The server still has what we last synced: our edits go on top.
      queue(mine);
      return flush();
    }
    enterConflict(copy, mine);
  }

  return {
    start,
    flush,
    async save(mine) {
      local = mine;
      if (conflict) {
        conflict = { ...conflict, local: mine };
        queue(mine);
        return set("conflict");
      }
      if (!saved.queued && text(mine) === saved.synced) return;
      queue(mine);
      if (stopped()) return;
      return flush();
    },
    async signIn(passcode) {
      let res;
      try {
        res = await call({ method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ passcode }) }, `${base}/session`);
      } catch {
        set("offline");
        return false;
      }
      if (res.status !== 200) {
        set("signed-out", errorOf(res.body, "sign-in failed"));
        return false;
      }
      if (local !== undefined) await start(local);
      return true;
    },
    async keepMine() {
      if (!conflict) return;
      saved = { ...saved, etag: conflict.etag };
      queue(conflict.local);
      conflict = null;
      set("idle");
      return flush();
    },
    useServer() {
      if (!conflict) return null;
      const server = conflict.server;
      saved = { etag: conflict.etag, synced: text(server) };
      persist();
      conflict = null;
      local = server;
      set("synced");
      return server;
    },
    state: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
  };
}

function safeStorage(): StorageLike | null {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
}
