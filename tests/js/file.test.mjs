import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";

// forge:file versioned documents: the pure helpers, and useDocument driven by a tiny
// hook runner standing in for React (the runtime reads React from rt.React).
const file = await import("../../src/runtime/js/file.js");
const { rt, APP_SCRIPT_ID } = await import("../../src/runtime/js/shared.js");
const { encodeState, decodeState, migrateState, useDocument } = file;

test("encodeState wraps data in a versioned envelope", () => {
  assert.deepEqual(encodeState({ a: 1 }, 3), { $forge: "doc", v: 3, data: { a: 1 } });
  assert.deepEqual(encodeState("x"), { $forge: "doc", v: 1, data: "x" });
});

test("decodeState reads envelopes, and raw legacy state as version 0", () => {
  assert.deepEqual(decodeState({ $forge: "doc", v: 2, data: [1] }), { version: 2, data: [1] });
  assert.deepEqual(decodeState({ a: 1 }), { version: 0, data: { a: 1 } });
  assert.deepEqual(decodeState(null), { version: 0, data: null });
  assert.deepEqual(decodeState({ $forge: "doc", v: "2", data: 1 }), { version: 0, data: { $forge: "doc", v: "2", data: 1 } });
  assert.deepEqual(decodeState({ $forge: "doc", v: -1, data: 1 }).version, 0);
  assert.equal(decodeState(undefined), undefined);
});

test("migrateState returns current data unchanged", () => {
  assert.deepEqual(migrateState(encodeState({ n: 1 }, 2), { version: 2 }), { n: 1 });
  assert.equal(migrateState(undefined, { version: 2 }), undefined);
});

test("migrateState upgrades older documents through migrate(data, fromVersion)", () => {
  const calls = [];
  const out = migrateState(encodeState({ n: 1 }, 1), {
    version: 3,
    migrate: (data, from) => {
      calls.push(from);
      return { ...data, upgraded: true };
    },
  });
  assert.deepEqual(out, { n: 1, upgraded: true });
  assert.deepEqual(calls, [1]);
  assert.deepEqual(migrateState({ legacy: true }, { version: 1, migrate: (d, v) => ({ d, v }) }), { d: { legacy: true }, v: 0 });
});

test("migrateState fails readably when an upgrade is impossible", () => {
  assert.throws(() => migrateState(encodeState(1, 1), { version: 2 }), /version 1.*version 2.*migrate/);
  assert.throws(() => migrateState(encodeState(1, 1), { version: 2, migrate: () => undefined }), /migrate\(\) returned nothing/);
  assert.throws(() => migrateState(encodeState(1, 1), { version: 2, migrate: () => { throw new Error("bad field"); } }),
    /Could not upgrade.*version 1.*bad field/);
});

test("migrateState refuses documents from a newer app", () => {
  assert.throws(() => migrateState(encodeState(1, 5), { version: 2 }), /newer version of this app.*version 5.*up to version 2/);
});

test("migrateState keeps legacy raw state when no migrate is given (old call signature)", () => {
  assert.deepEqual(migrateState({ count: 4 }, { version: 1 }), { count: 4 });
});

// ---- useDocument ----

function hookRunner(fn) {
  const slots = [];
  let index = 0;
  let pending = false;
  let queue = [];
  const changed = (a, b) => !a || !b || a.length !== b.length || a.some((x, i) => !Object.is(x, b[i]));
  rt.React = {
    useState(init) {
      const k = index++;
      if (!(k in slots)) slots[k] = { value: typeof init === "function" ? init() : init };
      const slot = slots[k];
      slot.set ??= (next) => {
        const value = typeof next === "function" ? next(slot.value) : next;
        if (!Object.is(value, slot.value)) {
          slot.value = value;
          pending = true;
        }
      };
      return [slot.value, slot.set];
    },
    useRef(init) {
      const k = index++;
      if (!(k in slots)) slots[k] = { current: init };
      return slots[k];
    },
    useCallback(f, deps) {
      const k = index++;
      if (!(k in slots) || changed(slots[k].deps, deps)) slots[k] = { f, deps };
      return slots[k].f;
    },
    useMemo(f, deps) {
      const k = index++;
      if (!(k in slots) || changed(slots[k].deps, deps)) slots[k] = { value: f(), deps };
      return slots[k].value;
    },
    useEffect(f, deps) {
      const k = index++;
      const prev = slots[k];
      if (!prev || changed(prev.deps, deps)) {
        slots[k] = { deps, cleanup: prev?.cleanup };
        queue.push(() => {
          slots[k].cleanup?.();
          slots[k].cleanup = f();
        });
      }
    },
  };
  let result;
  const render = () => {
    for (let round = 0; round < 20; round++) {
      pending = false;
      index = 0;
      queue = [];
      result = fn();
      for (const run of queue) run();
      if (!pending) return;
    }
    throw new Error("render loop");
  };
  render();
  return {
    get current() { return result; },
    act(action) {
      const out = action?.();
      render();
      return out;
    },
    async actAsync(action) {
      const out = await action();
      render();
      return out;
    },
  };
}

let written;
let cancelSave;
let storage;
let windowEvents;

