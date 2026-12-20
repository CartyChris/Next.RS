// Orbit camera state. It lives in game state, never in a renderer, so switching
// renderers keeps the same view.
export const PITCH_MIN = 0.25;
export const PITCH_MAX = 1.35;
export const DISTANCE_MIN = 6;
export const DISTANCE_MAX = 30;
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const num = (v) => (Number.isFinite(v) ? v : 0);

export function createCamera({ target, yaw, pitch, distance }) {
  return { target: [...target], yaw, pitch: clamp(pitch, PITCH_MIN, PITCH_MAX), distance: clamp(distance, DISTANCE_MIN, DISTANCE_MAX) };
}

export function orbit(camera, dYaw, dPitch) {
  camera.yaw = Math.atan2(Math.sin(camera.yaw + num(dYaw)), Math.cos(camera.yaw + num(dYaw)));
  camera.pitch = clamp(camera.pitch + num(dPitch), PITCH_MIN, PITCH_MAX);
  return camera;
}

export function zoom(camera, factor) {
  if (Number.isFinite(factor) && factor > 0) camera.distance = clamp(camera.distance * factor, DISTANCE_MIN, DISTANCE_MAX);
  return camera;
}

/** Frame-rate independent easing of the orbit target toward the player. */
export function follow(camera, x, z, dt, rate = 6) {
  const k = 1 - Math.exp(-rate * dt);
  camera.target[0] += (x - camera.target[0]) * k;
  camera.target[2] += (z - camera.target[2]) * k;
  return camera;
}

export function cameraPosition({ target, yaw, pitch, distance }) {
  const flat = Math.cos(pitch) * distance;
  return [target[0] + Math.sin(yaw) * flat, target[1] + Math.sin(pitch) * distance, target[2] + Math.cos(yaw) * flat];
}

/** Pointer gestures: one pointer drags to orbit, two pointers pinch to zoom.
 * `camera` may be a getter so a restarted run's camera is picked up. */
export function createGestures(camera, { radiansPerPixel = 0.006 } = {}) {
  const current = typeof camera === "function" ? camera : () => camera;
  const points = new Map();
  let span = 0;
  const spread = () => {
    const [a, b] = [...points.values()];
    return Math.hypot(a.x - b.x, a.y - b.y);
  };
  return {
    get active() { return points.size; },
    down(id, x, y) {
      points.set(id, { x, y });
      if (points.size === 2) span = spread();
    },
    move(id, x, y) {
      const p = points.get(id);
      if (!p) return;
      if (points.size === 1) orbit(current(), -(x - p.x) * radiansPerPixel, (y - p.y) * radiansPerPixel);
      p.x = x; p.y = y;
      if (points.size === 2) {
        const next = spread();
        if (span > 0 && next > 0) zoom(current(), span / next);
        span = next;
      }
    },
    up(id) {
      points.delete(id);
      span = points.size === 2 ? spread() : 0;
    },
    reset() { points.clear(); span = 0; },
  };
}

/** Vertical field of view (radians) shared by every perspective renderer. */
export const FOV_Y = (50 * Math.PI) / 180;

/** The point every renderer looks at: half a metre above the orbit target. */
export const lookTarget = ({ target }) => [target[0], target[1] + 0.5, target[2]];

/** Babylon ArcRotateCamera {alpha, beta, radius, target} that puts the eye exactly at
 * cameraPosition() looking at lookTarget(). Valid with scene.useRightHandedSystem. */
export function arcRotateFor(camera) {
  const eye = cameraPosition(camera), target = lookTarget(camera);
  const dx = eye[0] - target[0], dy = eye[1] - target[1], dz = eye[2] - target[2];
  const radius = Math.hypot(dx, dy, dz);
  return { alpha: Math.atan2(dz, dx), beta: Math.acos(dy / radius), radius, target };
}

/** Babylon's ArcRotateCamera eye position (arcRotateCamera _getViewMatrix, Y up). */
export function arcRotatePosition({ alpha, beta, radius, target }) {
  return [target[0] + radius * Math.cos(alpha) * Math.sin(beta), target[1] + radius * Math.cos(beta), target[2] + radius * Math.sin(alpha) * Math.sin(beta)];
}
