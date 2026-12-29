// Geometry and state for the glass lens on Tabs, SegmentedControl and Slider, kept free of
// React and the DOM so it can be tested alone. Positions are inline offsets from the track's
// start edge, so right-to-left layouts mirror without special cases.

/** A physical box, as from `getBoundingClientRect()`. */
export interface Box {
  left: number;
  width: number;
  top?: number;
  height?: number;
}

/** A box along the inline axis, measured from the track's start edge; `top` and `height` place
 * it in its row when the track wraps. */
export interface Span {
  start: number;
  size: number;
  top?: number;
  height?: number;
}

export function toInline(box: Box, track: Box, rtl: boolean): Span {
  const start = rtl ? track.left + track.width - (box.left + box.width) : box.left - track.left;
  if (box.top === undefined || track.top === undefined) return { start, size: box.width };
  return { start, size: box.width, top: box.top - track.top, height: box.height ?? 0 };
}

export function pointerInline(x: number, track: Box, rtl: boolean): number {
  return rtl ? track.left + track.width - x : x - track.left;
}

/** How far `block` (from the track's top) is outside the span's row; 0 inside it or when unknown. */
const rowDistance = (span: Span, block: number | undefined) =>
  block === undefined || span.top === undefined ? 0 : Math.max(0, span.top - block, block - span.top - (span.height ?? 0));

/** The enabled option closest to the pointer: in the nearest row (a wrapped track), then by
 * center along the inline axis; -1 when every option is disabled. */
export function nearestEnabled(spans: readonly Span[], disabled: readonly boolean[], at: number, block?: number): number {
  let best = -1;
  let rows = Infinity;
  let distance = Infinity;
  spans.forEach((span, index) => {
    if (disabled[index]) return;
    const r = rowDistance(span, block);
    const d = Math.abs(span.start + span.size / 2 - at);
    if (r < rows || (r === rows && d < distance)) {
      best = index;
      rows = r;
      distance = d;
    }
  });
  return best;
}

/** Where a lens of `size` centered on `at` starts, kept inside the track. */
export function lensOffset(at: number, size: number, trackSize: number): number {
  return Math.max(0, Math.min(at - size / 2, trackSize - size));
}

export type LensState = { phase: "idle" } | { phase: "dragging"; origin: number; preview: number };
export type LensEvent =
  | { type: "down"; origin: number; preview: number }
  | { type: "move"; preview: number }
  | { type: "up" }
  | { type: "cancel" };

/** A press lifts the lens, moves preview, release commits once if the choice changed, cancel restores. */
export function lensReducer(state: LensState, event: LensEvent): { state: LensState; commit?: number } {
  const idle: LensState = { phase: "idle" };
  switch (event.type) {
    case "down":
      return { state: event.preview < 0 ? idle : { phase: "dragging", origin: event.origin, preview: event.preview } };
    case "move":
      if (state.phase !== "dragging" || event.preview < 0) return { state };
      return { state: { ...state, preview: event.preview } };
    case "up":
      if (state.phase !== "dragging") return { state };
      return state.preview === state.origin ? { state: idle } : { state: idle, commit: state.preview };
    case "cancel":
      return { state: idle };
  }
}

const decimals = (n: number) => {
  const text = String(n);
  const e = text.indexOf("e-");
  if (e >= 0) return Number(text.slice(e + 2));
  const dot = text.indexOf(".");
  return dot < 0 ? 0 : text.length - dot - 1;
};

/** A range value as the native `<input type=range>` keeps it: clamped and on a step from `min`. */
export function snapToStep(value: number, min: number, max: number, step: number | "any"): number {
  const top = Math.max(min, max);
  const clamped = Math.min(top, Math.max(min, value));
  if (step === "any" || !(step > 0)) return clamped;
  const last = Math.floor((top - min) / step + 1e-9);
  const n = Math.min(last, Math.max(0, Math.round((clamped - min) / step)));
  const places = Math.max(decimals(step), decimals(min));
  return Number((min + n * step).toFixed(places));
}

/** Where `value` sits in `min…max`, from 0 to 1. */
export function valueRatio(value: number, min: number, max: number): number {
  if (!(max > min)) return 0;
  return Math.min(1, Math.max(0, (value - min) / (max - min)));
}

const MAX_STRETCH = 0.5;

/** The lens's scale along the track for a drag velocity in px/ms: 1 at rest. */
export function lensStretch(velocity: number): number {
  return 1 + Math.min(MAX_STRETCH, Math.abs(velocity) * 0.35);
}

/** Velocity after `dt` ms without new movement; exactly 0 once it is too small to see. */
export function decayVelocity(velocity: number, dt: number): number {
  const next = velocity * Math.exp(-dt / 90);
  return Math.abs(next) < 0.005 ? 0 : next;
}
