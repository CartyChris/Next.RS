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
import { readFileSync } from "node:fs";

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
    return "data:text/javascript;base64," + Buffer.from(blob.text_).toString("base64");
  };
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
        run: typeof mod.run === "function" ? mod.run() : null,
        error: null,
      };
    } catch (e) {
      step = { error: String(e?.message ?? e) };
    }
    out.steps.push({ chunk: name, ...page.counts(), ...step, forged: globalThis.FORGED ?? null });
  }
  out.unhandled = unhandled;
  console.log(JSON.stringify(out));
}
