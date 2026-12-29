// Seeded levels generated inside the Linux guest by a BusyBox shell script (seq + awk), checked by
// the Rust levelcheck module before use. A deterministic JS generator stands in when the guest
// is slow, fails, or prints something levelcheck rejects.

export interface Level {
  seed: number;
  w: number;
  h: number;
  walls: [number, number][];
  gems: [number, number][];
  start: [number, number];
  exit: [number, number];
}

export interface LevelCheck {
  /** 0 when valid, else a code from LEVEL_ERRORS. */
  validate(text: string): number;
}

export const LEVEL_ERRORS: Record<number, string> = {
  1: "not JSON (or too long)",
  2: "missing, unknown or repeated keys, or wrong value types",
  3: "dimensions outside 1-64",
  4: "too many walls, or a gem count outside 1-32",
  5: "a point outside the grid",
  6: "overlapping start, exit, gems or walls",
};

export const GEMS = 6;
export const wallCount = (w: number, h: number) => Math.floor(w * h * 0.18);

/** The shell command the guest runs; prints one line of level JSON. */
export function guestScript(seed: number, w: number, h: number): string {
  const awk = [
    'BEGIN { srand(seed); taken["0,0"] = 1; taken[(w - 1) "," (h - 1)] = 1; nw = 0; ng = 0 }',
    '{ x = int(rand() * w); y = int(rand() * h); k = x "," y; if (!(k in taken)) { taken[k] = 1; walls = walls (nw++ ? "," : "") "[" x "," y "]" } }',
    'END { for (t = 0; ng < gems && t < 4096; t++) { x = int(rand() * w); y = int(rand() * h); k = x "," y; if (!(k in taken)) { taken[k] = 1; g = g (ng++ ? "," : "") "[" x "," y "]" } }',
    '  printf "{\\"seed\\":%d,\\"w\\":%d,\\"h\\":%d,\\"walls\\":[%s],\\"gems\\":[%s],\\"start\\":[0,0],\\"exit\\":[%d,%d]}\\n", seed, w, h, walls, g, w - 1, h - 1 }',
  ].join("\n");
  return `seq 1 ${wallCount(w, h)} | awk -v seed=${seed} -v w=${w} -v h=${h} -v gems=${GEMS} '${awk}'`;
}

/** The same layout rules in JS (mulberry32), for when the guest cannot be used. */
export function fallbackLevel(seed: number, w: number, h: number): Level {
  let a = seed >>> 0;
  const rand = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const taken = new Set(["0,0", `${w - 1},${h - 1}`]);
  const pick = (): [number, number] | null => {
    const p: [number, number] = [Math.floor(rand() * w), Math.floor(rand() * h)];
    const k = p.join(",");
    if (taken.has(k)) return null;
    taken.add(k);
    return p;
  };
  const walls: [number, number][] = [];
  for (let i = 0; i < wallCount(w, h); i++) { const p = pick(); if (p) walls.push(p); }
  const gems: [number, number][] = [];
  for (let t = 0; gems.length < GEMS && t < 4096; t++) { const p = pick(); if (p) gems.push(p); }
  return { seed, w, h, walls, gems, start: [0, 0], exit: [w - 1, h - 1] };
}

const isPoint = (v: unknown): v is [number, number] => Array.isArray(v) && v.length === 2 && v.every(Number.isInteger);

/** Narrows JSON that levelcheck accepted to a Level (types only; levelcheck checked the rules). */
export function toLevel(v: unknown): Level | null {
  if (typeof v !== "object" || v === null) return null;
  const f = (k: string) => Reflect.get(v, k);
  const [seed, w, h, walls, gems, start, exit] = ["seed", "w", "h", "walls", "gems", "start", "exit"].map(f);
  if (![seed, w, h].every(Number.isInteger) || !isPoint(start) || !isPoint(exit)) return null;
  if (!Array.isArray(walls) || !walls.every(isPoint) || !Array.isArray(gems) || !gems.every(isPoint)) return null;
  return { seed: Number(seed), w: Number(w), h: Number(h), walls, gems, start, exit };
}

