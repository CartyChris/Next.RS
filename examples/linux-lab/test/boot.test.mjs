// Genuine runtime: the page's worker logic (kernel-host.ts) on the patched browser SDK that the
// build bundles (app/_vendor/unkernel/web.mjs), booting the embedded payload (app/_vendor/
// unkernel.wasm.gz), with fetch and WebSocket trapped. Node >= 24.20 only (JSPI).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { blockNetwork, gunzip, lock, needsNode24, sha256, waitFor } from "./node24.mjs";

const vendor = new URL("../app/_vendor/unkernel/web.mjs", import.meta.url);
const gz = new URL("../app/_vendor/unkernel.wasm.gz", import.meta.url);
const wasm = new URL("../.forge/wasm/levelcheck.wasm", import.meta.url);
const skip = needsNode24 || (!existsSync(vendor) || !existsSync(gz) ? "app/_vendor missing: npm run prepare-kernel" : false);

test("the embedded payload boots: challenge, report, level, file round trip, health, stop", { skip, timeout: 180000 }, async () => {
  const attempts = blockNetwork();
  const sdk = await import(vendor.href);
  const { createKernelHost } = await import("../app/_linux/kernel-host.ts");
  const { HEALTH_COMMAND, REPORT_COMMAND, parseHealth, parseReport } = await import("../app/_linux/console.ts");
  const { guestScript, loadLevelCheck } = await import("../app/_linux/level.ts");

  const kernelBytes = gunzip(readFileSync(gz));
  assert.equal(sha256(kernelBytes), lock().unkernel.sha256, "the payload is the locked kernel bundle");
  const messages = [];
  let out = "";
  const handle = createKernelHost(sdk, (m) => { messages.push(m); if (m.type === "output") out += m.text; });
  let nextId = 1;
  const exec = (command, input = null, binary = false) => {
    const id = nextId++;
    return handle({ type: "exec", id, command, input, binary }).then(() => {
      const r = messages.find((m) => m.id === id);
      if (r.type === "exec-error") throw new Error(r.message);
      return r;
    });
  };

  const kernel = kernelBytes.buffer.slice(kernelBytes.byteOffset, kernelBytes.byteOffset + kernelBytes.byteLength);
  await handle({ type: "boot", kernel, memoryMiB: 256, image: null });
  assert.equal(messages.find((m) => m.type === "error"), undefined, JSON.stringify(messages.filter((m) => m.type === "error")));
  const booted = messages.find((m) => m.type === "booted");
  assert.ok(booted, "booted");
  const kick = setInterval(() => handle({ type: "input", data: "\n" }), 500);
  await waitFor(() => out, /[#$] $/m, 60000).finally(() => clearInterval(kick));

  const mark = `CHALLENGE-${randomBytes(8).toString("hex")}`;
  handle({ type: "input", data: `echo ${mark}\n` });
  await waitFor(() => out, new RegExp(`^${mark}$`, "m"), 20000);

  const report = parseReport((await exec(REPORT_COMMAND)).stdout);
  assert.equal(report.machine, "aarch64");
  assert.match(report.version, /^Linux version 7\.3\./);

  const level1 = await exec(guestScript(42, 16, 10));
  const level2 = await exec(guestScript(42, 16, 10));
  assert.equal(level1.exitCode, 0, level1.stderr);
  assert.equal(level1.stdout, level2.stdout, "the guest's level is deterministic for a seed");
  if (existsSync(wasm)) {
    const check = await loadLevelCheck(readFileSync(wasm));
    assert.equal(check.validate(level1.stdout.trim()), 0, level1.stdout);
    const big = await exec(guestScript(7, 64, 64));
    assert.equal(check.validate(big.stdout.trim()), 0, "64 x 64");
  }

  const payload = new Uint8Array(randomBytes(3000));
  const round = await exec("cat > /root/blob.bin && cat /root/blob.bin", payload, true);
  assert.equal(round.exitCode, 0);
  assert.deepEqual(new Uint8Array(round.bytes), payload, "binary file in and out");

  const health = parseHealth((await exec(HEALTH_COMMAND)).stdout);
  assert.ok(health.memTotalKiB > 100000 && health.memTotalKiB <= 256 * 1024, JSON.stringify(health));
  assert.ok(health.uptimeS >= 0);

  await handle({ type: "stop" });
  const exited = await new Promise((resolve) => {
    const iv = setInterval(() => { const m = messages.find((x) => x.type === "exited"); if (m) { clearInterval(iv); resolve(m); } }, 20);
  });
  assert.equal(exited.reason, "stopped by the page");
  assert.deepEqual(attempts, [], "no network attempts");
  console.log(`# booted in ${booted.ms} ms; ${mark} echoed; ${report.version.slice(0, 40)}…; ${report.machine}`);
});
