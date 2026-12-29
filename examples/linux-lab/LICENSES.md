# Licences in a Linux Lab build

`npm run build` writes one HTML file that contains, besides this page's own code (MIT, Next.RS):

| Part | Where it is in the file | Licence | Copyright |
|---|---|---|---|
| Linux 7.3.8+ kernel with the `arch/wasm` port, and the kwemu aarch64 emulator linked into it | `unkernel.wasm` (gzip, data URL in the lazy `payload` chunk) | GPL-2.0-only (kernel); unkernel's own parts GPL-2.0-or-later | The Linux kernel authors; Joel Severin (linux-wasm); Pooya Parsa (unkernel) |
| BusyBox 1.37.0, static-pie aarch64 (Alpine `busybox-static`) | the base initramfs, a custom section of `unkernel.wasm` | GPL-2.0-only | The BusyBox authors |
| unkernel guest tools (`/init`, kwbox, the kw layer) | the same initramfs | GPL-2.0-or-later | Pooya Parsa |
| unkernel SDK (`web.mjs`, `_chunks/core.mjs`): the JavaScript that loads and runs the kernel | the `session` chunk and the worker inside it | MIT | Copyright (c) 2026 Pooya Parsa |
| levelcheck (this example's Rust module) | data URL in the `levelcheck` chunk | MIT | Next.RS contributors |
| React 19.3.1 | the entry chunk | MIT | Meta Platforms, Inc. and affiliates |

Not in the file: the GL renderer (`virgl.mjs`, `virgl.wasm`), the Vulkan shader translator
(`kwvk-naga.wasm`) and the Tailscale client. `tools/prepare.mjs` removes their references from the
copied SDK, so the build never embeds them.

The full texts are in `node_modules/unkernel/LICENSE` (GPL-2.0), `node_modules/unkernel/LICENSE-MIT`
and `node_modules/unkernel/THIRD-PARTY.md`, which also lists the notices for the parts above.

## Redistributing a built file

The kernel and BusyBox are GPL-2.0 object code. Whoever passes a built `index.html` to someone else
must also make the **corresponding source** available to them: either alongside it (a mirror of the
sources in [SOURCES.md](SOURCES.md) at the exact versions), or with a written offer valid for three
years (GPL-2.0 section 3). Linking to upstream alone is not enough under GPL-2.0 section 3 when you
distribute the binary yourself.

Next.RS does not distribute a built Linux Lab file, and standard Forge releases contain no Linux
payload (`tests/linux.rs` checks that a `vanilla` build and the forge binary carry no kernel
sections). Whether to publish a built file, and how to meet the source requirement, is the
project owner's decision.
