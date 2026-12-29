// Open each offline demo HTML from a fresh temp dir over file:// in Chromium and WebKit, with
// every non file:/data:/blob: request aborted and recorded, and run a short smoke per demo.
//
// Usage:
//   node tests/browser/offline-demos.mjs [demos dir] [artifacts dir]
//   node tests/browser/offline-demos.mjs --self-test-corrupt <ai-harness.html>   (no browser needed)
//   node tests/browser/offline-demos.mjs --self-test-csp <pack-lazy.html>   (no browser needed)
//   node tests/browser/offline-demos.mjs --linux-lab <linux-lab.html> [artifacts dir]   (Chromium only:
//     Boot, wait <= 120 s for the shell prompt, echo a random CHALLENGE, Stop; writes linux-transcript.txt)
//
// Playwright is resolved like the other tests/browser scripts: require("playwright") honours
// NODE_PATH, so install it outside the repo (see docs/MAC_CHECKS.md). Do not add it to
// tests/browser/node_modules.
// FORGE_OFFLINE_BROWSERS=chromium,webkit[,firefox] selects engines; CHROMIUM_PATH / WEBKIT_PATH pick binaries.
// Screenshots and results.json (every step's PASS/FAIL/SKIP, and the worker probes as INFO) go to the artifacts dir.
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { deflateRawSync, inflateRawSync } from "node:zlib";

const root = resolve(import.meta.dirname, "../..");
const DEFAULT_DEMOS = "/mnt/project-files/nextrs/brief-2026-12/demos";
const BOOT_MS = 60_000;

// ── Packed-script helpers (mirror src/build/html.rs: deflate-raw + base122, CSP pinned by sha256).
const B122_ILLEGAL = [0, 10, 13, 34, 92, 60];
const PACKED = /<script type="module" id="__forge_app">const s="([\s\S]*?)",I=\[0,10,13,34,92,60\],b=new Uint8Array\((\d+)\);([\s\S]*?)<\/script>/;

function base122Decode(text, len) {
  const out = new Uint8Array(len);
  let a = 0, k = 0, j = 0;
  const put = (g) => { a = ((a << 7) | g) & 16383; if ((k += 7) > 7) out[j++] = a >> (k -= 8); };
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c > 127) { put(B122_ILLEGAL[(c >> 7) - 1]); put(c & 127); } else put(c);
  }
  assert.equal(j, len, "base122 text decodes to the declared length");
  return out;
}

function base122Encode(bytes) {
  const groups = [];
  let acc = 0, bits = 0;
  for (const byte of bytes) {
    acc = (acc << 8) | byte;
    bits += 8;
    while (bits >= 7) { bits -= 7; groups.push((acc >> bits) & 0x7f); }
    acc &= (1 << bits) - 1;
  }
  if (bits > 0) groups.push((acc << (7 - bits)) & 0x7f);
  let out = "";
  for (let i = 0; i < groups.length;) {
    const k = B122_ILLEGAL.indexOf(groups[i]);
    if (k >= 0) { out += String.fromCharCode(((k + 1) << 7) | (groups[i + 1] ?? 0)); i += 2; }
    else { out += String.fromCharCode(groups[i]); i += 1; }
  }
  return out;
}

const scriptHash = (element) => {
  const text = element.slice(element.indexOf(">") + 1, -"</script>".length);
  return createHash("sha256").update(text, "utf8").digest("base64");
};

const WASM = "data:application/wasm;base64,";
const CHUNK = /<script type="application\/x-forge-chunk" data-name="([^"]+)"([^>]*)>([\s\S]*?)<\/script>/g;
const APP = /<script type="module" id="__forge_app">[\s\S]*?<\/script>/;
const sha256hex = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Re-pin the offline CSP from the old __forge_app element to the one now in `out`. */
function repin(out, oldElement) {
  const oldHash = scriptHash(oldElement);
  assert.ok(out.includes(`'sha256-${oldHash}'`), "the offline CSP pins the original script");
  return out.replace(`'sha256-${oldHash}'`, `'sha256-${scriptHash(out.match(APP)[0])}'`);
}

/**
 * The JavaScript that holds the embedded wasm, and `rebuild(js)` -> the HTML with that JS swapped in
 * (re-packed, chunk integrity hash and CSP re-pinned). Handles a packed __forge_app script and, since
 * Rolldown chunks, a lazy chunk element (src/build/html.rs loader: base122 + deflate-raw, sha256 in G).
 */
