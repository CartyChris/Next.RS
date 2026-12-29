# Sources of the embedded guest

Exact versions in this example (`linux.lock.json`, written by `forge linux add busybox --embed`):

- **unkernel** npm package `0.3.0-261211-8c60aa6` (published 2026-12-11), `dist/unkernel.wasm`
  13,346,400 bytes, sha256 `462be42ae29e3b0797dbb49fd55bf1a092d8b7f31c4dcd781c42038edd52d61b`.
  Upstream: github.com/pithings/unkernel (the kernel patches are in `kernel/patches/linux`, the guest
  base in `guest/base`, BusyBox's pin in `guest/base/pins.sh`).
- **Linux** 7.3 stable from kernel.org, plus unkernel's `kernel/patches/linux`; `arch/wasm` grew from
  linux-wasm by Joel Severin (github.com/joelseverin/linux-wasm). The guest reports
  `Linux version 7.3.8+ (unkernel@unkernel) (Ubuntu clang version 22.1.8 …) #bdb9ff8723eb Tue Dec 8 09:12:39 UTC 2026`.
- **BusyBox** 1.37.0, Alpine's `busybox-static` package (aarch64): busybox.net, and Alpine aports
  `main/busybox` (gitlab.alpinelinux.org/alpine/aports). The binary in the initramfs is 1,116,408
  bytes, sha256 `3870333852b87ff1c399508cba64ce1ad929ee452abba12ac5df0eb835b96619`.

The npm package ships no source tarball and no written offer; it points to the locations above
(`THIRD-PARTY.md`, and `/usr/share/licenses/unkernel` inside the guest). Nothing in this example
fetches them: they are listed so whoever redistributes a build can mirror them.

Alpine and Debian images are not in the package and are never downloaded by this example; the page
boots one only from a file the user picks.
