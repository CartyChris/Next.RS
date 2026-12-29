// forge:file: files in and out of the browser, and self-saving single-file apps.
//
// openFile / openFiles   pick files (no <input> plumbing)
// saveFile               download, or write through the File System Access picker
// onDrop / useDrop       drag-and-drop anywhere on the page (or one element)
// saveSelf / useDocument the app writes a copy of its own HTML file with your state
//                        embedded; opening that copy starts from the saved state
import { rt, STATE_ID, APP_SCRIPT_ID, ROOT_ID } from "./shared.js";

const browserOnly = (name) => {
  if (rt.server) throw new Error(`forge:file ${name}() runs in the browser, not during server rendering`);
};

const TYPES = {
  json: "application/json",
  html: "text/html",
  htm: "text/html",
  txt: "text/plain",
  md: "text/markdown",
  csv: "text/csv",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  wav: "audio/wav",
  mp3: "audio/mpeg",
  glb: "model/gltf-binary",
};
const typeOf = (name) => TYPES[name.split(".").pop()?.toLowerCase() ?? ""];

function toBlob(data, name, type) {
  if (data instanceof Blob) return type && data.type !== type ? new Blob([data], { type }) : data;
  type ??= typeOf(name);
  if (typeof data === "string") return new Blob([data], { type: type ?? "text/plain" });
  if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) return new Blob([data], { type: type ?? "application/octet-stream" });
  return new Blob([JSON.stringify(data, null, 2)], { type: type ?? "application/json" });
}

/** Ask the user for files. Resolves `[]` if they cancel. */
export function openFiles({ accept = "", multiple = true } = {}) {
  browserOnly("openFiles");
  return new Promise((resolve) => {
    const input = Object.assign(document.createElement("input"), { type: "file", accept, multiple });
    input.style.display = "none";
    const done = (files) => {
      input.remove();
      resolve(files);
    };
    input.addEventListener("change", () => done([...(input.files ?? [])]), { once: true });
    input.addEventListener("cancel", () => done([]), { once: true });
    document.body.append(input);
    input.click();
  });
}

/** Ask the user for one file. Resolves `null` if they cancel. */
export async function openFile(options = {}) {
  return (await openFiles({ ...options, multiple: false }))[0] ?? null;
}

const handles = new Map();

/**
 * Save `data` (Blob, string, bytes, or any JSON value) as a file called `name`.
 * By default this is a download. With `picker: true` and a browser that has the File
 * System Access API, the user picks where to write, and later saves with the same `key`
 * write there again without asking. Resolves `false` if the user cancelled.
 */
export async function saveFile(data, name, { type, picker = false, key } = {}) {
  browserOnly("saveFile");
  const blob = toBlob(data, name, type);
  if (picker && typeof showSaveFilePicker === "function") {
    try {
      let handle = key != null ? handles.get(key) : undefined;
      if (!handle) {
        const ext = name.includes(".") ? "." + name.split(".").pop() : "";
        const types = ext && blob.type ? [{ accept: { [blob.type]: [ext] } }] : undefined;
        handle = await showSaveFilePicker({ suggestedName: name, types });
        if (key != null) handles.set(key, handle);
      }
      const out = await handle.createWritable();
      await out.write(blob);
      await out.close();
      return true;
    } catch (e) {
      if (e?.name === "AbortError") return false;
      throw e;
    }
  }
  const a = Object.assign(document.createElement("a"), { href: URL.createObjectURL(blob), download: name });
  a.style.display = "none";
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 30_000);
  return true;
}

/**
 * Call `onFiles(files)` when files are dropped on `target` (default: the whole window).
 * `onOver(true | false)` reports a drag hovering over it. Returns a cleanup function.
 */
