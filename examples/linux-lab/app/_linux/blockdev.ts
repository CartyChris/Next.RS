// A read-only unkernel BlockDevice over a local file the user picked (Alpine .erofs, Debian
// .ext4). Nothing is uploaded: reads are slices of the File. The size is rounded up to whole
// 512-byte sectors and the tail past the file reads as zeros.
import type { BlockDevice } from "unkernel/web";

const SECTOR = 512;
const F_RO = 1; // unkernel's F_RO flag

export function blobDevice(blob: Blob): BlockDevice {
  const size = Math.ceil(blob.size / SECTOR) * SECTOR;
  return {
    size,
    flags: F_RO,
    readOnly: true,
    async read(off: number, views: Uint8Array[]) {
      let at = off;
      for (const view of views) {
        const end = Math.min(at + view.length, blob.size);
        const got = at < end ? new Uint8Array(await blob.slice(at, end).arrayBuffer()) : new Uint8Array(0);
        view.set(got);
        view.fill(0, got.length);
        at += view.length;
      }
    },
    write() {
      return Promise.reject(new Error("read-only image"));
    },
  };
}

/** The two families the base kernel can boot from a local image, by file extension. */
export function imageKind(name: string): "erofs" | "ext4" | null {
  const lower = name.toLowerCase();
  return lower.endsWith(".erofs") ? "erofs" : lower.endsWith(".ext4") || lower.endsWith(".img") ? "ext4" : null;
}
