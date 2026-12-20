// "Beacon Course": one hand-designed original course plus a seeded variant
// generator. Every generated scene is validated and proved solvable by a BFS
// over a grid of player-sized clearance before it is used.
import { colliderBox, validateScene } from "./scene.js";
import { PLAYER_RADIUS } from "./sim.js";

const QUARTER = Math.PI / 2;
const HALF = 12;
const INNER = HALF - 0.2;

/** Small, fast, seedable PRNG (public-domain mulberry32). */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const wall = (id, x, z, length, turned = false) => ({
  id, kind: "wall", position: [x, 1, z], size: [length, 2, 0.4], rotationY: turned ? QUARTER : 0, material: "wall", collider: true,
});
const platform = (id, x, z, sx, sz) => ({
  id, kind: "platform", position: [x, 0.3, z], size: [sx, 0.6, sz], rotationY: 0, material: "platform", collider: true,
});

function shell() {
  return {
    version: 1, units: "m", up: "+Y", handedness: "right",
    bounds: { min: [-HALF, -1, -HALF], max: [HALF, 8, HALF] },
    camera: { target: [0, 0, 0], yaw: 0, pitch: 0.85, distance: 16 },
    lights: [
      { id: "sky", kind: "hemisphere", color: 0xbfd9ff, ground: 0x2a2238, intensity: 1.1 },
      { id: "sun", kind: "directional", color: 0xfff1d6, intensity: 2.4, position: [8, 14, 6] },
    ],
    materials: {
      floor: { color: 0x262c3a, roughness: 0.92, metalness: 0 },
      wall: { color: 0x5d6f93, roughness: 0.6, metalness: 0.1 },
      platform: { color: 0xc98a4b, roughness: 0.55, metalness: 0.05 },
      player: { color: 0xf4f7ff, roughness: 0.3, metalness: 0.2, emissive: 0x1b4dff },
      beacon: { color: 0xffe08a, roughness: 0.2, metalness: 0, emissive: 0xffb02e },
      exit: { color: 0x7ef0c8, roughness: 0.3, metalness: 0.3, emissive: 0x19c99a },
    },
    nodes: [
      { id: "floor", kind: "floor", position: [0, -0.05, 0], size: [HALF * 2, 0.1, HALF * 2], rotationY: 0, material: "floor", collider: false },
      wall("wall-north", 0, -INNER, HALF * 2),
      wall("wall-south", 0, INNER, HALF * 2),
      wall("wall-west", -INNER, 0, HALF * 2, true),
      wall("wall-east", INNER, 0, HALF * 2, true),
    ],
    beacons: [],
    exit: { position: [0, 1.5, 0], size: [3, 3, 1] },
    spawn: [0, 0, 0],
  };
}

function handDesigned() {
  const scene = shell();
  scene.nodes.push(
    wall("wall-1", -4, 4, 12),
    wall("wall-2", 4, -2, 12),
    wall("wall-3", -6, -7, 6, true),
    platform("platform-1", 6, 6, 3, 3),
    platform("platform-2", -7, -1, 2, 4),
    platform("platform-3", 2, -8, 3, 2),
  );
  scene.beacons = [
    { id: "beacon-1", position: [9.5, 0.8, 1] },
    { id: "beacon-2", position: [-9.5, 0.8, 0] },
    { id: "beacon-3", position: [-9, 0.8, -10.2] },
  ];
  scene.exit = { position: [6, 1.5, -10.6], size: [3, 3, 1] };
  scene.spawn = [-6, 0, 9];
  scene.camera.target = [...scene.spawn];
  return scene;
}

/** The hand-designed course (seed 0). */
export const COURSE = Object.freeze(handDesigned());

const CELL = 0.25;
/** Clearance grid: a cell is free when a player-sized circle at its centre touches no collider. */
function grid(scene) {
  const [minX, , minZ] = scene.bounds.min, [maxX, , maxZ] = scene.bounds.max;
  const cols = Math.floor((maxX - minX) / CELL), rows = Math.floor((maxZ - minZ) / CELL);
  const boxes = scene.nodes.filter((n) => n.collider).map(colliderBox);
  const free = new Uint8Array(cols * rows);
  const centre = (i) => [minX + (i % cols + 0.5) * CELL, minZ + (Math.floor(i / cols) + 0.5) * CELL];
  const r2 = PLAYER_RADIUS * PLAYER_RADIUS;
  for (let i = 0; i < free.length; i++) {
    const [x, z] = centre(i);
    if (x - PLAYER_RADIUS < minX || x + PLAYER_RADIUS > maxX || z - PLAYER_RADIUS < minZ || z + PLAYER_RADIUS > maxZ) continue;
    free[i] = boxes.every(([x0, z0, x1, z1]) => {
      const dx = x - Math.max(x0, Math.min(x, x1)), dz = z - Math.max(z0, Math.min(z, z1));
      return dx * dx + dz * dz >= r2;
    }) ? 1 : 0;
  }
  const index = (x, z) => {
    const c = Math.floor((x - minX) / CELL), r = Math.floor((z - minZ) / CELL);
    return c < 0 || r < 0 || c >= cols || r >= rows ? -1 : r * cols + c;
  };
  return { cols, rows, free, centre, index };
}

