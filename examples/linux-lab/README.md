# Linux Lab

A Linux 7.3 kernel with a BusyBox shell, emulated as aarch64 in WebAssembly by
[unkernel](https://github.com/pithings/unkernel) 0.3.0, inside one offline HTML file (about 6.6 MB).
Nothing is fetched at run time and the guest has no network device.

```bash
npm ci                      # also runs tools/prepare.mjs (checks linux.lock.json, copies the SDK)
npm test                    # Node 22: logic tests; boot tests skip with the reason
npm run typecheck
npm run build               # dist/index.html, self-contained-offline
<node 24.20+> --test test/*.test.mjs   # also boots the guest, from source and from dist/index.html
forge linux doctor          # what this machine and project have
```

The page boots only when you press **Boot**: it decodes the embedded kernel (a lazy chunk), starts
a worker and runs `checkSupport()` there before `createKernel()`. Browsers need JSPI; upstream names
Chrome 137+, Firefox 153+ and Safari 27+ (not verified here).

## What is where

- `app/page.tsx`: the panel. Machine (distro, memory, Boot/Stop/Reboot), health from
  `/proc/uptime` and `/proc/meminfo`, the guest report, a terminal (a `pre` and an input line; Enter
  sends, Escape leaves it), file import into `/root` and export, the boot log and the licences.
- `app/linux.worker.ts` + `app/_linux/kernel-host.ts`: the guest runs in a Forge-bundled worker with
  the SDK's `worker: false`, one CPU, no `net`. Commands for the panel go over vsock (`exec`), the
  terminal over the console.
- `app/_linux/session.ts`: the page's side. Stop asks the guest to stop and terminates the worker
  if it has not exited after 5 s.
- `app/_linux/payload.ts`: `new URL("../_vendor/unkernel.wasm.gz", import.meta.url)`, a data URL in
  its own lazy chunk, inflated with `DecompressionStream` at Boot.
- `app/_linux/level.ts` + `rust/levelcheck`: the guest generates a seeded level with `seq` and
  `awk`; the Rust module (`forge:wasm/levelcheck`) validates it (at most 64 × 64, counts, bounds,
  overlaps) before the page draws it. A deterministic JS generator takes over on a timeout, an
  error or a rejected level, and says why.
- `app/_linux/blockdev.ts`: Alpine and Debian are not in the package. Pick a local `.erofs` or
  `.ext4` image and it is attached as a read-only disk read straight from the file; nothing is
  uploaded or downloaded.
- `tools/prepare.mjs`: verifies `node_modules/unkernel` against `linux.lock.json` and writes
  `app/_vendor/` (generated: keep it in `.gitignore`): the gzip of the
  kernel and a copy of the browser SDK whose asset URLs are made inert, so Forge does not inline
  the GL and Vulkan files or the Tailscale client.
- `tools/boot-node.mjs`: boots with the Node SDK and checks a random challenge, `/proc/version`,
  `uname -m`, a file round trip and poweroff (`--kernel` boots bytes taken out of a build).

Licences and the GPL source requirement for redistributing a build: [LICENSES.md](LICENSES.md),
[SOURCES.md](SOURCES.md).