export function unpack(html) {
  const m = html.match(PACKED);
  if (m) {
    const js = inflateRawSync(base122Decode(m[1], Number(m[2]))).toString("utf8");
    return {
      js,
      rebuild(bad) {
        const bytes = deflateRawSync(Buffer.from(bad, "utf8"), { level: 9 });
        const element = `<script type="module" id="__forge_app">const s="${base122Encode(bytes)}",I=[0,10,13,34,92,60],b=new Uint8Array(${bytes.length});${m[3]}</script>`;
        return repin(html.slice(0, m.index) + element + html.slice(m.index + m[0].length), m[0]);
      },
    };
  }
  for (const c of html.matchAll(CHUNK)) {
    const z = / data-deflated="(\d+)"/.exec(c[2]);
    const bytes = z ? inflateRawSync(base122Decode(c[3], Number(z[1]))) : Buffer.from(c[3], "utf8");
    const js = bytes.toString("utf8");
    if (!js.includes(WASM)) continue;
    return {
      js,
      rebuild(bad) {
        const raw = Buffer.from(bad, "utf8");
        const packed = z ? deflateRawSync(raw, { level: 9 }) : null;
        const attrs = packed ? c[2].replace(/ data-deflated="\d+"/, ` data-deflated="${packed.length}"`) : c[2];
        const element = `<script type="application/x-forge-chunk" data-name="${c[1]}"${attrs}>${packed ? base122Encode(packed) : bad}</script>`;
        const swapped = html.slice(0, c.index) + element + html.slice(c.index + c[0].length);
        const app = swapped.match(APP)[0], oldHex = sha256hex(bytes);
        assert.equal(app.split(oldHex).length, 2, `the loader pins chunk ${c[1]} once`);
        return repin(swapped.replace(app, app.replace(oldHex, sha256hex(raw))), app);
      },
    };
  }
  throw new Error("no packed __forge_app script and no chunk with an embedded wasm data URL");
}

// forge pack writes no CSP; its smoke runs under the single-html offline policy (src/build/html.rs
// offline_csp), pinned to the page's one executable script, so CSP holds for pack's loader too.
const offlineCsp = (hash) => `default-src 'none'; script-src 'sha256-${hash}' blob: 'wasm-unsafe-eval'; worker-src blob:; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; connect-src data: blob:; base-uri 'none'; form-action 'none'`;
const CHARSET = '<meta charset="utf-8">';
export function withOfflineCsp(html) {
  if (html.includes("Content-Security-Policy")) return html;
  const app = html.match(APP);
  assert.ok(app && html.includes(CHARSET), "a packed page with <meta charset> and one __forge_app script");
  return html.replace(CHARSET, `${CHARSET}<meta http-equiv="Content-Security-Policy" content="${offlineCsp(scriptHash(app[0]))}">`);
}

async function selfTestCsp(file) {
  const html = await readFile(file, "utf8");
  assert.ok(!html.includes("Content-Security-Policy"), "forge pack output has no CSP of its own");
  const out = withOfflineCsp(html);
  assert.equal(html.match(/<script type="module"/g)?.length, 1, "one executable script");
  assert.ok(out.includes(`script-src 'sha256-${scriptHash(out.match(APP)[0])}' blob:`), "CSP pins the __forge_app script");
  assert.ok(out.indexOf("Content-Security-Policy") < out.indexOf("<script"), "CSP before every script");
  assert.equal(withOfflineCsp(out), out, "idempotent");
  console.log(`self-test ok: ${basename(file)} ${html.length} -> ${out.length} chars, offline CSP pinned`);
}

/** A copy of `html` whose embedded wasm data URL has its magic and a middle span flipped. */
export function corruptWasm(html) {
  const { js, rebuild } = unpack(html);
  const start = js.indexOf(WASM);
  if (start < 0) throw new Error("no embedded data:application/wasm URL");
  const body = start + WASM.length;
  let end = body;
  while (end < js.length && /[A-Za-z0-9+/=]/.test(js[end])) end++;
  const flip = (ch) => (ch === "A" ? "B" : "A");
  const chars = js.slice(body, end).split("");
  for (let i = 0; i < 8; i++) chars[i] = flip(chars[i]); // "\0asm" magic + version
  const mid = Math.floor(chars.length / 2) & ~3;
  for (let i = mid; i < mid + 256 && i < chars.length - 4; i++) chars[i] = flip(chars[i]);
  return rebuild(js.slice(0, body) + chars.join("") + js.slice(end));
}

async function selfTestCorrupt(file) {
  const html = await readFile(file, "utf8");
  const bad = corruptWasm(html);
  const before = unpack(html).js, after = unpack(bad).js;
  assert.equal(after.length, before.length, "same JS length, only base64 characters changed");
  assert.notEqual(after, before);
  assert.ok(bad.includes(`'sha256-${scriptHash(bad.match(APP)[0])}'`), "CSP hash matches the rewritten script");
  const wasm = (js) => Buffer.from(js.slice(js.indexOf("data:application/wasm;base64,") + 29, js.indexOf("data:application/wasm;base64,") + 29 + 8), "base64");
  assert.deepEqual([...wasm(before).subarray(0, 4)], [0, 0x61, 0x73, 0x6d], "original starts with \\0asm");
  assert.notDeepEqual([...wasm(after).subarray(0, 4)], [0, 0x61, 0x73, 0x6d], "corrupted magic");
  console.log(`self-test ok: ${basename(file)} ${html.length} -> ${bad.length} chars, CSP re-pinned, wasm magic flipped`);
}

// ── Browser run.
const results = []; // { demo, engine, step, status: PASS|FAIL|SKIP, detail }
const record = (demo, engine, step, status, detail = "") => {
  results.push({ demo, engine, step, status, detail });
  console.log(`${{ PASS: "✓", SKIP: "-", INFO: "·" }[status] ?? "✗"} ${engine} ${demo}: ${step}${detail ? `  ${detail}` : ""}`);
};

