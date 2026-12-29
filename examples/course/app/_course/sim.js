// Fixed-step, deterministic simulation. step() is pure: it never reads the
// clock or randomness, so the same scene + input log always gives the same state.
import { colliderBox } from "./scene.js";

export const PLAYER_RADIUS = 0.35;
export const MAX_SPEED = 6;
export const ACCEL = 28;
export const BRAKE = 36;
export const PICKUP_RADIUS = 0.9;
export const SIM_VERSION = 1;

const unit = (value) => (Number.isFinite(value) ? Math.max(-1, Math.min(1, value)) : 0);

/** Camera-relative stick -> world XZ direction (length <= 1). Forward at yaw 0 is -Z. */
export function moveVector({ right, forward, yaw }) {
  let r = unit(right), f = unit(forward);
  const length = Math.hypot(r, f);
  if (length > 1) { r /= length; f /= length; }
  const a = Number.isFinite(yaw) ? yaw : 0;
  const c = Math.cos(a), s = Math.sin(a);
  return { x: r * c - f * s, z: -r * s - f * c };
}

/** Velocity toward the stick direction, limited by ACCEL (or BRAKE with no input). Mutates `player`. */
export function accelerate(player, input, dt) {
  const dir = moveVector(input ?? {});
  const active = dir.x !== 0 || dir.z !== 0;
  const dvx = dir.x * MAX_SPEED - player.vx, dvz = dir.z * MAX_SPEED - player.vz;
  const dv = Math.hypot(dvx, dvz), limit = (active ? ACCEL : BRAKE) * dt;
  if (dv <= limit) { player.vx += dvx; player.vz += dvz; } else { player.vx += dvx / dv * limit; player.vz += dvz / dv * limit; }
}

/** The gate opens once every beacon is lit; standing inside an open gate wins. */
export function exitState(collected, player, scene) {
  const exitOpen = collected.length >= scene.beacons.length && scene.beacons.length > 0;
  const [x0, z0, x1, z1] = colliderBox({ position: scene.exit.position, size: scene.exit.size });
  return { exitOpen, won: exitOpen && player.x > x0 && player.x < x1 && player.z > z0 && player.z < z1 };
}

export function createSim(scene) {
  const [x, , z] = scene.spawn;
  return {
    v: SIM_VERSION, tick: 0, time: 0, paused: false, won: false, exitOpen: false, collected: [],
    player: { x, z, px: x, pz: z, vx: 0, vz: 0 },
  };
}

export const setPaused = (state, paused) => (state.paused === paused ? state : { ...state, paused });

function collide(player, boxes, bounds) {
  for (let pass = 0; pass < 4; pass++) {
    let moved = false;
    for (const [x0, z0, x1, z1] of boxes) {
      const cx = Math.max(x0, Math.min(player.x, x1)), cz = Math.max(z0, Math.min(player.z, z1));
      let nx = player.x - cx, nz = player.z - cz;
      const d2 = nx * nx + nz * nz;
      if (d2 >= PLAYER_RADIUS * PLAYER_RADIUS) continue;
      let depth;
      if (d2 > 1e-12) {
        const d = Math.sqrt(d2);
        nx /= d; nz /= d; depth = PLAYER_RADIUS - d;
      } else {
        // Centre inside the box: leave along the shallowest face.
        const faces = [[player.x - x0, -1, 0], [x1 - player.x, 1, 0], [player.z - z0, 0, -1], [z1 - player.z, 0, 1]];
        const [gap, fx, fz] = faces.reduce((a, b) => (b[0] < a[0] ? b : a));
        nx = fx; nz = fz; depth = gap + PLAYER_RADIUS;
      }
      player.x += nx * depth; player.z += nz * depth;
      // Slide: drop only the velocity component pointing into the surface.
      const into = player.vx * nx + player.vz * nz;
      if (into < 0) { player.vx -= into * nx; player.vz -= into * nz; }
      moved = true;
    }
    if (!moved) break;
  }
  const minX = bounds.min[0] + PLAYER_RADIUS, maxX = bounds.max[0] - PLAYER_RADIUS;
  const minZ = bounds.min[2] + PLAYER_RADIUS, maxZ = bounds.max[2] - PLAYER_RADIUS;
  if (player.x < minX || player.x > maxX) { player.x = Math.max(minX, Math.min(maxX, player.x)); player.vx = 0; }
  if (player.z < minZ || player.z > maxZ) { player.z = Math.max(minZ, Math.min(maxZ, player.z)); player.vz = 0; }
}

const boxCache = new WeakMap();
const collidersOf = (scene) => {
  let boxes = boxCache.get(scene);
  if (!boxes) boxCache.set(scene, (boxes = scene.nodes.filter((n) => n.collider).map(colliderBox)));
  return boxes;
};

/** Advance one fixed step. Paused and won states ignore input and time. */
export function step(state, input, dt, scene) {
  if (!Number.isFinite(dt) || dt <= 0 || dt > 0.25) throw new RangeError("dt must be in (0, 0.25]");
  if (state.paused) return state;
  const player = { ...state.player, px: state.player.x, pz: state.player.z };
  if (state.won) return { ...state, player: { ...player, vx: 0, vz: 0 } };

  accelerate(player, input, dt);

  const boxes = collidersOf(scene);
  const travel = Math.hypot(player.vx, player.vz) * dt;
  const substeps = Math.max(1, Math.ceil(travel / (PLAYER_RADIUS * 0.5)));
  for (let i = 0; i < substeps; i++) {
    player.x += player.vx * dt / substeps;
    player.z += player.vz * dt / substeps;
    collide(player, boxes, scene.bounds);
  }

  let collected = state.collected;
  for (const beacon of scene.beacons) {
    if (collected.includes(beacon.id)) continue;
    const dx = beacon.position[0] - player.x, dz = beacon.position[2] - player.z;
    if (dx * dx + dz * dz <= PICKUP_RADIUS * PICKUP_RADIUS) collected = [...collected, beacon.id];
  }
  const { exitOpen, won } = exitState(collected, player, scene);
  if (won) { player.vx = 0; player.vz = 0; }
  return { ...state, tick: state.tick + 1, time: state.time + dt, won, exitOpen, collected, player };
}