export type Generated =
  | { source: "guest"; level: Level; text: string; ms: number }
  | { source: "fallback"; level: Level; reason: string; ms: number };

/**
 * Asks the guest for a level; falls back to fallbackLevel() on timeout, failure or a level that
 * levelcheck rejects. `run` executes a shell command in the guest and returns its stdout.
 */
export async function generateLevel(
  run: (command: string, signal: AbortSignal) => Promise<{ stdout: string; exitCode: number | null }>,
  check: LevelCheck,
  seed: number,
  w: number,
  h: number,
  timeoutMs = 8000,
): Promise<Generated> {
  const t0 = performance.now();
  const ms = () => Math.round(performance.now() - t0);
  const fallback = (reason: string): Generated => {
    const level = fallbackLevel(seed, w, h);
    const code = check.validate(JSON.stringify(level));
    if (code !== 0) throw new Error(`fallback level rejected: ${LEVEL_ERRORS[code] ?? code}`);
    return { source: "fallback", level, reason, ms: ms() };
  };
  const abort = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => { timer = setTimeout(() => { abort.abort(); resolve(null); }, timeoutMs); });
  try {
    const r = await Promise.race([run(guestScript(seed, w, h), abort.signal), timeout]);
    if (r === null) return fallback(`the guest took longer than ${timeoutMs} ms`);
    if (r.exitCode !== 0) return fallback(`the guest script exited with ${r.exitCode}`);
    const text = r.stdout.trim();
    const code = check.validate(text);
    if (code !== 0) return fallback(`levelcheck rejected the guest's level: ${LEVEL_ERRORS[code] ?? code}`);
    const level = toLevel(JSON.parse(text));
    return level ? { source: "guest", level, text, ms: ms() } : fallback("unexpected level shape");
  } catch (e) {
    return fallback(`the guest could not run the script: ${e instanceof Error ? e.message : String(e)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** One text row per grid row: # wall, * gem, S start, E exit, . floor. */
export function renderLevel(level: Level): string {
  const rows = Array.from({ length: level.h }, () => Array.from({ length: level.w }, () => "."));
  for (const [x, y] of level.walls) rows[y][x] = "#";
  for (const [x, y] of level.gems) rows[y][x] = "*";
  rows[level.start[1]][level.start[0]] = "S";
  rows[level.exit[1]][level.exit[0]] = "E";
  return rows.map((r) => r.join("")).join("\n");
}

/** levelcheck's ABI v1 over an instantiated module's exports. */
export function levelCheckFrom(exports: WebAssembly.Exports): LevelCheck {
  const memory = exports.memory;
  if (!(memory instanceof WebAssembly.Memory)) throw new Error("levelcheck: no memory export");
  const fn = (name: string) => {
    const f = exports[name];
    if (typeof f !== "function") throw new Error(`levelcheck: missing export ${name}`);
    return (...args: number[]): number => Number(Reflect.apply(f, undefined, args));
  };
  const [version, buffer, capacity, validate] = ["levelcheck_abi_version", "levelcheck_buffer", "levelcheck_capacity", "levelcheck_validate"].map(fn);
  if (version() !== 1) throw new Error("levelcheck: unsupported ABI");
  const encoder = new TextEncoder();
  return {
    validate(text) {
      const bytes = encoder.encode(text);
      if (bytes.length > capacity()) return 1;
      new Uint8Array(memory.buffer, buffer(), bytes.length).set(bytes);
      return validate(bytes.length);
    },
  };
}

export async function loadLevelCheck(bytes: BufferSource): Promise<LevelCheck> {
  const { instance } = await WebAssembly.instantiate(bytes, {});
  return levelCheckFrom(instance.exports);
}