async function step(ctx, name, fn) {
  try {
    const skip = await fn();
    record(ctx.demo, ctx.engine, name, typeof skip === "string" ? "SKIP" : "PASS", typeof skip === "string" ? skip : "");
  } catch (error) {
    record(ctx.demo, ctx.engine, name, "FAIL", String(error?.message ?? error).split("\n")[0].slice(0, 200));
  }
}

const kindOf = (file) => {
  const name = basename(file);
  if (name.startsWith("relay") || name.startsWith("ui-showcase")) return "relay";
  if (name.startsWith("beacon-course")) return "beacon-course";
  if (name.startsWith("ai-harness")) return "ai-harness";
  if (name.startsWith("python-lab-pyodide")) return "python-lab-pyodide";
  if (name.startsWith("python-lab")) return "python-lab";
  if (name.startsWith("ai-studio")) return "ai-studio";
  if (name.startsWith("first-human-test")) return "first-human-test";
  if (name.startsWith("module-worker")) return "module-worker";
  if (name.startsWith("pack-lazy")) return "pack-lazy";
  return "boot-only";
};

async function openPage(browser, file, { viewport, clipboardDenied = false, recordBlobs = false, watchCsp = false }) {
  const context = await browser.newContext({ viewport, acceptDownloads: true });
  const blocked = [], errors = [];
  const external = (url) => !/^(file|data|blob):/.test(url);
  await context.route("**/*", (route) => {
    const url = route.request().url();
    if (external(url)) { blocked.push(url); return route.abort("blockedbyclient"); }
    return route.continue();
  });
  if (typeof context.routeWebSocket === "function") {
    await context.routeWebSocket(/.*/, (ws) => { blocked.push(ws.url()); return ws.close(); });
  }
  context.on("request", (r) => { if (external(r.url()) && !blocked.includes(r.url())) blocked.push(r.url()); });
  if (clipboardDenied) {
    await context.addInitScript(() => {
      const deny = () => Promise.reject(new DOMException("Clipboard permission denied", "NotAllowedError"));
      if (navigator.clipboard) Object.defineProperty(navigator.clipboard, "writeText", { value: deny, configurable: true });
    });
  }
  if (recordBlobs) {
    // Keep every JavaScript blob the loader turns into a module URL, in creation order.
    await context.addInitScript(() => {
      const make = URL.createObjectURL.bind(URL);
      window.__forgeBlobs = [];
      URL.createObjectURL = (blob) => {
        if (blob instanceof Blob && blob.type === "text/javascript") window.__forgeBlobs.push(blob);
        return make(blob);
      };
    });
  }
  if (watchCsp) {
    await context.addInitScript(() => {
      window.__forgeCsp = [];
      document.addEventListener("securitypolicyviolation", (e) => window.__forgeCsp.push(`${e.violatedDirective} ${e.blockedURI}`), true);
    });
  }
  const page = await context.newPage();
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => { if (m.type() === "error") errors.push(`console: ${m.text()}`); });
  await page.goto(pathToFileURL(file).href);
  return { context, page, blocked, errors };
}

const booted = (page) => page.waitForFunction(() => (document.getElementById("__forge_root")?.children.length ?? 0) > 0, null, { timeout: BOOT_MS });

async function smokeRelay(ctx, page) {
  await step(ctx, "palette: slider -> section focused", async () => {
    const apple = await page.evaluate(() => /Mac|iPhone|iPad/.test(navigator.platform));
    const search = page.getByRole("combobox", { name: "Command palette" });
    // The page is server-rendered: it "boots" before React hydrates and listens for the hotkey.
    for (let attempt = 0; attempt < 30 && !(await search.isVisible()); attempt++) {
      await page.keyboard.press(apple ? "Meta+k" : "Control+k");
      await search.waitFor({ timeout: 1_000 }).catch(() => {});
    }
    await search.waitFor({ timeout: 1_000 });
    await page.keyboard.type("slider");
    await page.keyboard.press("Enter");
    await page.locator(".relay-section:focus").waitFor({ timeout: 10_000 });
    assert.ok(page.url().includes("c=slider"), page.url());
  });
  await step(ctx, "Copy theme with clipboard denied -> manual-copy dialog", async () => {
    const fan = page.getByRole("button", { name: "Theme actions" });
    await fan.click();
    await page.getByRole("group", { name: "Theme actions" }).getByRole("button", { name: "Copy theme" }).click();
    const manual = page.getByRole("dialog", { name: "Copy it yourself" });
    await manual.waitFor({ timeout: 10_000 });
    assert.match(await manual.getByRole("textbox").inputValue(), /^<Theme /);
    await page.keyboard.press("Escape");
  });
}