beforeEach(() => {
  written = [];
  cancelSave = false;
  storage = new Map();
  windowEvents = new EventTarget();
  rt.server = false;
  rt.selfDocument = { head: "<title>t</title>", root: "", state: undefined };
  globalThis.document = {
    getElementById: (id) => (id === APP_SCRIPT_ID ? { outerHTML: "<script id=\"__forge_app\"></script>" } : null),
    documentElement: { getAttribute: () => "en" },
  };
  globalThis.location = { pathname: "/relay.html" };
  globalThis.localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => storage.set(k, String(v)),
    removeItem: (k) => storage.delete(k),
  };
  globalThis.addEventListener = windowEvents.addEventListener.bind(windowEvents);
  globalThis.removeEventListener = windowEvents.removeEventListener.bind(windowEvents);
  globalThis.showSaveFilePicker = async () => ({
    // forge:file caches the handle across saves, so cancelling is decided per write.
    createWritable: async () => {
      if (cancelSave) throw Object.assign(new Error("cancel"), { name: "AbortError" });
      return {
      write: async (blob) => written.push(await blob.text()),
      close: async () => {},
      };
    },
  });
});

afterEach(() => {
  rt.server = true;
  rt.selfDocument = null;
  rt.React = null;
  for (const name of ["document", "location", "localStorage", "addEventListener", "removeEventListener", "showSaveFilePicker"]) {
    delete globalThis[name];
  }
});

const embedded = (html) => JSON.parse(html.match(/<script type="application\/json" id="__FORGE_STATE__">(.*?)<\/script>/)[1]);

test("useDocument keeps the old signature: legacy raw state loads, saves write an envelope", async () => {
  rt.selfDocument.state = { count: 2 };
  const h = hookRunner(() => useDocument({ count: 0 }, { picker: true }));
  const [state, set, meta] = h.current;
  assert.deepEqual(state, { count: 2 });
  assert.equal(meta.dirty, false);
  assert.equal(meta.error, null);
  h.act(() => set({ count: 3 }));
  assert.equal(h.current[2].dirty, true);
  assert.equal(await h.actAsync(() => h.current[2].save()), true);
  assert.equal(h.current[2].dirty, false);
  assert.deepEqual(embedded(written[0]), { $forge: "doc", v: 1, data: { count: 3 } });
  assert.equal(storage.size, 0, "no draft without draft: true");
});

test("useDocument restores an envelope it saved and migrates older versions", () => {
  rt.selfDocument.state = encodeState({ theme: "dark" }, 1);
  const h = hookRunner(() => useDocument({ theme: "light", v2: false }, {
    version: 2, migrate: (data, from) => (from === 1 ? { ...data, v2: true } : undefined),
  }));
  assert.deepEqual(h.current[0], { theme: "dark", v2: true });
  assert.equal(h.current[2].error, null);
});

test("useDocument refuses a newer file readably and starts from initial", () => {
  rt.selfDocument.state = encodeState({ theme: "dark" }, 9);
  const h = hookRunner(() => useDocument({ theme: "light" }, { version: 2 }));
  assert.deepEqual(h.current[0], { theme: "light" });
  assert.match(h.current[2].error.message, /newer version of this app/);
});

test("useDocument draft: unsaved state survives a reload and can be restored, discarded or cleared by save", async () => {
  const options = { name: "relay", version: 1, draft: true, picker: true };
  const first = hookRunner(() => useDocument({ look: "forge" }, options));
  assert.equal(first.current[2].draft, null);
  first.act(() => first.current[1]({ look: "rust-glass" }));
  assert.deepEqual(JSON.parse(storage.get("forge:draft:relay")), { $forge: "doc", v: 1, data: { look: "rust-glass" } });

  // The tab closed before saving: a fresh page offers the draft, without applying it.
  const second = hookRunner(() => useDocument({ look: "forge" }, options));
  assert.deepEqual(second.current[0], { look: "forge" });
  assert.deepEqual(second.current[2].draft, { look: "rust-glass" });
  second.act(() => second.current[2].restoreDraft());
  assert.deepEqual(second.current[0], { look: "rust-glass" });
  assert.equal(second.current[2].dirty, true);
  assert.equal(second.current[2].draft, null);
  await second.actAsync(() => second.current[2].save());
  assert.equal(storage.has("forge:draft:relay"), false, "a successful save clears the draft");

  storage.set("forge:draft:relay", JSON.stringify(encodeState({ look: "arcade" }, 1)));
  const third = hookRunner(() => useDocument({ look: "forge" }, options));
  assert.deepEqual(third.current[2].draft, { look: "arcade" });
  third.act(() => third.current[2].discardDraft());
  assert.equal(third.current[2].draft, null);
  assert.equal(storage.has("forge:draft:relay"), false);
});

test("useDocument draft: a cancelled save keeps the draft; unreadable drafts are ignored", async () => {
  cancelSave = true;
  const options = { name: "relay", draft: true, picker: true };
  const h = hookRunner(() => useDocument({ n: 0 }, options));
  h.act(() => h.current[1]((prev) => ({ n: prev.n + 1 })));
  assert.equal(await h.actAsync(() => h.current[2].save()), false);
  assert.equal(h.current[2].dirty, true);
  assert.ok(storage.has("forge:draft:relay"));

  storage.set("forge:draft:relay", "{not json");
  assert.equal(hookRunner(() => useDocument({ n: 0 }, options)).current[2].draft, null);
  storage.set("forge:draft:relay", JSON.stringify(encodeState({ n: 1 }, 7)));
  assert.equal(hookRunner(() => useDocument({ n: 0 }, options)).current[2].draft, null, "a draft from a newer app is not offered");
});

test("useDocument: Ctrl/Cmd+S saves", async () => {
  const h = hookRunner(() => useDocument({ n: 0 }, { picker: true }));
  const event = new Event("keydown", { cancelable: true });
  Object.assign(event, { key: "s", ctrlKey: true, metaKey: false, shiftKey: false, altKey: false });
  windowEvents.dispatchEvent(event);
  await new Promise((resolve) => setImmediate(resolve));
  h.act();
  assert.equal(written.length, 1);
  assert.equal(event.defaultPrevented, true);
});
