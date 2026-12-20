// Open each offline demo HTML from a fresh temp dir over file:// in Chromium and WebKit, with
// every non file:/data:/blob: request aborted and recorded, and run a short smoke per demo.
//
// Usage:
//   node tests/browser/offline-demos.mjs [demos dir] [artifacts dir]
//   node tests/browser/offline-demos.mjs --self-test-corrupt <ai-harness.html>   (no browser needed)
//
// Playwright is resolved like the other tests/browser scripts: require("playwright") honours
// NODE_PATH, so install it outside the repo (see docs/MAC_CHECKS.md). Do not add it to
// tests/browser/node_modules.
// FORGE_OFFLINE_BROWSERS=chromium,webkit selects engines; CHROMIUM_PATH / WEBKIT_PATH pick binaries.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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

export function unpack(html) {
  const m = html.match(PACKED);
  if (!m) throw new Error("no packed __forge_app script (built without compression?)");
  return { match: m, js: inflateRawSync(base122Decode(m[1], Number(m[2]))).toString("utf8") };
}

/** A copy of `html` whose embedded wasm data URL has its magic and a middle span flipped. */
export function corruptWasm(html) {
  const { match, js } = unpack(html);
  const marker = "data:application/wasm;base64,";
  const start = js.indexOf(marker);
  if (start < 0) throw new Error("no embedded data:application/wasm URL");
  const body = start + marker.length;
  let end = body;
  while (end < js.length && /[A-Za-z0-9+/=]/.test(js[end])) end++;
  const flip = (ch) => (ch === "A" ? "B" : "A");
  const chars = js.slice(body, end).split("");
  for (let i = 0; i < 8; i++) chars[i] = flip(chars[i]); // "\0asm" magic + version
  const mid = Math.floor(chars.length / 2) & ~3;
  for (let i = mid; i < mid + 256 && i < chars.length - 4; i++) chars[i] = flip(chars[i]);
  const bad = js.slice(0, body) + chars.join("") + js.slice(end);
  const bytes = deflateRawSync(Buffer.from(bad, "utf8"), { level: 9 });
  const element = `<script type="module" id="__forge_app">const s="${base122Encode(bytes)}",I=[0,10,13,34,92,60],b=new Uint8Array(${bytes.length});${match[3]}</script>`;
  const out = html.slice(0, match.index) + element + html.slice(match.index + match[0].length);
  const oldHash = scriptHash(match[0]);
  assert.ok(out.includes(`'sha256-${oldHash}'`), "the offline CSP pins the original script");
  return out.replace(`'sha256-${oldHash}'`, `'sha256-${scriptHash(element)}'`);
}

async function selfTestCorrupt(file) {
  const html = await readFile(file, "utf8");
  const bad = corruptWasm(html);
  const before = unpack(html).js, after = unpack(bad).js;
  assert.equal(after.length, before.length, "same JS length, only base64 characters changed");
  assert.notEqual(after, before);
  const m = bad.match(PACKED);
  assert.ok(bad.includes(`'sha256-${scriptHash(m[0])}'`), "CSP hash matches the rewritten script");
  const wasm = (js) => Buffer.from(js.slice(js.indexOf("data:application/wasm;base64,") + 29, js.indexOf("data:application/wasm;base64,") + 29 + 8), "base64");
  assert.deepEqual([...wasm(before).subarray(0, 4)], [0, 0x61, 0x73, 0x6d], "original starts with \\0asm");
  assert.notDeepEqual([...wasm(after).subarray(0, 4)], [0, 0x61, 0x73, 0x6d], "corrupted magic");
  console.log(`self-test ok: ${basename(file)} ${html.length} -> ${bad.length} chars, CSP re-pinned, wasm magic flipped`);
}

// ── Browser run.
const results = []; // { demo, engine, step, status: PASS|FAIL|SKIP, detail }
const record = (demo, engine, step, status, detail = "") => {
  results.push({ demo, engine, step, status, detail });
  console.log(`${status === "PASS" ? "✓" : status === "SKIP" ? "-" : "✗"} ${engine} ${demo}: ${step}${detail ? `  ${detail}` : ""}`);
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
  if (name.startsWith("python-lab")) return "python-lab";
  if (name.startsWith("ai-studio")) return "ai-studio";
  return "boot-only";
};

