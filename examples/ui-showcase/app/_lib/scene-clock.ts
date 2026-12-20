// The gallery scene's clock: plain TypeScript with no imports, so `node --test` can load it.
// Pausing freezes scene time; the first frame after resuming starts fresh, so nothing jumps.

export interface SceneClock {
  /** Scene time in ms: only advances while running. */
  time: number;
  /** The previous frame's timestamp, or null when the next frame starts fresh. */
  last: number | null;
  paused: boolean;
}

/** The longest step one frame may take, so a background tab does not teleport the scene. */
export const MAX_STEP_MS = 50;

export function createClock(): SceneClock {
  return { time: 0, last: null, paused: false };
}

export function tickClock(clock: SceneClock, now: number): { clock: SceneClock; dt: number } {
  if (clock.paused) return { clock, dt: 0 };
  const dt = clock.last === null ? 0 : Math.min(MAX_STEP_MS, Math.max(0, now - clock.last));
  return { clock: { time: clock.time + dt, last: now, paused: false }, dt };
}

export function pauseClock(clock: SceneClock): SceneClock {
  return { ...clock, last: null, paused: true };
}

export function resumeClock(clock: SceneClock): SceneClock {
  return { ...clock, last: null, paused: false };
}