async function smokeCourse(ctx, page) {
  const overlay = page.locator("[data-overlay]");
  await step(ctx, "start, move, Esc pauses", async () => {
    await page.locator("[data-actions] button").first().click();
    await overlay.waitFor({ state: "hidden" });
    await page.keyboard.down("w");
    await page.waitForTimeout(700);
    // Each frame advances at most 5 fixed steps, so slow CI frames need more wall time for 0.1 s.
    await page.waitForFunction(() => Number(document.querySelector("[data-time]")?.textContent) > 0, null, { timeout: 10_000 }).catch(() => {});
    await page.keyboard.up("w");
    const time = Number(await page.locator("[data-time]").textContent());
    assert.ok(time > 0, `HUD time ${time}`);
    await page.keyboard.press("Escape");
    await overlay.waitFor({ state: "visible" });
    assert.match(await page.locator("[data-title]").textContent(), /Paused/);
  });
  await step(ctx, "switch renderer keeps camera yaw", async () => {
    const select = page.locator("[data-renderer]");
    const values = await select.locator("option").evaluateAll((os) => os.map((o) => o.value));
    if (values.length < 2) return `only one renderer in this build (${values.join(",") || "none"})`;
    const hook = await page.evaluate(() => typeof window.__course?.camera === "function" || typeof window.__course?.camera === "object");
    const yaw = () => page.evaluate(() => { const c = typeof window.__course.camera === "function" ? window.__course.camera() : window.__course.camera; return c.yaw; });
    const before = hook ? await yaw() : null;
    const current = await select.inputValue();
    await select.selectOption(values.find((v) => v !== current));
    await page.locator("[data-backend]").waitFor();
    if (!hook) return "no window.__course debug hook in this build; renderer switched, yaw not compared";
    assert.equal(await yaw(), before);
  });
}

const doc = (paragraphs) => Buffer.from(paragraphs.join("\n\n"), "utf8");

async function chooseFile(page, name, buffer) {
  const [chooser] = await Promise.all([page.waitForEvent("filechooser"), page.getByRole("button", { name: "Open file…" }).click()]);
  await chooser.setFiles({ name, mimeType: "text/markdown", buffer });
}

