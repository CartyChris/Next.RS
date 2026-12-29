// Versioned save game on forge:store (localStorage). readSave() is the boundary:
// it migrates old versions, refuses newer ones and reports corrupt data so the
// game can start fresh with a message instead of crashing.
export const SAVE_KEY = "beacon-course:save";
export const SAVE_VERSION = 1;
export const RENDERERS = ["three", "babylon", "canvas2d"];

const isObject = (v) => typeof v === "object" && v !== null && !Array.isArray(v);
const finite = (v) => typeof v === "number" && Number.isFinite(v);

function problem(save) {
  if (!isObject(save)) return "save is not an object";
  if (!Number.isSafeInteger(save.seed) || save.seed < 0) return "seed";
  if (!RENDERERS.includes(save.renderer)) return "renderer";
  const c = save.camera;
  if (!isObject(c) || !Array.isArray(c.target) || c.target.length !== 3 || !c.target.every(finite)
    || !finite(c.yaw) || !finite(c.pitch) || !finite(c.distance) || c.distance <= 0) return "camera";
  const s = save.sim;
  if (!isObject(s) || s.v !== 1 || !Number.isSafeInteger(s.tick) || s.tick < 0 || !finite(s.time) || s.time < 0) return "sim";
  if (typeof s.paused !== "boolean" || typeof s.won !== "boolean" || typeof s.exitOpen !== "boolean") return "sim flags";
  if (!Array.isArray(s.collected) || !s.collected.every((id) => typeof id === "string")) return "sim.collected";
  const p = s.player;
  if (!isObject(p) || !["x", "z", "px", "pz", "vx", "vz"].every((k) => finite(p[k]))) return "sim.player";
  return null;
}

// Each migration upgrades one version. v0 kept the sim under `state` and had no renderer choice.
const MIGRATIONS = {
  0: ({ state, ...rest }) => ({ ...rest, v: 1, sim: state, renderer: "three" }),
};

export function makeSave({ seed, sim, camera, renderer }) {
  const save = { v: SAVE_VERSION, seed, sim: structuredClone(sim), camera: structuredClone(camera), renderer };
  const bad = problem(save);
  if (bad) throw new TypeError(`invalid save: ${bad}`);
  return save;
}

export const writeSave = (store, save) => store.set(SAVE_KEY, save);
export const clearSave = (store) => store.remove(SAVE_KEY);

/** -> {status:"none"} | {status:"ok", save, migratedFrom?} | {status:"newer"|"corrupt", message} */
export function readSave(store) {
  const raw = store.get(SAVE_KEY, null);
  if (raw === null) return { status: "none" };
  const corrupt = (why) => ({ status: "corrupt", message: `The saved run could not be read (${why}); starting fresh.` });
  if (!isObject(raw) || !Number.isSafeInteger(raw.v) || raw.v < 0) return corrupt("unknown format");
  if (raw.v > SAVE_VERSION) {
    return { status: "newer", message: `This save comes from a newer version of Beacon Course (v${raw.v}); it was left untouched.` };
  }
  let save = raw;
  try {
    while (save.v < SAVE_VERSION) save = MIGRATIONS[save.v](save);
  } catch {
    return corrupt("migration failed");
  }
  const bad = problem(save);
  if (bad) return corrupt(bad);
  return raw.v === SAVE_VERSION ? { status: "ok", save } : { status: "ok", save, migratedFrom: raw.v };
}