export function onDrop(onFiles, { target, onOver } = {}) {
  browserOnly("onDrop");
  const el = target ?? window;
  let depth = 0;
  const files = (e) => Array.from(e.dataTransfer?.types ?? []).includes("Files");
  const handlers = {
    dragenter: (e) => {
      if (!files(e)) return;
      e.preventDefault();
      if (depth++ === 0) onOver?.(true);
    },
    dragover: (e) => {
      if (!files(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    dragleave: (e) => {
      if (files(e) && depth > 0 && --depth === 0) onOver?.(false);
    },
    drop: (e) => {
      if (!files(e)) return;
      e.preventDefault();
      depth = 0;
      onOver?.(false);
      onFiles(Array.from(e.dataTransfer.files));
    },
  };
  for (const [type, fn] of Object.entries(handlers)) el.addEventListener(type, fn);
  return () => {
    for (const [type, fn] of Object.entries(handlers)) el.removeEventListener(type, fn);
  };
}

/** React: drop files anywhere (or on `ref.current`). Returns whether a drag is hovering. */
export function useDrop(onFiles, ref) {
  const { useState, useEffect, useRef } = rt.React;
  const [over, setOver] = useState(false);
  const latest = useRef(onFiles);
  latest.current = onFiles;
  useEffect(() => onDrop((f) => latest.current(f), { target: ref?.current ?? undefined, onOver: setOver }), [ref]);
  return over;
}

// ---- Self-saving documents (single-html builds) ----

/** The state saved into this file by `saveSelf`, or `undefined` (always, on the server). */
export function embeddedState() {
  if (rt.server) return undefined;
  const doc = rt.selfDocument;
  if (doc) return doc.state;
  const el = document.getElementById(STATE_ID);
  try {
    return el ? JSON.parse(el.textContent) : undefined;
  } catch {
    return undefined;
  }
}

/** The file name this page was opened from, or `index.html`. */
export function fileName() {
  if (rt.server) return "index.html";
  try {
    return decodeURIComponent(location.pathname.split("/").pop() || "") || "index.html";
  } catch {
    return "index.html";
  }
}

const json = (value) => JSON.stringify(value).replace(/</g, "\\u003c");

/** This single-file app as HTML, with `state` embedded (no state: the original file). */
export function selfHtml(state) {
  browserOnly("selfHtml");
  const doc = rt.selfDocument;
  const app = document.getElementById(APP_SCRIPT_ID);
  if (!doc || !app) throw new Error("forge:file saveSelf() needs a single-html build (forge build --target single-html)");
  const saved = state === undefined ? "" : `<script type="application/json" id="${STATE_ID}">${json(state)}</script>`;
  const lang = document.documentElement.getAttribute("lang");
  return (
    `<!doctype html><html${lang == null ? "" : ` lang="${lang.replace(/[&"]/g, (c) => (c === "&" ? "&amp;" : "&quot;"))}"`}>` +
    `<head>${doc.head}${saved}</head><body><div id="${ROOT_ID}">${doc.root}</div>${app.outerHTML}</body></html>`
  );
}

/**
 * Write a copy of this single-file app with `state` embedded. Opening the copy starts from
 * that state (`embeddedState()`, `useDocument`). Options as for `saveFile`; the name
 * defaults to the current file's (`.html` is added to a name without an extension). With `picker: true`, the first save asks where to write
 * (pick this same file to save in place) and later saves write there directly.
 */
export function saveSelf(state, { name, picker = false } = {}) {
  const file = name == null ? fileName() : /\.[a-z0-9]+$/i.test(name) ? name : `${name}.html`;
  return saveFile(new Blob([selfHtml(state)], { type: "text/html" }), file, { picker, key: "forge:self" });
}

// ---- Versioned documents ----
// useDocument embeds `{"$forge":"doc","v":<version>,"data":…}`. State saved without the
// envelope (by older apps, or saveSelf directly) counts as version 0.

/** Wrap `data` in the versioned envelope useDocument embeds. */
export function encodeState(data, version = 1) {
  return { $forge: "doc", v: version, data };
}

/** `{ version, data }` of embedded state (raw legacy state is version 0); `undefined` if none. */
export function decodeState(raw) {
  if (raw === undefined) return undefined;
  if (raw && typeof raw === "object" && raw.$forge === "doc" && Number.isInteger(raw.v) && raw.v >= 0) {
    return { version: raw.v, data: raw.data };
  }
  return { version: 0, data: raw };
}

/**
 * The data of embedded state for an app at document `version`. Older documents go through
 * `migrate(data, fromVersion)`, which must return the upgraded data. Throws a readable
 * Error when a document can't be read: newer than the app, or no way to upgrade it.
 * Legacy raw state (version 0) with no `migrate` is used as is.
 */