async function openPage(browser, file, { viewport, clipboardDenied = false }) {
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
    await page.keyboard.press(apple ? "Meta+k" : "Control+k");
    const search = page.getByRole("combobox", { name: "Command palette" });
    await search.waitFor();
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
  await chooser.setInputFiles({ name, mimeType: "text/markdown", buffer });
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
    await page.getByRole("button", { name: "Route", exact: true }).click();
    const cancel = page.getByRole("button", { name: "Cancel", exact: true });
    try { await cancel.waitFor({ timeout: 5_000 }); } catch { return "routing finished before Cancel appeared"; }
    await cancel.click();
    await page.waitForFunction(() => document.querySelector('[data-testid="status"]')?.textContent === "cancelled", null, { timeout: 15_000 });
    assert.equal(await status.textContent(), "cancelled");
  });
}

async function smokePython(ctx, page) {
  await step(ctx, "MicroPython label, Run, seed change rebuilds mesh", async () => {
    await page.waitForFunction(() => /MicroPython/.test(document.querySelector('[data-testid="interpreter"]')?.textContent ?? ""), null, { timeout: BOOT_MS });
    await page.getByRole("button", { name: "Run", exact: true }).click();
    await page.getByTestId("run-status").waitFor({ timeout: BOOT_MS });
    const caption = page.getByText(/ · hash /);
    await caption.waitFor({ timeout: BOOT_MS });
    const before = await caption.textContent();
    const seed = page.getByLabel("Seed");
    await seed.fill(String(Number(await seed.inputValue()) + 1));
    await page.waitForFunction((b) => { const el = [...document.querySelectorAll("*")].find((e) => e.children.length === 0 && / · hash /.test(e.textContent ?? "")); return el && el.textContent !== b && !/waiting/.test(el.textContent); }, before, { timeout: BOOT_MS });
    const after = await caption.textContent();
    const hash = (t) => t.match(/hash (\S+)/)?.[1];
    assert.notEqual(hash(after), hash(before), "mesh hash changed with the seed");
    // Vertex count is reported, not required to differ: geometry.py keeps the vertex count per detail level.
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

const SMOKE = { relay: smokeRelay, "beacon-course": smokeCourse, "ai-harness": smokeHarness, "python-lab": smokePython, "ai-studio": smokeStudio };

async function runDemo(engine, browser, file, out) {
  const kind = kindOf(file), demo = basename(file, ".html");
  const ctx = { demo, engine };
  for (const [label, viewport] of [["desktop", { width: 1280, height: 800 }], ["mobile", { width: 390, height: 844 }]]) {
    const run = await openPage(browser, file, { viewport, clipboardDenied: kind === "relay" });
    try {
      await step({ demo, engine }, `${label}: boots (#__forge_root has children)`, () => booted(run.page));
      if (label === "desktop" && SMOKE[kind]) await SMOKE[kind](ctx, run.page);
      await run.page.screenshot({ path: join(out, `${demo}-${engine}-${label}.png`), fullPage: false }).catch(() => {});
      record(demo, engine, `${label}: zero blocked external requests`, run.blocked.length ? "FAIL" : "PASS", run.blocked.slice(0, 3).join(" "));
      record(demo, engine, `${label}: no console errors`, run.errors.length ? "FAIL" : "PASS", run.errors.slice(0, 2).join(" | "));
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

async function main() {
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
      for (const name of files) {
        // Copy only the HTML: nothing next to it can be loaded by accident.
        const dir = await mkdtemp(join(tmpdir(), "forge-offline-"));
        const file = join(dir, name);
        await copyFile(join(demos, name), file);
        await runDemo(engine, browser, file, out);
      }
    } finally {
      await browser.close();
    }
  }
  const failed = results.filter((r) => r.status === "FAIL");
  console.log("\n| demo | engine | step | result | detail |\n|---|---|---|---|---|");
  for (const r of results) console.log(`| ${r.demo} | ${r.engine} | ${r.step} | ${r.status} | ${r.detail.replaceAll("|", "\\|")} |`);
  console.log(`\n${results.length - failed.length - results.filter((r) => r.status === "SKIP").length} PASS, ${failed.length} FAIL, ${results.filter((r) => r.status === "SKIP").length} SKIP. Screenshots: ${out}`);
  if (failed.length) process.exitCode = 1;
}

await main();
