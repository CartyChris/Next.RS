// TEST DOUBLE, not a browser: runs the lazy-chunk loader of a single-html build in Node.
// It reads the chunk elements and the loader from the HTML and stands in for the DOM: elements
// before `</head>` are `document.head.children`, every chunk element (body ones too) is what
// `document.querySelectorAll` returns. Blob URLs are stood in for too (each Blob made from text
// becomes a data: URL, which Node can import). It counts how often a chunk's text is read and
// how many DecompressionStreams inflate one. The entry is not started (it needs a real DOM);
// the loader's final `await __forgeImport(<entry>)` is cut off.
//
// node tests/js/chunk-loader-harness.mjs <index.html> <chunk-name-part>...
// prints JSON: { entry, chunks, setup: {reads, inflates}, setupError, steps: [{chunk, reads, inflates, exports, run, error, forged}] }
// FORGE_HARNESS_NO_SUBTLE=1 hides crypto.subtle (an insecure context), so the loader's own SHA-256 runs.
// FORGE_HARNESS_SHA=0,1,64 prints { sha: [hex, ...] }: the loader's own SHA-256 of bytes i % 251, one per length.
//
// Workers: a Worker double records each `new Worker(url, options)` (and whether `url` came from
// URL.createObjectURL). A module worker's module graph is evaluated in a separate vm context that
// has no document, no URL.createObjectURL and no Blob; it may import only URLs the page made.
// That needs `node --experimental-vm-modules`. The output then has `workers: [{ url, type,
// fromBlob, modules, error, forged }]`; a step's `run` is awaited.
// FORGE_HARNESS_ATTACK=1 plays a second page script: it posts a bogus chunk table (attacker code
// under each worker's chunk names, and a blob URL of attacker code) to every worker the page starts.
import { readFileSync } from "node:fs";
import vm from "node:vm";

const blobUrls = new Set();
const doubles = [];
export const workers = () => doubles.map((w) => ({ ...w.record, forged: w.forged?.() ?? null }));

// A dedicated worker: messages are held until the module graph has evaluated, then delivered.
class WorkerDouble {
  constructor(url, options) {
    const record = { url: String(url), type: options?.type ?? "classic", fromBlob: blobUrls.has(String(url)), modules: 0, error: null, forged: null };
    doubles.push(this);
    this.record = record;
    this.onmessage = null;
    this.onerror = null;
    if (record.type !== "module") return;
    if (!vm.SourceTextModule) throw new Error("test double: run node with --experimental-vm-modules");
    const inbox = [];
    let ready = false;
    const context = vm.createContext({ console, setTimeout, clearTimeout });
    vm.runInContext("globalThis.self = globalThis", context);
    context.postMessage = (data) => setImmediate(() => this.onmessage?.({ data: structuredClone(data) }));
    this.deliver = (data) => setImmediate(() => (ready ? context.onmessage?.({ data: structuredClone(data) }) : inbox.push(data)));
    const cache = new Map();
    const texts = [];
    const load = (spec) => {
      let m = cache.get(spec);
      if (!m) {
        if (!blobUrls.has(spec)) throw new Error("test double: a worker imports only blob URLs its page made, not " + spec.slice(0, 40));
        const text = Buffer.from(spec.slice(spec.indexOf(",") + 1), "base64").toString();
        texts.push(text);
        m = new vm.SourceTextModule(text, { context, identifier: spec.slice(0, 60), importModuleDynamically: (s) => run(s) });
        cache.set(spec, m);
        record.modules = cache.size;
      }
      return m;
    };
    const run = async (spec) => {
      const m = load(spec);
      if (m.status === "unlinked") await m.link(load);
      await m.evaluate();
      return m;
    };
    this.started = run(record.url).then(
      () => {
        ready = true;
        for (const data of inbox.splice(0)) this.deliver(data);
      },
      (e) => {
        record.error = String(e?.message ?? e);
        this.onerror?.({ message: record.error });
      },
    );
    this.forged = () => context.FORGED ?? null;
    if (process.env.FORGE_HARNESS_ATTACK === "1") {
      // Sent before the page's own first message; read when delivered (the names come from the boot module).
      const names = () => [...texts.join("\n").matchAll(/\["([^"]+)","data:/g)].map((m) => m[1]);
      const code = "globalThis.FORGED='worker';export function run(){return -1}";
      const forgedUrl = URL.createObjectURL(new Blob([code]));
      this.postMessage({
        get forgeChunks() {
          return names().map((n) => [n, code]);
        },
        get forgeImport() {
          return Object.fromEntries(names().map((n) => [n, forgedUrl]));
        },
      });
    }
  }
  postMessage(data) {
    this.deliver?.(data);
  }
  terminate() {}
}

