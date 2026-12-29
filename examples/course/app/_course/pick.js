// Shared pick interface. Every renderer implements pick(x, y) -> beacon id | null
// (x, y in CSS pixels of its canvas); perspective renderers build the ray with
// rayThrough() from the shared camera, so three.js and Babylon pick identically.
import { cameraPosition, lookTarget, FOV_Y } from "./camera.js";
import { BEACON_SIZE } from "./glb.js";

const norm = (v) => { const l = Math.hypot(...v); return v.map((x) => x / l); };
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** World ray through normalised device coords (ndcX right, ndcY up, both in [-1, 1]). */
export function rayThrough(camera, fovY, aspect, ndcX, ndcY) {
  const origin = cameraPosition(camera), look = lookTarget(camera);
  const forward = norm(look.map((v, i) => v - origin[i]));
  const right = norm(cross(forward, [0, 1, 0])), up = cross(right, forward);
  const h = Math.tan(fovY / 2), w = h * aspect;
  return { origin, dir: norm([0, 1, 2].map((i) => forward[i] + right[i] * ndcX * w + up[i] * ndcY * h)) };
}

/** Ray from a canvas pixel for a renderer of size width x height using FOV_Y. */
export const rayFromPixel = (camera, x, y, width, height) => rayThrough(camera, FOV_Y, width / height, (x / width) * 2 - 1, 1 - (y / height) * 2);

/** Nearest uncollected beacon whose bounding sphere the ray hits, or null. */
export function pickBeacon({ origin, dir }, scene, state, radius = BEACON_SIZE / 2) {
  let best = null, bestT = Infinity;
  for (const beacon of scene.beacons) {
    if (state.collected.includes(beacon.id)) continue;
    const oc = beacon.position.map((v, i) => origin[i] - v);
    const b = oc[0] * dir[0] + oc[1] * dir[1] + oc[2] * dir[2];
    const c = oc[0] * oc[0] + oc[1] * oc[1] + oc[2] * oc[2] - radius * radius;
    const disc = b * b - c;
    if (disc < 0) continue;
    const t = -b - Math.sqrt(disc);
    const hit = t >= 0 ? t : -b + Math.sqrt(disc);
    if (hit >= 0 && hit < bestT) { bestT = hit; best = beacon.id; }
  }
  return best;
}
