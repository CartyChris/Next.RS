import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { makeBeaconGlb } from "../tools/make-beacon-glb.mjs";
import { parseGlb, bytesFromDataUrl, fitScale, BEACON_SIZE } from "../app/_course/glb.js";

const file = new Uint8Array(readFileSync(new URL("../app/assets/beacon.glb", import.meta.url)));

test("the committed beacon.glb is exactly what the tool writes", () => {
  assert.deepEqual(file, makeBeaconGlb());
});

test("GLB header and chunks", () => {
  const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
  assert.equal(view.getUint32(0, true), 0x46546c67, "magic glTF");
  assert.equal(view.getUint32(4, true), 2, "version 2");
  assert.equal(view.getUint32(8, true), file.byteLength, "declared length");
  const jsonLength = view.getUint32(12, true);
  assert.equal(view.getUint32(16, true), 0x4e4f534a, "first chunk is JSON");
  assert.equal(jsonLength % 4, 0);
  assert.equal(view.getUint32(20 + jsonLength + 4, true), 0x004e4942, "second chunk is BIN");
  const json = JSON.parse(new TextDecoder().decode(file.subarray(20, 20 + jsonLength)));
  assert.equal(json.asset.version, "2.0");
});

test("accessor counts, attributes, named nodes and bounding box", () => {
  const glb = parseGlb(file);
  assert.deepEqual(glb.json.nodes.map((n) => n.name), ["beacon-core", "beacon-ring"]);
  assert.equal(glb.meshes.length, 2);
  for (const mesh of glb.meshes) {
    const n = mesh.positions.length / 3;
    assert.ok(Number.isInteger(n) && n > 0);
    assert.equal(mesh.normals.length, n * 3);
    assert.equal(mesh.colors.length, n * 3);
    assert.equal(mesh.indices.length % 3, 0);
    assert.ok(mesh.indices.every((i) => i < n), "indices in range");
    for (let i = 0; i < n; i++) {
      const len = Math.hypot(mesh.normals[i * 3], mesh.normals[i * 3 + 1], mesh.normals[i * 3 + 2]);
      assert.ok(Math.abs(len - 1) < 1e-5, "unit normals");
    }
    const accessor = glb.json.accessors[glb.json.meshes[mesh.index].primitives[0].attributes.POSITION];
    assert.equal(accessor.count, n, "POSITION accessor count matches the data");
  }
  const { min, max } = glb.bounds;
  for (const [v, e] of [[min[0], -0.53], [min[1], -0.28], [min[2], -0.53], [max[0], 0.53], [max[1], 0.28], [max[2], 0.53]]) {
    assert.ok(Math.abs(v - e) < 1e-5, `bounds ${JSON.stringify(glb.bounds)}`);
  }
});

test("both renderers frame the GLB at the same world size", () => {
  const { bounds } = parseGlb(file);
  const s = fitScale(bounds, BEACON_SIZE);
  assert.ok(Math.abs((bounds.max[0] - bounds.min[0]) * s - BEACON_SIZE) < 1e-9);
});

test("data URLs decode to the same bytes without fetch", () => {
  const url = `data:model/gltf-binary;base64,${Buffer.from(file).toString("base64")}`;
  assert.deepEqual(bytesFromDataUrl(url), file);
  assert.equal(bytesFromDataUrl("/assets/beacon.glb"), null);
});

test("parseGlb rejects malformed input", () => {
  assert.throws(() => parseGlb(new Uint8Array(8)), /GLB/);
  const bad = file.slice();
  bad[4] = 1;
  assert.throws(() => parseGlb(bad), /version/);
});