async function smokeHarness(ctx, page) {
  const status = page.getByTestId("status");
  await step(ctx, "load doc, Route, label + latency", async () => {
    await chooseFile(page, "contact.md", doc([
      "Email alice@example.com to schedule the review meeting for Tuesday at 10.",
      "What is 17 times 23 plus the shipping cost?",
      "Summarize the attached quarterly report in three bullet points.",
    ]));
    await page.getByRole("button", { name: "Route", exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="status"]')?.textContent === "done", null, { timeout: BOOT_MS });
    const list = await page.locator(".harness-list").textContent();
    assert.match(list, /search|summarize|calculate|schedule|code/, "a label per snippet");
    assert.match(list, /\d(\.\d+)? ?m?s/, "per-snippet latency");
    assert.ok(!(await page.getByText("Total latency", { exact: true }).locator("..").textContent()).includes("…"), "total latency shown");
  });
  await step(ctx, "export has redacted fields", async () => {
    const [download] = await Promise.all([page.waitForEvent("download"), page.getByRole("button", { name: "Export redacted session" }).click()]);
    const json = JSON.parse(await readFile(await download.path(), "utf8"));
    assert.equal(json.redacted, true);
    const text = JSON.stringify(json);
    assert.ok(!text.includes("alice@example.com"), "email removed");
    assert.ok(text.includes("[email]"), "email marker present");
  });
  await step(ctx, "Cancel stops routing", async () => {
    const long = Array.from({ length: 1500 }, (_, i) => `Paragraph ${i}: summarize the meeting notes and schedule a follow-up with the team about item ${i}.`);
    await chooseFile(page, "long.md", doc(long));
    // The worker routes 1500 snippets in well under a second, so Cancel used to race the end of the
    // run. Hold the run open on the page side: let the first 5 results through and keep the rest
    // (and "done") until after Cancel, then deliver them to prove stale messages change nothing.
    await page.evaluate(() => {
      const post = Worker.prototype.postMessage;
      Worker.prototype.postMessage = function (message, ...rest) {
        if (message?.type === "route" && !window.__releaseRoute) {
          const deliver = this.onmessage, held = [];
          let passed = 0;
          this.onmessage = (event) => {
            const type = event.data?.type;
            if (type === "result" && passed < 5) { passed += 1; deliver.call(this, event); }
            else if (type === "result" || type === "done") held.push(event);
            else deliver.call(this, event);
          };
          window.__heldRoute = held;
          window.__releaseRoute = () => { Worker.prototype.postMessage = post; held.forEach((event) => deliver.call(this, event)); return held.length; };
        }
        return post.call(this, message, ...rest);
      };
    });
    const routed = () => page.getByText("Routed", { exact: true }).locator("..").textContent();
    await page.getByRole("button", { name: "Route", exact: true }).click();
    await page.waitForFunction(() => [...document.querySelectorAll(".forge-ui-stat")].some((e) => e.textContent === "Routed5/1500"), null, { timeout: BOOT_MS });
    // A held result means the worker is still sending this run when Cancel is pressed.
    await page.waitForFunction(() => window.__heldRoute.length > 0, null, { timeout: BOOT_MS });
    assert.equal(await status.textContent(), "running");
    await page.getByRole("button", { name: "Cancel", exact: true }).click();
    await page.waitForFunction(() => document.querySelector('[data-testid="status"]')?.textContent === "cancelled", null, { timeout: 15_000 });
    await page.evaluate(() => window.__releaseRoute());
    // Two frames: long enough for the per-frame result flush to run on anything delivered.
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
    assert.equal(await status.textContent(), "cancelled", "late results do not revive a cancelled run");
    assert.equal(await routed(), "Routed5/1500", "no result after Cancel is shown");
  });
}

async function smokePython(ctx, page) {
  await step(ctx, "MicroPython label, Run, seed change rebuilds mesh", async () => {
    // Ready: "MicroPython <version> (…)", not "Starting MicroPython…" or "Python failed to start".
    await page.waitForFunction(() => /^MicroPython /.test(document.querySelector('[data-testid="interpreter"]')?.textContent ?? ""), null, { timeout: BOOT_MS });
    await page.getByRole("button", { name: "Run", exact: true }).click();
    await page.getByTestId("run-status").waitFor({ timeout: BOOT_MS });
    const caption = page.getByText(/ · hash /);
    await caption.waitFor({ timeout: BOOT_MS });
    const before = await caption.textContent();
    const seed = page.getByLabel("Seed");
    await seed.fill(String(Number(await seed.inputValue()) + 1));
    const hash = (t) => t.match(/hash (\S+)/)?.[1];
    // The caption shows the new seed at once; its hash changes only when Python returns the new mesh.
    await page.waitForFunction((b) => { const el = [...document.querySelectorAll("*")].find((e) => e.children.length === 0 && / · hash /.test(e.textContent ?? "")); return el && el.textContent.match(/hash (\S+)/)?.[1] !== b; }, hash(before), { timeout: BOOT_MS }).catch(() => {});
    const after = await caption.textContent();
    assert.notEqual(hash(after), hash(before), "mesh hash changed with the seed");
    // Vertex count is reported, not required to differ: geometry.py keeps the vertex count per detail level.
  });
}

async function smokePyodide(ctx, page) {
  await step(ctx, "CPython 3.14 (Pyodide 314.0.8) boots; print(sys.version), sum(range(10)) is 45", async () => {
    await page.waitForFunction(() => /^CPython 3\.14\.\d+ \(Pyodide 314\.0\.8/.test(document.querySelector('[data-testid="interpreter"]')?.textContent ?? ""), null, { timeout: 120_000 });
    const code = page.getByLabel("Python code");
    const run = page.getByRole("button", { name: "Run", exact: true });
    await code.fill("import sys\nprint(sys.version)");
    await run.click();
    await page.waitForFunction(() => /^3\.14\./.test(document.querySelector('[data-testid="output"]')?.textContent ?? ""), null, { timeout: BOOT_MS });
    await code.fill("sum(range(10))");
    await run.click();
    await page.waitForFunction(() => document.querySelector('[data-testid="value"]')?.textContent.trim() === "45", null, { timeout: BOOT_MS });
  });
}

async function smokeStudio(ctx, page) {
  await step(ctx, "Run workflow, Interrupt", async () => {
    await page.getByLabel("Mock delay per word (ms)").fill("150");
    await page.getByTestId("run").click();
    await page.getByTestId("interrupt").click({ timeout: 10_000 });
    await page.getByTestId("run").waitFor({ timeout: 15_000 });
    assert.match(await page.getByTestId("run").textContent(), /^(Resume|Run)/);
  });
}

// tools/ci/first-human-test.sh: the click lazy-imports app/heavy.js, whose run() returns 42.
async function smokeFirstHuman(ctx, page) {
  const heavyBlobs = () => page.evaluate(async () => {
    const texts = await Promise.all(window.__forgeBlobs.map((b) => b.text()));
    return { total: texts.length, heavy: texts.filter((t) => t.includes("HEAVY_MARKER")).length, ran: globalThis.HEAVY_MARKER ?? null };
  });
  await step(ctx, "lazy chunk blob module appears only after the click; page shows 42", async () => {
    const before = await heavyBlobs();
    assert.ok(before.total > 0, "the loader made module blobs for the entry and route chunks");
    assert.equal(before.heavy, 0, "no heavy chunk module before the click");
    assert.equal(before.ran, null, "heavy.js has not run");
    await page.locator("#inc").click();
    await page.waitForFunction(() => document.getElementById("heavy-result")?.textContent === "42", null, { timeout: 15_000 });
    const after = await heavyBlobs();
    assert.equal(after.heavy, 1, `one heavy chunk module after the click (${after.total} blobs)`);
    assert.ok(after.total > before.total, "a new blob module was created by the click");
    assert.equal(after.ran, "heavy ran");
  });
}

// tests/browser/fixtures/module-worker: Start lazy-loads py-start.js, which starts py.worker.js with
// { type: "module" } (top-level await, lazy import("./heavy.js") per message); Forge runs its module
// build as a classic blob: worker (src/build/chunks.rs classic_host).
async function smokeModuleWorker(ctx, page) {
  await step(ctx, "Start -> worker from blob: replies; top-level await ran; heavy.js only after import()", async () => {
    const start = page.locator("#start[data-ready]");
    await start.waitFor({ timeout: BOOT_MS });
    const [worker] = await Promise.all([page.waitForEvent("worker", { timeout: 30_000 }), start.click()]);
    assert.match(worker.url(), /^blob:/, "the worker starts from a blob: URL");
    await page.waitForFunction(() => (document.getElementById("worker-result")?.textContent ?? "") !== "", null, { timeout: 30_000 });
    const text = await page.locator("#worker-result").textContent();
    assert.ok(!text.startsWith("error:"), text);
    assert.deepEqual(JSON.parse(text), {
      boot: "booted", doc: "undefined", heavyBefore: 0, heavyAfter: 1, out: "HEAVY_MARKER:ping",
      tag: "SHARED_MARKER:worker:1", violations: [], page: "SHARED_MARKER:page:1",
    });
  });
}

// tests/browser/fixtures/pack-lazy (forge pack): Load imports heavy.js, whose code is an inert chunk until then.
async function smokePackLazy(ctx, page) {
  const state = () => page.evaluate(async () => {
    const texts = await Promise.all(window.__forgeBlobs.map((b) => b.text()));
    return { total: texts.length, heavy: texts.filter((t) => t.includes("HEAVY_MARKER")).length, ran: globalThis.__heavyLoaded === true, shown: document.getElementById("pack-result")?.textContent ?? "" };
  });
  await step(ctx, "heavy module's marker absent before Load, present after", async () => {
    await page.locator("#load[data-ready]").waitFor({ timeout: BOOT_MS });
    const before = await state();
    assert.ok(before.total > 0, "the loader made module blobs for the entry chunks");
    assert.equal(before.heavy, 0, "no module holding HEAVY_MARKER before Load");
    assert.equal(before.ran, false, "heavy.js has not run");
    assert.equal(before.shown, "");
    await page.locator("#load").click();
    await page.waitForFunction(() => (document.getElementById("pack-result")?.textContent ?? "") !== "", null, { timeout: 15_000 });
    const after = await state();
    assert.equal(after.shown, "SHARED_MARKER HEAVY_MARKER");
    assert.equal(after.heavy, 1, `one heavy chunk module after Load (${after.total} blobs)`);
    assert.equal(after.ran, true);
  });
}

const SMOKE = { relay: smokeRelay, "beacon-course": smokeCourse, "ai-harness": smokeHarness, "python-lab": smokePython, "python-lab-pyodide": smokePyodide, "ai-studio": smokeStudio, "first-human-test": smokeFirstHuman, "module-worker": smokeModuleWorker, "pack-lazy": smokePackLazy };
const CSP_WATCHED = new Set(["module-worker", "pack-lazy", "python-lab-pyodide"]);

// ── Worker probes (information only, never fail the job): what each engine starts from a file://
// page under the single-html offline CSP. Each probe replies "ok" or reports its error.
const PROBE_JS = `
const B = (s) => URL.createObjectURL(new Blob([s], { type: "text/javascript" }));
const TLA = "const x = await Promise.resolve('ok'); self.postMessage(x);";
const probes = [
  ["1 blob: module worker, one module, top-level await", () => [B(TLA), { type: "module" }]],
  ["2 blob: module worker, static import of a page blob", () => [B("import { v } from " + JSON.stringify(B("export const v = 'ok';")) + "; self.postMessage(v);"), { type: "module" }]],
  ["3 blob: module worker, import() of a page blob", () => [B("const { v } = await import(" + JSON.stringify(B("export const v = 'ok';")) + "); self.postMessage(v);"), { type: "module" }]],
  ["4 data: module worker (CSP worker-src blob: only)", () => ["data:text/javascript," + encodeURIComponent(TLA), { type: "module" }]],
  ["5 blob: classic worker, Forge's classic host (async function, top-level await)", () => [B('(async()=>{"use strict";' + TLA + '})().catch((e)=>setTimeout(()=>{throw e}));'), undefined]],
  ["6 blob: classic worker inherits the page CSP (eval refused)", () => [B("let r = 'eval allowed'; try { eval('1'); } catch { r = 'ok'; } self.postMessage(r);"), undefined]],
];
const violations = [];
document.addEventListener("securitypolicyviolation", (e) => violations.push(e.violatedDirective + " " + e.blockedURI));
const run = ([name, make]) => new Promise((resolve) => {
  const done = (ok, detail) => { clearTimeout(timer); resolve({ name, ok, detail }); };
  const timer = setTimeout(() => done(false, "no reply or error event in 5 s"), 5000);
  try {
    const w = new Worker(...make());
    w.onmessage = (e) => done(e.data === "ok", String(e.data));
    w.onerror = (e) => { e.preventDefault?.(); done(false, "error event: " + (e.message || "(no message)")); };
  } catch (e) {
    done(false, "constructor threw " + (e?.name ?? "") + ": " + (e?.message ?? e));
  }
});
window.__probes = (async () => { const out = []; for (const p of probes) out.push(await run(p)); return { out, violations }; })();
`;

async function workerProbes(engine, browser) {
  const dir = await mkdtemp(join(tmpdir(), "forge-probes-"));
  const file = join(dir, "worker-probes.html");
  await writeFile(file, withOfflineCsp(`<!doctype html><html><head>${CHARSET}<title>worker probes</title></head><body><script type="module" id="__forge_app">${PROBE_JS}</script></body></html>`));
  const context = await browser.newContext();
  const logs = [];
  try {
    const page = await context.newPage();
    page.on("console", (m) => { if (m.type() === "error" || m.type() === "warning") logs.push(m.text().slice(0, 160)); });
    page.on("pageerror", (e) => logs.push(`pageerror: ${e.message}`.slice(0, 160)));
    await page.goto(pathToFileURL(file).href);
    const { out, violations } = await page.evaluate(() => window.__probes);
    for (const p of out) record("worker-probes", engine, p.name, "INFO", `${p.ok ? "PASS" : "FAIL"} ${p.detail}`);
    record("worker-probes", engine, "CSP violations / console", "INFO", [...violations, ...logs].join(" | ").slice(0, 600) || "none");
  } catch (e) {
    record("worker-probes", engine, "probe page", "INFO", `FAIL ${String(e?.message ?? e).split("\n")[0].slice(0, 200)}`);
  } finally {
    await context.close();
  }
}

async function runDemo(engine, browser, file, out) {
  const kind = kindOf(file), demo = basename(file, ".html");
  const ctx = { demo, engine };
  for (const [label, viewport] of [["desktop", { width: 1280, height: 800 }], ["mobile", { width: 390, height: 844 }]]) {
    const run = await openPage(browser, file, { viewport, clipboardDenied: kind === "relay", recordBlobs: kind === "first-human-test" || kind === "pack-lazy", watchCsp: CSP_WATCHED.has(kind) });
    try {
      await step({ demo, engine }, `${label}: boots (#__forge_root has children)`, () => booted(run.page));
      if (label === "desktop" && SMOKE[kind]) await SMOKE[kind](ctx, run.page);
      await run.page.screenshot({ path: join(out, `${demo}-${engine}-${label}.png`), fullPage: false }).catch(() => {});
      record(demo, engine, `${label}: zero blocked external requests`, run.blocked.length ? "FAIL" : "PASS", run.blocked.slice(0, 3).join(" "));
      record(demo, engine, `${label}: no console errors`, run.errors.length ? "FAIL" : "PASS", run.errors.slice(0, 2).join(" | "));
      if (CSP_WATCHED.has(kind)) {
        const csp = await run.page.evaluate(() => window.__forgeCsp).catch((e) => [`unreadable: ${e}`]);
        record(demo, engine, `${label}: no CSP violations`, csp.length ? "FAIL" : "PASS", csp.slice(0, 2).join(" | "));
      }
    } finally {
      await run.context.close();
    }
  }
  if (kind === "ai-harness") await corruptCheck(engine, browser, file, out);
}

async function corruptCheck(engine, browser, file, out) {
  const demo = `${basename(file, ".html")} (corrupt wasm)`;
  const dir = await mkdtemp(join(tmpdir(), "forge-corrupt-"));
  const bad = join(dir, "ai-harness-corrupt.html");
  await writeFile(bad, corruptWasm(await readFile(file, "utf8")));
  const run = await openPage(browser, bad, { viewport: { width: 1280, height: 800 } });
  try {
    await step({ demo, engine }, "shows a readable error instead of hanging", async () => {
      await booted(run.page);
      await run.page.getByRole("button", { name: "Use sample" }).click();
      const route = run.page.getByRole("button", { name: "Route", exact: true });
      if (await route.isEnabled()) await route.click().catch(() => {});
      await run.page.waitForFunction(() => document.querySelector('[data-testid="status"]')?.textContent === "error", null, { timeout: 30_000 });
      const alert = run.page.getByText("Routing failed");
      await alert.waitFor();
      const message = await alert.locator("..").textContent();
      assert.ok(message.trim().length > "Routing failed".length, `error text: ${message}`);
    });
    await run.page.screenshot({ path: join(out, `ai-harness-corrupt-${engine}.png`) }).catch(() => {});
    record(demo, engine, "zero blocked external requests", run.blocked.length ? "FAIL" : "PASS", run.blocked.slice(0, 3).join(" "));
  } finally {
    await run.context.close();
  }
}

// examples/linux-lab (app/page.tsx, app/_linux/console.ts): "Boot" / "Stop" buttons, the console
// in `.lab-term pre` (escapes already stripped by splitConsole), a "Command" text input (Enter sends
// the line). The base shell prompt is `base ~ # ` followed by ESC[6n; the page strips the escape, and
// so does this check in case a build does not.
const LINUX_TERM = ".lab-term pre";
async function linuxLab(file, out) {
  await mkdir(out, { recursive: true });
  const dir = await mkdtemp(join(tmpdir(), "forge-linux-"));
  const copy = join(dir, basename(file));
  await copyFile(file, copy);
  const playwright = createRequire(import.meta.url)("playwright");
  const browser = await playwright.chromium.launch(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {});
  const engine = "chromium", demo = basename(file, ".html"), ctx = { demo, engine };
  const challenge = `CHALLENGE-${randomBytes(6).toString("hex")}`;
  const terminal = (sel) => (document.querySelector(sel)?.textContent ?? "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");
  let transcript = "", pageText = "";
  const stacks = [];
  try {
    const run = await openPage(browser, copy, { viewport: { width: 1280, height: 800 } });
    const page = run.page;
    page.on("pageerror", (e) => stacks.push(e.stack ?? e.message));
    try {
      await step(ctx, "boots (#__forge_root has children)", () => booted(page));
      await step(ctx, "Boot -> `base ~ # ` prompt within 120 s", async () => {
        await page.getByRole("button", { name: "Boot", exact: true }).click();
        await page.waitForFunction((sel) => {
          const text = (document.querySelector(sel)?.textContent ?? "").replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\r/g, "");
          return /(^|\n)base [^\n]*# $/.test(text);
        }, LINUX_TERM, { timeout: 120_000 });
      });
      await step(ctx, `echo ${challenge} echoes back`, async () => {
        const input = page.getByRole("textbox", { name: "Command", exact: true });
        // fill() waits until the input is enabled (phase "running").
        await input.fill(`echo ${challenge}`);
        await input.press("Enter");
        await page.waitForFunction(({ sel, c }) => (document.querySelector(sel)?.textContent ?? "").split("\n").some((l) => l.trim() === c), { sel: LINUX_TERM, c: challenge }, { timeout: 30_000 });
      });
      await step(ctx, "Stop -> Boot enabled again within 10 s", async () => {
        await page.getByRole("button", { name: "Stop", exact: true }).click();
        // The page waits up to 5 s for the guest, then terminates its worker; phase returns to idle.
        await page.getByRole("button", { name: "Boot", exact: true }).and(page.locator(":enabled")).waitFor({ timeout: 10_000 });
      });
      transcript = await page.evaluate(terminal, LINUX_TERM).catch((e) => `transcript unavailable: ${e}`);
      pageText = await page.evaluate(() => document.body.innerText).catch((e) => `page text unavailable: ${e}`);
      await page.screenshot({ path: join(out, `${demo}-${engine}.png`) }).catch(() => {});
      record(demo, engine, "zero blocked external requests", run.blocked.length ? "FAIL" : "PASS", run.blocked.slice(0, 3).join(" "));
      record(demo, engine, "no console errors", run.errors.length ? "FAIL" : "PASS", run.errors.slice(0, 2).join(" | "));
    } finally {
      await run.context.close();
    }
  } finally {
    await browser.close();
  }
  await writeFile(join(out, "linux-transcript.txt"), `challenge: ${challenge}\n\n${transcript}\n\n── page text\n${pageText}\n\n── page errors\n${stacks.join("\n\n")}\n`);
  await writeFile(join(out, "results.json"), JSON.stringify({ engines: [engine], demos: [basename(file)], challenge, results }, null, 2));
  const failed = results.filter((r) => r.status === "FAIL");
  // The job log is often all a reader has: show what the page said and where it threw.
  if (failed.length) console.log(`── page text (tail)\n${pageText.split("\n").slice(-40).join("\n")}\n── page errors\n${stacks.join("\n\n")}`);
  console.log(`${results.length - failed.length} PASS, ${failed.length} FAIL. Transcript: ${join(out, "linux-transcript.txt")}`);
  if (failed.length) process.exitCode = 1;
}

async function main() {
  if (process.argv[2] === "--linux-lab") return linuxLab(resolve(process.argv[3]), resolve(process.argv[4] ?? process.env.FORGE_BROWSER_ARTIFACTS ?? join(root, ".forge/browser-linux-lab")));
  if (process.argv[2] === "--self-test-csp") return selfTestCsp(resolve(process.argv[3] ?? join(DEFAULT_DEMOS, "pack-lazy.html")));
  if (process.argv[2] === "--self-test-corrupt") return selfTestCorrupt(resolve(process.argv[3] ?? join(DEFAULT_DEMOS, "ai-harness.html")));
  const demos = resolve(process.argv[2] ?? DEFAULT_DEMOS);
  const out = resolve(process.argv[3] ?? process.env.FORGE_BROWSER_ARTIFACTS ?? join(root, ".forge/browser-offline-demos"));
  await mkdir(out, { recursive: true });
  const files = (await readdir(demos)).filter((f) => f.endsWith(".html")).sort();
  assert.ok(files.length > 0, `no .html files in ${demos}`);
  // require() honours NODE_PATH, so Playwright installed outside the repo works.
  const playwright = createRequire(import.meta.url)("playwright");
  const engines = (process.env.FORGE_OFFLINE_BROWSERS ?? "chromium,webkit").split(",").map((s) => s.trim()).filter(Boolean);
  for (const engine of engines) {
    assert.ok(["chromium", "webkit", "firefox"].includes(engine), `unsupported engine ${engine}`);
    const options = engine === "chromium"
      ? { args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader"], ...(process.env.CHROMIUM_PATH ? { executablePath: process.env.CHROMIUM_PATH } : {}) }
      : engine === "webkit" && process.env.WEBKIT_PATH ? { executablePath: process.env.WEBKIT_PATH } : {};
    const browser = await playwright[engine].launch(options);
    try {
      await workerProbes(engine, browser);
      for (const name of files) {
        // Copy only the HTML: nothing next to it can be loaded by accident.
        const dir = await mkdtemp(join(tmpdir(), "forge-offline-"));
        const file = join(dir, name);
        if (kindOf(name) === "pack-lazy") await writeFile(file, withOfflineCsp(await readFile(join(demos, name), "utf8")));
        else await copyFile(join(demos, name), file);
        await runDemo(engine, browser, file, out);
      }
    } finally {
      await browser.close();
    }
  }
  const failed = results.filter((r) => r.status === "FAIL");
  console.log("\n| demo | engine | step | result | detail |\n|---|---|---|---|---|");
  for (const r of results) console.log(`| ${r.demo} | ${r.engine} | ${r.step} | ${r.status} | ${r.detail.replaceAll("|", "\\|")} |`);
  const count = (status) => results.filter((r) => r.status === status).length;
  console.log(`\n${count("PASS")} PASS, ${failed.length} FAIL, ${count("SKIP")} SKIP, ${count("INFO")} INFO (probes). Screenshots: ${out}`);
  await writeFile(join(out, "results.json"), JSON.stringify({ engines, demos: files, results }, null, 2));
  if (failed.length) process.exitCode = 1;
}

await main();
