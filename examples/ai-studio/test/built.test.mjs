// Build checks. Offline: run `npm run build` first (skipped without dist/index.html).
// Server: builds the server target with the forge binary (skipped when it is not built) and
// proves livekit-client never reaches the server (SSR/QuickJS) bundle.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { inflateRawSync } from "node:zlib";

const root = fileURLToPath(new URL("..", import.meta.url));
const forge = process.env.FORGE_BIN ?? join(root, "../../target/debug/forge");
const htmlPath = join(root, "dist/index.html");
// Strings that only exist inside livekit-client's own code.
const LIVEKIT_MARKERS = ["RTCPeerConnection", "LivekitError", "SignalClient"];

function pageScript(html) {
  const m = html.match(/const s="([^"]*)",I=\[0,10,13,34,92,60\],b=new Uint8Array\((\d+)\)/);
  if (!m) return html;
  const [s, len] = [m[1], Number(m[2])];
  const I = [0, 10, 13, 34, 92, 60];
  const b = new Uint8Array(len);
  let a = 0, k = 0, j = 0;
  const p = (g) => { a = ((a << 7) | g) & 16383; if ((k += 7) > 7) b[j++] = a >> (k -= 8); };
  for (let i = 0; i < s.length; i++) { const c = s.charCodeAt(i); if (c > 127) { p(I[(c >> 7) - 1]); p(c & 127); } else p(c); }
  return inflateRawSync(b).toString("utf8");
}

const walk = (dir) => readdirSync(dir).flatMap((f) => (statSync(join(dir, f)).isDirectory() ? walk(join(dir, f)) : [join(dir, f)]));

test("offline single-html: workflow page only, no livekit, no token route", { skip: existsSync(htmlPath) ? false : "run npm run build" }, () => {
  const html = readFileSync(htmlPath, "utf8");
  assert.match(html, /<meta http-equiv="Content-Security-Policy" content="default-src 'none'/);
  const js = pageScript(html);
  assert.ok(js.includes("Effect 4.2.1 · forge:ai mock provider"));
  assert.ok(js.includes("Needs a server"), "voice route renders the offline notice");
  for (const s of [...LIVEKIT_MARKERS, "/api/livekit/token", "Enable microphone", "STUDIO_SESSION_TOKEN"]) assert.ok(!js.includes(s), `offline page must not contain ${s}`);
});

test("server build: livekit-client is absent from the server bundle", { skip: existsSync(forge) ? false : `forge binary not found at ${forge}` }, () => {
  execFileSync(forge, ["build"], { cwd: root, stdio: "pipe" });
  const serverDir = join(root, ".forge/server");
  const server = walk(serverDir).filter((f) => /\.(m?js|json)$/.test(f)).map((f) => readFileSync(f, "utf8")).join("\n");
  assert.ok(server.includes("studio_session"), "token route is in the server bundle");
  for (const s of LIVEKIT_MARKERS) assert.ok(!server.includes(s), `server bundle must not contain ${s}`);
  // ...while the client build does carry it, as a lazily loaded chunk.
  const client = walk(join(root, ".forge/client")).filter((f) => f.endsWith(".js")).map((f) => readFileSync(f, "utf8")).join("\n");
  assert.ok(LIVEKIT_MARKERS.some((s) => client.includes(s)), "client build contains livekit-client");
});