export function migrateState(raw, { version = 1, migrate } = {}) {
  const doc = decodeState(raw);
  if (!doc) return undefined;
  if (doc.version === version) return doc.data;
  if (doc.version > version) {
    throw new Error(
      `This file was saved by a newer version of this app (document version ${doc.version}); ` +
        `this one reads up to version ${version}. Open it with the newer app.`,
    );
  }
  if (!migrate) {
    if (doc.version === 0) return doc.data;
    throw new Error(`This file holds document version ${doc.version}, but the app expects version ${version} and has no migrate() to upgrade it.`);
  }
  let next;
  try {
    next = migrate(doc.data, doc.version);
  } catch (e) {
    throw new Error(`Could not upgrade this file from document version ${doc.version} to ${version}: ${e?.message ?? e}`, { cause: e });
  }
  if (next === undefined) {
    throw new Error(`Could not upgrade this file from document version ${doc.version} to ${version}: migrate() returned nothing.`);
  }
  return next;
}

const storageOf = () => {
  try {
    return globalThis.localStorage ?? null;
  } catch {
    return null;
  }
};

function readDraft(key, options) {
  try {
    const text = storageOf()?.getItem(key);
    return text == null ? null : (migrateState(JSON.parse(text), options) ?? null);
  } catch {
    return null;
  }
}

function forgetDraft(key) {
  try {
    storageOf()?.removeItem(key);
  } catch {}
}

/**
 * React: document state for a self-saving app. Starts from the state saved in this file
 * (or `initial`), tracks unsaved changes, saves with Ctrl/Cmd+S, and warns before closing
 * with unsaved changes. Returns `[state, setState, { save, dirty, error, draft, restoreDraft, discardDraft }]`.
 *
 * `version` (default 1) is the document version this app writes; files saved at an older
 * version go through `migrate(data, fromVersion)`. A file that can't be read (newer, or no
 * migration) starts from `initial` and reports why in `error`. With `draft: true`, unsaved
 * state is kept in localStorage (`forge:draft:<name>`); after an interrupted session the
 * next load offers it as `draft` until `restoreDraft()` or `discardDraft()`. Saving clears it.
 */
export function useDocument(initial, { name, picker = false, shortcut = true, version = 1, migrate, draft: drafts = false } = {}) {
  const { useState, useEffect, useCallback, useRef } = rt.React;
  const versioning = useRef({ version, migrate });
  versioning.current = { version, migrate };
  const draftKey = `forge:draft:${name ?? fileName()}`;
  const [boot] = useState(() => {
    try {
      const saved = migrateState(embeddedState(), versioning.current);
      return { state: saved === undefined ? initial : saved, error: null };
    } catch (error) {
      return { state: initial, error };
    }
  });
  const [state, setState] = useState(boot.state);
  const [dirty, setDirty] = useState(false);
  const [draft, setDraft] = useState(null);
  // Read after mount, so the first render matches the server's (no hydration mismatch).
  useEffect(() => {
    if (!drafts) return;
    const found = readDraft(draftKey, versioning.current);
    if (found !== null && JSON.stringify(found) !== JSON.stringify(boot.state)) setDraft(found);
  }, [drafts, draftKey]);
  const latest = useRef(state);
  latest.current = state;
  const options = useRef({ name, picker, draftKey });
  options.current = { name, picker, draftKey };
  const set = useCallback((next) => {
    setState(next);
    setDirty(true);
  }, []);
  const save = useCallback(async () => {
    const { name, picker, draftKey } = options.current;
    const ok = await saveSelf(encodeState(latest.current, versioning.current.version), { name, picker });
    if (ok) {
      setDirty(false);
      forgetDraft(draftKey);
      setDraft(null);
    }
    return ok;
  }, []);
  const pendingDraft = useRef(draft);
  pendingDraft.current = draft;
  const restoreDraft = useCallback(() => {
    if (pendingDraft.current === null) return;
    set(pendingDraft.current);
    setDraft(null);
  }, [set]);
  const discardDraft = useCallback(() => {
    forgetDraft(options.current.draftKey);
    setDraft(null);
  }, []);
  useEffect(() => {
    if (!drafts || !dirty) return;
    try {
      storageOf()?.setItem(draftKey, json(encodeState(state, version)));
    } catch {}
  }, [drafts, dirty, state, draftKey, version]);
  useEffect(() => {
    if (!shortcut) return;
    const onKey = (e) => {
      if ((e.ctrlKey || e.metaKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "s") {
        e.preventDefault();
        save();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [shortcut, save]);
  useEffect(() => {
    if (!dirty) return;
    const warn = (e) => {
      e.preventDefault();
      e.returnValue = "";
    };
    addEventListener("beforeunload", warn);
    return () => removeEventListener("beforeunload", warn);
  }, [dirty]);
  return [state, set, { save, dirty, error: boot.error, draft, restoreDraft, discardDraft }];
}
