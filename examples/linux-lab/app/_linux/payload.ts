// Its own lazy chunk: the kernel bundle (Linux 7.3 + BusyBox initramfs, gzip) as a data URL in the
// single HTML. Imported at Boot, so the page does not decode it before then.
export const KERNEL_GZ = new URL("../_vendor/unkernel.wasm.gz", import.meta.url);