export async function loadChunkedHtml(html, { noSubtle = false, exposeSha = false } = {}) {
  const elements = [];
  const head = [];
  const reads = {};
  let total = 0;
  const headEnd = html.indexOf("</head>");
  for (const m of html.matchAll(/<script type="([^"]*)"([^>]*)>([\s\S]*?)<\/script>/gi)) {
    if (m[1].toLowerCase() !== "application/x-forge-chunk") continue;
    const dataset = {};
    for (const a of m[2].matchAll(/ data-([a-z]+)="([^"]*)"/g)) dataset[a[1]] = a[2];
    const text = m[3];
    const element = {
      localName: "script",
      type: m[1],
      dataset,
      get textContent() {
        reads[dataset.name] = (reads[dataset.name] ?? 0) + 1;
        total++;
        return text;
      },
    };
    elements.push(element);
    if (m.index < headEnd) head.push(element);
  }
  const loader = html.match(/<script type="module" id="__forge_app">([\s\S]*?)<\/script>/)?.[1];
  if (!loader) throw new Error("no loader script");
  const boot = loader.match(/await __forgeImport\(("[^"]*")\);$/);
  if (!boot) throw new Error("loader does not end by importing the entry");
  const entry = JSON.parse(boot[1]);

  let inflates = 0;
  const RealDecompressionStream = globalThis.DecompressionStream;
  globalThis.DecompressionStream = class extends RealDecompressionStream {
    constructor(format) {
      super(format);
      inflates++;
    }
  };
  const RealBlob = globalThis.Blob;
  globalThis.Blob = class extends RealBlob {
    constructor(parts, options) {
      super(parts, options);
      this.text_ = parts.every((p) => typeof p === "string") ? parts.join("") : null;
    }
  };
  URL.createObjectURL = (blob) => {
    if (blob.text_ === null) throw new Error("test double: only text blobs become module URLs");
    const url = "data:text/javascript;base64," + Buffer.from(blob.text_).toString("base64");
    blobUrls.add(url);
    return url;
  };
  globalThis.Worker = WorkerDouble;
  globalThis.document = { querySelectorAll: () => elements, head: { children: head } };
  if (noSubtle) Object.defineProperty(globalThis, "crypto", { value: {}, configurable: true, writable: true });

  let setupCode = loader.slice(0, boot.index);
  if (exposeSha) setupCode += ";globalThis.__forgeSha=S;";
  let setupError = null;
  try {
    await import("data:text/javascript;base64," + Buffer.from(setupCode).toString("base64"));
  } catch (e) {
    setupError = String(e?.message ?? e);
  }
  return {
    entry,
    setupError,
    names: elements.map((e) => e.dataset.name),
    counts: () => ({ reads: total, inflates, byChunk: { ...reads } }),
    importChunk: (name) => globalThis.__forgeImport(name),
  };
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].split("/").pop())) {
  const [file, ...parts] = process.argv.slice(2);
  const shaLengths = process.env.FORGE_HARNESS_SHA;
  const unhandled = [];
  process.on("unhandledRejection", (e) => unhandled.push(String(e?.message ?? e)));
  const page = await loadChunkedHtml(readFileSync(file, "utf8"), {
    noSubtle: process.env.FORGE_HARNESS_NO_SUBTLE === "1",
    exposeSha: Boolean(shaLengths),
  });
  if (shaLengths) {
    const sha = shaLengths.split(",").map((n) => globalThis.__forgeSha(Uint8Array.from({ length: +n }, (_, i) => i % 251)));
    console.log(JSON.stringify({ sha }));
    process.exit(0);
  }
  const out = { entry: page.entry, chunks: page.names, setup: page.counts(), setupError: page.setupError, steps: [] };
  for (const part of page.setupError ? [] : parts) {
    const name = page.names.find((n) => n.includes(part));
    if (!name) throw new Error(`no chunk matching ${part}`);
    let step;
    try {
      const mod = await page.importChunk(name);
      const again = await page.importChunk(name);
      step = {
        sameModule: mod === again,
        exports: Object.keys(mod).sort(),
        run: typeof mod.run === "function" ? await mod.run() : null,
        error: null,
      };
    } catch (e) {
      step = { error: String(e?.message ?? e) };
    }
    out.steps.push({ chunk: name, ...page.counts(), ...step, forged: globalThis.FORGED ?? null });
  }
  out.unhandled = unhandled;
  if (doubles.length) out.workers = workers();
  console.log(JSON.stringify(out));
}
