import { test } from "node:test";
import assert from "node:assert/strict";
import { blobDevice, imageKind } from "../app/_linux/blockdev.ts";

test("a picked image is a read-only sector-sized disk; the tail reads as zeros", async () => {
  const data = Uint8Array.from({ length: 1000 }, (_, i) => i % 251);
  const dev = blobDevice(new Blob([data]));
  assert.equal(dev.size, 1024);
  assert.equal(dev.readOnly, true);
  const a = new Uint8Array(512), b = new Uint8Array(512);
  await dev.read(0, [a, b]);
  assert.deepEqual(a, data.subarray(0, 512));
  assert.deepEqual(b.subarray(0, 488), data.subarray(512));
  assert.ok(b.subarray(488).every((x) => x === 0));
  const c = new Uint8Array(512).fill(7);
  await dev.read(1024, [c]);
  assert.ok(c.every((x) => x === 0), "past the end reads zeros");
  await assert.rejects(Promise.resolve(dev.write(0, [a])), /read-only/);
});

test("image kinds by extension", () => {
  assert.equal(imageKind("alpine.erofs"), "erofs");
  assert.equal(imageKind("Debian.EXT4"), "ext4");
  assert.equal(imageKind("disk.img"), "ext4");
  assert.equal(imageKind("alpine.iso"), null);
});
