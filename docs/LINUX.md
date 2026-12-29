# Linux guests (forge linux, unkernel)

Opt-in: a real Linux kernel with a BusyBox shell in a project's page, from the
[unkernel](https://github.com/pithings/unkernel) npm package (0.3.0-261211-8c60aa6). The kernel is
Linux 7.3 compiled to WebAssembly with an aarch64 emulator (kwemu, with a JIT); the guest sees an
aarch64 machine. The working example is `examples/linux-lab` (`forge new <dir> -t linux`).

Forge itself carries no kernel: the payload comes from the project's own `node_modules`, and Forge
never downloads a kernel or a distro image.

## Commands

```bash
forge linux doctor [dir] [--json] [--node <path>]   # always exits 0
forge linux list [dir] [--json]
forge linux add busybox --embed [dir]               # writes linux.lock.json
```

- `doctor` checks: `node` is 24.20 or newer (standard JSPI, needed only for Node boots and tests;
  `--node` checks another binary), `node_modules/unkernel` is the pinned version, `linux.lock.json`
  matches the installed kernel bundle, and prints the browsers upstream names (Chrome 137+, Edge
  137+, Firefox 153+, Safari 27+): an upstream claim, not verified by Forge. The page itself runs
  `checkSupport()` before it boots.
- `list` shows each distro with family, arch, bytes, sha256, whether it is present here, licence
  and mode. `busybox` is **embedded**: the base initramfs inside `unkernel.wasm`. `alpine` and
  `debian` are **local-image**: they are not in the package, and the page boots them only from a
  `.erofs` / `.ext4` file the user picks. Present means the kernel bundle is in `node_modules`, or
  an image is in unkernel's cache (`$UNKERNEL_CACHE_DIR`, `$XDG_CACHE_HOME/unkernel` or
  `~/.cache/unkernel`, then `v<version>/`); Forge only looks there.
- `add busybox --embed` records the package version, size and sha256 of
  `node_modules/unkernel/dist/unkernel.wasm` in `linux.lock.json`. It prints the manifest, writes it
  when it differs and says `unchanged` otherwise. Without the package it stops with
  `run npm install unkernel@0.3.0-261211-8c60aa6`; another version is refused.

## How the example embeds and boots it

- `tools/prepare.mjs` (postinstall and before `npm run build`) checks the package against
  `linux.lock.json`, writes `app/_vendor/unkernel.wasm.gz` (gzip -9 of the kernel bundle), and copies
  the browser SDK with its `new URL("./unkernel.wasm" | "./virgl.mjs" | "./virgl.wasm" |
  "./kwvk-naga.wasm", import.meta.url)` made inert and its Tailscale import made to reject. Forge
  bundles every such `new URL()`, so without this the GL and Vulkan files would be inlined too.
  Each patch must match its expected count; a new upstream version fails there.
- `app/_linux/payload.ts` is the only importer of the gzip, through `new URL()`, so the 5 MB
  payload is a data URL in its own lazy chunk, decoded on the first Boot and inflated with
  `DecompressionStream("gzip")`. The page passes the bytes as `kernel`; it never uses the SDK's
  default kernel URL.
- The guest runs in a Forge-bundled worker (`app/linux.worker.ts`) with `createKernel({ worker:
  false, cpus: 1 })` and no `net`, so the offline CSP needs nothing beyond `blob:` workers. The page
  talks to it with checked messages (`app/_linux/protocol.ts`): console input and output, commands
  over vsock (`exec`), and stop. Stop is bounded: after 5 s without an exit the page terminates the
  worker.
- A `file://` page is not cross-origin isolated, so there is no SharedArrayBuffer and the guest
  runs on one CPU.

Measured on this build host (Node 24.24.0, Linux x86-64, see the example's evidence): the
offline file is about 6.6 MB (entry 0.23 MB; the kernel chunk 5.9 MB packed); the BusyBox prompt
appears 0.14 to 0.3 s after `createKernel`; the Node process peaks at about 220 to 340 MiB RSS with
the Node SDK's default 2 GiB guest memory. No browser was run here.

## Licences

The kernel and BusyBox are GPL-2.0, unkernel's guest tools GPL-2.0-or-later, the SDK MIT. A built
file that embeds them is GPL object code: whoever distributes it must also offer the corresponding
source (see `examples/linux-lab/LICENSES.md` and `SOURCES.md`). Standard Forge releases and other
templates contain no Linux payload; `tests/linux.rs` checks that a `vanilla` single HTML and the
forge binary carry none of the kernel bundle's sections.