function flood(g, start) {
  const seen = new Uint8Array(g.free.length);
  if (start < 0 || !g.free[start]) return seen;
  const queue = new Int32Array(g.free.length);
  let head = 0, tail = 0;
  queue[tail++] = start; seen[start] = 1;
  while (head < tail) {
    const i = queue[head++], c = i % g.cols;
    for (const n of [c > 0 ? i - 1 : -1, c < g.cols - 1 ? i + 1 : -1, i - g.cols, i + g.cols]) {
      if (n >= 0 && n < g.free.length && g.free[n] && !seen[n]) { seen[n] = 1; queue[tail++] = n; }
    }
  }
  return seen;
}

/** BFS from spawn to each beacon and into the exit gate. */
export function solve(scene) {
  const g = grid(scene);
  const seen = flood(g, g.index(scene.spawn[0], scene.spawn[2]));
  const reached = [], unreached = [];
  for (const b of scene.beacons) {
    const i = g.index(b.position[0], b.position[2]);
    (i >= 0 && seen[i] ? reached : unreached).push(b.id);
  }
  const [x0, z0, x1, z1] = colliderBox({ position: scene.exit.position, size: scene.exit.size });
  let exit = false;
  for (let i = 0; i < seen.length && !exit; i++) {
    if (!seen[i]) continue;
    const [x, z] = g.centre(i);
    exit = x > x0 && x < x1 && z > z0 && z < z1;
  }
  (exit ? reached : unreached).push("exit");
  return { ok: unreached.length === 0, reached, unreached };
}

const snap = (value) => Math.round(value * 2) / 2;
const far = (a, b, d) => Math.hypot(a[0] - b[0], a[2] - b[2]) >= d;

function variant(seed, attempt) {
  const rand = mulberry32((seed * 2654435761 + attempt * 97) >>> 0);
  const pick = (min, max) => min + rand() * (max - min);
  const scene = shell();
  const corners = [[-9, 9], [9, 9], [-9, -9], [9, -9]];
  const [sx, sz] = corners[Math.floor(rand() * 4)];
  scene.spawn = [sx, 0, sz];
  scene.camera.target = [sx, 0, sz];
  scene.camera.yaw = Math.atan2(sx, sz) > 0 ? QUARTER / 2 : -QUARTER / 2;
  const walls = 3 + Math.floor(rand() * 3), platforms = 2 + Math.floor(rand() * 3);
  for (let i = 0; i < walls; i++) {
    const length = 4 + 2 * Math.floor(rand() * 4);
    const turned = rand() < 0.5;
    const node = wall(`wall-${i + 1}`, snap(pick(-8, 8)), snap(pick(-8, 8)), length, turned);
    const [x0, z0, x1, z1] = colliderBox(node);
    if (sx > x0 - 2 && sx < x1 + 2 && sz > z0 - 2 && sz < z1 + 2) continue; // keep the spawn clear
    scene.nodes.push(node);
  }
  for (let i = 0; i < platforms; i++) {
    const node = platform(`platform-${i + 1}`, snap(pick(-8, 8)), snap(pick(-8, 8)), 2 + Math.floor(rand() * 3), 2 + Math.floor(rand() * 3));
    if (far(node.position, scene.spawn, 3.5)) scene.nodes.push(node);
  }
  const g = grid(scene);
  const seen = flood(g, g.index(sx, sz));
  const open = [];
  for (let i = 0; i < seen.length; i++) if (seen[i]) open.push(i);
  if (open.length < 100) return null;
  // Exit: against the far wall from the spawn.
  const exitZ = sz > 0 ? -10.6 : 10.6;
  const exitX = snap(pick(-8, 8));
  scene.exit = { position: [exitX, 1.5, exitZ], size: [3, 3, 1] };
  for (let n = 0, tries = 0; n < 3 && tries < 400; tries++) {
    const [x, z] = g.centre(open[Math.floor(rand() * open.length)]);
    const position = [snap(x), 0.8, snap(z)];
    const i = g.index(position[0], position[2]);
    if (i < 0 || !seen[i] || !far(position, scene.spawn, 5) || !far(position, scene.exit.position, 3)) continue;
    if (!scene.beacons.every((b) => far(b.position, position, 6))) continue;
    scene.beacons.push({ id: `beacon-${++n}`, position });
  }
  if (scene.beacons.length !== 3) return null;
  return validateScene(scene).length === 0 && solve(scene).ok ? scene : null;
}

/** Seed 0 is the hand-designed course; other seeds are solvable variants. */
export function generateCourse(seed) {
  if (!Number.isSafeInteger(seed) || seed < 0) throw new RangeError("seed must be a non-negative integer");
  if (seed === 0) return handDesigned();
  for (let attempt = 0; attempt < 32; attempt++) {
    const scene = variant(seed, attempt);
    if (scene) return scene;
  }
  return handDesigned();
}
