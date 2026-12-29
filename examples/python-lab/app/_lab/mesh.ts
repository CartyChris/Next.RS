// Validates the mesh geometry.py returns before it reaches the renderer, and fingerprints it.
import type { Json } from "./protocol.ts";

export const MAX_VERTICES = 50_000;
export type Mesh = { positions: Float32Array; indices: Uint32Array; vertices: number; triangles: number; info: { [key: string]: Json } };

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Throws with the reason unless `value` is { positions: finite xyz triples, indices: in-range triangles }. */
export function validateMesh(value: unknown, maxVertices = MAX_VERTICES): Mesh {
  if (!isObject(value)) throw new Error("geometry.py must return an object with positions and indices");
  const { positions, indices, info } = value;
  if (!Array.isArray(positions) || !Array.isArray(indices)) throw new Error("positions and indices must be lists");
  if (positions.length === 0 || positions.length % 3 !== 0) throw new Error(`positions has ${positions.length} numbers, not a non-empty multiple of 3`);
  const vertices = positions.length / 3;
  if (vertices > maxVertices) throw new Error(`${vertices} vertices is over the ${maxVertices} limit`);
  if (indices.length === 0 || indices.length % 3 !== 0) throw new Error(`indices has ${indices.length} entries, not a non-empty multiple of 3`);
  const p = new Float32Array(positions.length);
  positions.forEach((x: unknown, i) => {
    if (typeof x !== "number" || !Number.isFinite(x)) throw new Error(`positions[${i}] is not a finite number`);
    p[i] = x;
  });
  const ix = new Uint32Array(indices.length);
  indices.forEach((x: unknown, i) => {
    if (typeof x !== "number" || !Number.isInteger(x) || x < 0 || x >= vertices) throw new Error(`indices[${i}] = ${String(x)} is not a vertex index below ${vertices}`);
    ix[i] = x;
  });
  const meta: { [key: string]: Json } = {};
  if (isObject(info)) for (const [k, v] of Object.entries(info)) if (typeof v === "number" || typeof v === "string") meta[k] = v;
  return { positions: p, indices: ix, vertices, triangles: indices.length / 3, info: meta };
}

/** FNV-1a (32-bit) over the float32 positions and the indices: changes whenever the mesh does. */
export function meshHash(mesh: Pick<Mesh, "positions" | "indices">): string {
  let h = 0x811c9dc5;
  for (const view of [new Uint8Array(mesh.positions.buffer, mesh.positions.byteOffset, mesh.positions.byteLength), new Uint8Array(mesh.indices.buffer, mesh.indices.byteOffset, mesh.indices.byteLength)]) {
    for (const b of view) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}
