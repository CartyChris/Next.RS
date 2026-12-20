import { useEffect, useRef, useState } from "react";
import type { MouseEvent, PointerEvent } from "react";
import { lensOffset, lensReducer, nearestEnabled, pointerInline, toInline } from "./lens-state";
import type { Box, LensEvent, LensState, Span } from "./lens-state";

interface LensOptions {
  /** Selects the options inside the track, in order. */
  selector: string;
  disabled: readonly boolean[];
  /** The committed option's index when a drag starts, -1 for none. */
  selected: () => number;
  onCommit: (index: number) => void;
}

interface Geometry {
  track: Box;
  spans: Span[];
  rtl: boolean;
}

/**
 * The glass lens shared by Tabs and SegmentedControl: a press lifts the selection indicator,
 * dragging previews the nearest enabled option, release commits it once, and pointercancel,
 * lost capture, Escape or a resize put it back. Layout is read once per press; moves only
 * write a transform, batched to one animation frame.
 */
export function useLens<T extends HTMLElement>({ selector, disabled, selected, onCommit }: LensOptions) {
  const track = useRef<T>(null);
  const lens = useRef<HTMLSpanElement>(null);
  const [view, setView] = useState<LensState>({ phase: "idle" });
  const state = useRef<LensState>(view);
  const geometry = useRef<Geometry | null>(null);
  const pointerX = useRef(0);
  const frame = useRef(0);
  const suppressClick = useRef(false);
  const latest = useRef({ disabled, onCommit });
  latest.current = { disabled, onCommit };

  const send = (event: LensEvent): LensState => {
    const next = lensReducer(state.current, event);
    state.current = next.state;
    setView(next.state);
    if (next.commit !== undefined) latest.current.onCommit(next.commit);
    return next.state;
  };

  const moveLens = (offset: number, size: number) => {
    const g = geometry.current;
    const el = lens.current;
    if (!g || !el) return;
    el.style.inlineSize = `${size}px`;
    el.style.transform = `translateX(${g.rtl ? -offset : offset}px)`;
  };

  const restOn = (index: number) => {
    const span = geometry.current?.spans[index];
    if (span) moveLens(span.start, span.size);
  };

  const place = () => {
    frame.current = 0;
    const g = geometry.current;
    if (!g || state.current.phase !== "dragging") return;
    const at = pointerInline(pointerX.current, g.track, g.rtl);
    const preview = nearestEnabled(g.spans, latest.current.disabled, at);
    if (preview >= 0 && preview !== state.current.preview) send({ type: "move", preview });
    const span = g.spans[state.current.phase === "dragging" ? state.current.preview : preview];
    if (span) moveLens(lensOffset(at, span.size, g.track.width), span.size);
  };

  const cancel = () => {
    if (state.current.phase !== "dragging") return;
    const origin = state.current.origin;
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    send({ type: "cancel" });
    restOn(origin);
  };

  useEffect(() => {
    if (view.phase !== "dragging") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      cancel();
    };
    document.addEventListener("keydown", onKeyDown);
    window.addEventListener("resize", cancel);
    window.addEventListener("blur", cancel);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("resize", cancel);
      window.removeEventListener("blur", cancel);
    };
  });

  useEffect(() => () => cancelAnimationFrame(frame.current), []);

  const trackProps = {
    onPointerDown(event: PointerEvent<T>) {
      const el = track.current;
      if (!el || !event.isPrimary || event.button !== 0 || state.current.phase === "dragging") return;
      suppressClick.current = false;
      const box = el.getBoundingClientRect();
      const rtl = getComputedStyle(el).direction === "rtl";
      const items = Array.from(el.querySelectorAll<HTMLElement>(selector));
      geometry.current = { track: box, rtl, spans: items.map((item) => toInline(item.getBoundingClientRect(), box, rtl)) };
      pointerX.current = event.clientX;
      const origin = selected();
      const preview = nearestEnabled(geometry.current.spans, latest.current.disabled, pointerInline(event.clientX, box, rtl));
      if (send({ type: "down", origin, preview }).phase !== "dragging") return;
      restOn(origin >= 0 ? origin : preview);
      el.setPointerCapture?.(event.pointerId);
      frame.current = requestAnimationFrame(place);
    },
    onPointerMove(event: PointerEvent<T>) {
      if (state.current.phase !== "dragging" || !event.isPrimary) return;
      pointerX.current = event.clientX;
      if (!frame.current) frame.current = requestAnimationFrame(place);
    },
    onPointerUp(event: PointerEvent<T>) {
      if (state.current.phase !== "dragging" || !event.isPrimary) return;
      cancelAnimationFrame(frame.current);
      pointerX.current = event.clientX;
      place();
      const current = state.current;
      const target = current.phase === "dragging" ? current.preview : -1;
      send({ type: "up" });
      restOn(target);
      // The click that follows this release would select again; the commit already did.
      suppressClick.current = true;
      setTimeout(() => { suppressClick.current = false; }, 0);
    },
    onPointerCancel: cancel,
    onLostPointerCapture: cancel,
    onClickCapture(event: MouseEvent<T>) {
      if (!suppressClick.current) return;
      suppressClick.current = false;
      event.preventDefault();
      event.stopPropagation();
    },
  };

  return { track, lens, trackProps, dragging: view.phase === "dragging", preview: view.phase === "dragging" ? view.preview : -1 };
}
