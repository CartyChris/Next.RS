// Writes app/assets/beacon.glb: an original low-poly beacon (a glowing core and a
// thin ring) with positions, normals and COLOR_0, as two named nodes. Metres,
// +Y up, right-handed, centred on the origin. Deterministic: same bytes every run.
//   node tools/make-beacon-glb.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

function core(radius = 0.28, splits = 2) {
  // Octahedron, each face split `splits` times, projected onto the sphere.
  const corners = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
  const faces = [[2, 4, 0], [2, 1, 4], [2, 5, 1], [2, 0, 5], [3, 0, 4], [3, 4, 1], [3, 1, 5], [3, 5, 0]];
  let tris = faces.map((f) => f.map((i) => corners[i]));
  const mid = (a, b) => { const m = a.map((v, i) => (v + b[i]) / 2), l = Math.hypot(...m); return m.map((v) => v / l); };
  for (let s = 0; s < splits; s++) {
    tris = tris.flatMap(([a, b, c]) => { const ab = mid(a, b), bc = mid(b, c), ca = mid(c, a); return [[a, ab, ca], [ab, b, bc], [ca, bc, c], [ab, bc, ca]]; });
  }
  const positions = [], normals = [], colors = [], indices = [];
  const seen = new Map();
  for (const tri of tris) for (const n of tri) {
    const key = n.map((v) => v.toFixed(6)).join();
    if (seen.has(key)) { indices.push(seen.get(key)); continue; }
    seen.set(key, positions.length / 3);
    indices.push(positions.length / 3);
    positions.push(...n.map((v) => v * radius));
    normals.push(...n);
    const t = (n[1] + 1) / 2; // warm amber at the base, near-white at the top
    colors.push(1, 0.62 + 0.33 * t, 0.2 + 0.65 * t);
  }
  return { positions, normals, colors, indices };
}

function ring(major = 0.5, minor = 0.03, around = 32, tube = 6) {
  const positions = [], normals = [], colors = [], indices = [];
  for (let i = 0; i <= around; i++) {
    const u = (i / around) * Math.PI * 2;
    for (let j = 0; j <= tube; j++) {
      const v = (j / tube) * Math.PI * 2;
      const n = [Math.cos(v) * Math.cos(u), Math.sin(v), Math.cos(v) * Math.sin(u)];
      positions.push((major + minor * Math.cos(v)) * Math.cos(u), minor * Math.sin(v), (major + minor * Math.cos(v)) * Math.sin(u));
      normals.push(...n);
      colors.push(1, 0.78, 0.36);
    }
  }
  for (let i = 0; i < around; i++) for (let j = 0; j < tube; j++) {
    const a = i * (tube + 1) + j, b = a + tube + 1;
    indices.push(a, a + 1, b, b, a + 1, b + 1);
  }
  return { positions, normals, colors, indices };
}

const round = (v) => Math.fround(v);

export function makeBeaconGlb() {
  const parts = [["beacon-core", core()], ["beacon-ring", ring()]];
  const chunks = [], bufferViews = [], accessors = [], meshes = [], nodes = [];
  let offset = 0;
  const push = (Typed, values, target, type, componentType, withBounds) => {
    const data = new Typed(values.map(Typed === Float32Array ? round : (v) => v));
    const bytes = new Uint8Array(data.buffer);
    const padded = new Uint8Array(Math.ceil(bytes.length / 4) * 4);
    padded.set(bytes);
    bufferViews.push({ buffer: 0, byteOffset: offset, byteLength: bytes.length, target });
    chunks.push(padded);
    offset += padded.length;
    const width = { SCALAR: 1, VEC3: 3 }[type];
    const accessor = { bufferView: bufferViews.length - 1, componentType, count: data.length / width, type };
    if (withBounds) {
      accessor.min = [0, 1, 2].map((k) => Math.min(...data.filter((_, i) => i % 3 === k)));
      accessor.max = [0, 1, 2].map((k) => Math.max(...data.filter((_, i) => i % 3 === k)));
    }
    accessors.push(accessor);
    return accessors.length - 1;
  };
  for (const [name, part] of parts) {
    const POSITION = push(Float32Array, part.positions, 34962, "VEC3", 5126, true);
    const NORMAL = push(Float32Array, part.normals, 34962, "VEC3", 5126, false);
    const COLOR_0 = push(Float32Array, part.colors, 34962, "VEC3", 5126, false);
    const indices = push(Uint16Array, part.indices, 34963, "SCALAR", 5123, false);
    meshes.push({ name, primitives: [{ attributes: { POSITION, NORMAL, COLOR_0 }, indices, material: 0 }] });
    nodes.push({ name, mesh: meshes.length - 1 });
  }
  const json = {
    asset: { version: "2.0", generator: "beacon-course tools/make-beacon-glb.mjs" },
    scene: 0, scenes: [{ name: "beacon", nodes: [0, 1] }], nodes, meshes,
    materials: [{ name: "beacon", pbrMetallicRoughness: { baseColorFactor: [1, 1, 1, 1], metallicFactor: 0, roughnessFactor: 0.35 } }],
    accessors, bufferViews, buffers: [{ byteLength: offset }],
  };
  const text = new TextEncoder().encode(JSON.stringify(json));
  const jsonPadded = new Uint8Array(Math.ceil(text.length / 4) * 4).fill(0x20);
  jsonPadded.set(text);
  const total = 12 + 8 + jsonPadded.length + 8 + offset;
  const out = new Uint8Array(total), view = new DataView(out.buffer);
  view.setUint32(0, 0x46546c67, true); view.setUint32(4, 2, true); view.setUint32(8, total, true);
  view.setUint32(12, jsonPadded.length, true); view.setUint32(16, 0x4e4f534a, true);
  out.set(jsonPadded, 20);
  view.setUint32(20 + jsonPadded.length, offset, true); view.setUint32(24 + jsonPadded.length, 0x004e4942, true);
  let at = 28 + jsonPadded.length;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const target = new URL("../app/assets/beacon.glb", import.meta.url);
  const bytes = makeBeaconGlb();
  mkdirSync(new URL(".", target), { recursive: true });
  writeFileSync(target, bytes);
  console.log(`wrote ${fileURLToPath(target)} (${bytes.length} bytes)`);
}
