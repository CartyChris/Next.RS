// Minimal GLB (binary glTF 2.0) reader for the course's own assets: float
// POSITION/NORMAL/COLOR_0 and uint16/uint32 indices, one primitive per mesh.
// Shared by the three.js renderer (which builds BufferGeometry from it, so the
// default build needs no GLTFLoader) and the node tests. Babylon uses its own
// glTF loader on the same bytes.
const MAGIC = 0x46546c67, JSON_CHUNK = 0x4e4f534a, BIN_CHUNK = 0x004e4942;
const COMPONENTS = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4 };
const TYPED = { 5123: Uint16Array, 5125: Uint32Array, 5126: Float32Array };

/** World size (metres) of a beacon's largest horizontal extent in every renderer. */
export const BEACON_SIZE = 1.06;

/** Uniform scale that makes the bounds' widest horizontal extent `size` metres. */
export const fitScale = ({ min, max }, size) => size / Math.max(max[0] - min[0], max[2] - min[2]);

/** Bytes of a base64 data URL (what single-html builds inline), or null for any other URL. */
export function bytesFromDataUrl(url) {
  const match = /^data:[^,]*;base64,/.exec(url);
  if (!match) return null;
  const text = atob(url.slice(match[0].length));
  const out = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
  return out;
}

/** Bytes of an imported asset URL: decoded in place when inlined, fetched in dev builds. */
export async function loadBytes(url) {
  const inline = bytesFromDataUrl(url);
  if (inline) return inline;
  const response = await fetch(url);
  if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
  return new Uint8Array(await response.arrayBuffer());
}

export function parseGlb(bytes) {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < 20) throw new Error("GLB is too short");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== MAGIC) throw new Error("not a GLB (bad magic)");
  if (view.getUint32(4, true) !== 2) throw new Error("unsupported GLB version");
  if (view.getUint32(8, true) !== bytes.byteLength) throw new Error("GLB length does not match");
  const jsonLength = view.getUint32(12, true);
  if (view.getUint32(16, true) !== JSON_CHUNK || 20 + jsonLength + 8 > bytes.byteLength) throw new Error("GLB JSON chunk is missing");
  const json = JSON.parse(new TextDecoder().decode(bytes.subarray(20, 20 + jsonLength)));
  const binLength = view.getUint32(20 + jsonLength, true);
  if (view.getUint32(24 + jsonLength, true) !== BIN_CHUNK) throw new Error("GLB BIN chunk is missing");
  const bin = bytes.subarray(28 + jsonLength, 28 + jsonLength + binLength);

  const read = (index) => {
    const a = json.accessors[index], bv = json.bufferViews[a.bufferView];
    const Typed = TYPED[a.componentType], n = a.count * COMPONENTS[a.type];
    if (!Typed || !n) throw new Error(`accessor ${index}: unsupported layout`);
    const offset = bin.byteOffset + (bv.byteOffset ?? 0) + (a.byteOffset ?? 0);
    if (offset - bin.byteOffset + n * Typed.BYTES_PER_ELEMENT > bin.byteLength) throw new Error(`accessor ${index} overruns BIN`);
    return new Typed(bin.buffer.slice(offset, offset + n * Typed.BYTES_PER_ELEMENT));
  };
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  const meshes = json.nodes.filter((node) => Number.isInteger(node.mesh)).map((node) => {
    const primitive = json.meshes[node.mesh].primitives[0];
    const positions = read(primitive.attributes.POSITION);
    const t = node.translation ?? [0, 0, 0];
    for (let i = 0; i < positions.length; i += 3) for (let k = 0; k < 3; k++) {
      const v = positions[i + k] + t[k];
      if (v < min[k]) min[k] = v;
      if (v > max[k]) max[k] = v;
    }
    return {
      name: node.name, index: node.mesh, translation: t, positions,
      normals: read(primitive.attributes.NORMAL), colors: read(primitive.attributes.COLOR_0), indices: read(primitive.indices),
    };
  });
  return { json, meshes, bounds: { min, max } };
}
