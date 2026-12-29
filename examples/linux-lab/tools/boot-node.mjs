// Boots the BusyBox base with the Node SDK, offline, and proves it is a working guest. Needs
// Node >= 24.20 (standard JSPI). Usage:
//   node tools/boot-node.mjs <node_modules/unkernel> [runs=3] [--kernel <file: wasm or its gzip>] [--json <out>]
// Per run: cold boot to the first shell prompt, `echo CHALLENGE-<random hex>` must come back on its
// own line, /proc/version and uname -m, a file written and read back in /tmp, `poweroff -f`.
// fetch and WebSocket are replaced before the package is imported; any attempt fails the run.
// --kernel boots those bytes instead of the package's own (e.g. the payload taken out of a build).
import { pathToFileURL } from 'node:url';
import { randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import path from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  if (i < 0) return undefined;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const kernelFile = flag('--kernel');
const jsonOut = flag('--json');
const [pkgDir, runsArg] = args;
if (!pkgDir) { console.error('usage: boot-node.mjs <node_modules/unkernel> [runs] [--kernel file] [--json out]'); process.exit(2); }
const runs = Number(runsArg ?? 3);
const netAttempts = [];
globalThis.fetch = async (input) => { netAttempts.push(`fetch ${String(input?.url ?? input)}`); throw new Error('network blocked by probe'); };
globalThis.WebSocket = class { constructor(u) { netAttempts.push(`WebSocket ${u}`); throw new Error('network blocked by probe'); } };

let peakRss = 0;
const sampler = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 50);
const log = (...a) => console.log('[probe]', ...a);
log('node', process.version, 'v8', process.versions.v8, 'execArgv', process.execArgv.join(' ') || '(none)');

let kernel;
if (kernelFile) {
  const raw = readFileSync(kernelFile);
  // gzip magic 1f 8b; the wasm magic is 00 61 73 6d.
  kernel = raw[0] === 0x1f && raw[1] === 0x8b ? gunzipSync(raw) : raw;
  if (kernel.readUInt32BE(0) !== 0x0061736d) { console.error('not a wasm module:', kernelFile); process.exit(2); }
  log('kernel from', kernelFile, raw.length, 'bytes ->', kernel.length, 'wasm bytes');
}

const uk = await import(pathToFileURL(path.join(pkgDir, 'dist/node.mjs')).href);
const support = await uk.checkSupport();
log('checkSupport', JSON.stringify(support));
if (!support.ok) {
  log('RESULT: not bootable on this engine:', support.problems.join('; '));
  log('network attempts:', netAttempts.length ? netAttempts.join(', ') : 'none');
  clearInterval(sampler); process.exit(3);
}

// Console text without CSI/OSC escapes (the base shell colours its prompt and asks for the cursor position).
const clean = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').replace(/\x1b\][^\x07]*\x07/g, '').replace(/\r/g, '');

function waiter(getText) {
  return (re, ms) => new Promise((res, rej) => {
    const t0 = Date.now();
    const iv = setInterval(() => {
      const m = clean(getText()).match(re);
      if (m) { clearInterval(iv); res(m); } else if (Date.now() - t0 > ms) { clearInterval(iv); rej(new Error(`timeout waiting for ${re}`)); }
    }, 20);
  });
}

const results = [];
let transcript = '';
for (let i = 1; i <= runs; i++) {
  let out = '';
  const t0 = performance.now();
  const k = await uk.createKernel({ cpus: 1, ...(kernel ? { kernel } : {}) });
  k.onOutput((b) => {
    const s = Buffer.from(b).toString('utf8');
    out += s;
    // Answer the shell's cursor-position query (ESC[6n) like a terminal at row 1, column 1.
    if (s.includes('\x1b[6n')) k.write('\x1b[1;1R');
  });
  const waitFor = waiter(() => out);
  const prompt = /[#$] $/m;
  let bootMs;
  try {
    const kick = setInterval(() => k.write('\n'), 1000);
    await waitFor(prompt, 120000).finally(() => clearInterval(kick));
    bootMs = performance.now() - t0;
  } catch (e) { log(`run ${i}: no prompt`, e.message); log(clean(out).slice(-2000)); await k.stop(); throw e; }
  const hex = randomBytes(8).toString('hex');
  const mark = `CHALLENGE-${hex}`;
  k.write(`echo ${mark}\n`);
  await waitFor(new RegExp(`^${mark}$`, 'm'), 20000); // the echo on its own output line, not the typed command
  // The markers are split in the typed command (BEGIN''-INFO) so only the output matches them.
  k.write("echo BEGIN''-INFO; cat /proc/version; uname -m; cat /etc/os-release 2>/dev/null; echo END''-INFO\n");
  const [, block] = await waitFor(/^BEGIN-INFO\n([\s\S]*?)^END-INFO$/m, 20000);
  const info = block.split('\n').filter(Boolean);
  const payload = `probe-${hex}-file`;
  k.write(`echo ${payload} > /tmp/probe.txt && cat /tmp/probe.txt && echo FILE-DONE\n`);
  await waitFor(new RegExp(`^${payload}\\n(?:.*\\n)?FILE-DONE`, 'm'), 20000);
  const tStop = performance.now();
  k.write('poweroff -f\n');
  const exit = await Promise.race([k.exited, new Promise((r) => setTimeout(() => r(null), 30000))]);
  const clean0 = exit !== null;
  if (!clean0) await k.stop({ reason: 'probe timeout' });
  const rssNow = process.memoryUsage().rss;
  results.push({ run: i, bootMs: Math.round(bootMs), challenge: mark, info, fileRoundTrip: true, poweroff: clean0 ? exit : 'timeout, stop() used', stopMs: Math.round(performance.now() - tStop), rssMiB: +(rssNow / 1048576).toFixed(1) });
  log(`run ${i}`, JSON.stringify(results.at(-1)));
  if (i === 1) transcript = clean(out);
}
clearInterval(sampler);
peakRss = Math.max(peakRss, process.memoryUsage().rss);
log('peak RSS MiB', (peakRss / 1048576).toFixed(1));
log('network attempts:', netAttempts.length ? netAttempts.join(', ') : 'none');
if (jsonOut) writeFileSync(jsonOut, JSON.stringify({ node: process.version, support, results, peakRssMiB: +(peakRss / 1048576).toFixed(1), netAttempts, transcript }, null, 2));
log(netAttempts.length ? 'RESULT: network attempted' : 'RESULT: ok');
process.exit(netAttempts.length ? 4 : 0);
