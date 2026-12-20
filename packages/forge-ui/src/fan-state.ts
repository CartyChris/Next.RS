// The ActionFan state machine, kept free of React and the DOM so it can be tested alone.
// One opening allows one action: the action fires, the fan fuses back, and any further
// activation until it has settled closed is ignored (no double fire).

export type FanPhase = "closed" | "opening" | "open" | "closing";
export interface FanState {
  phase: FanPhase;
}
export type FanEvent =
  | { type: "toggle" }
  | { type: "close" }
  | { type: "settled" }
  | { type: "activate"; id: string };

export function fanReducer(state: FanState, event: FanEvent, { reducedMotion = false } = {}): { state: FanState; fire?: string } {
  const to = (moving: FanPhase, still: FanPhase): FanState => ({ phase: reducedMotion ? still : moving });
  const { phase } = state;
  switch (event.type) {
    case "toggle":
      if (phase === "closed") return { state: to("opening", "open") };
      if (phase === "open") return { state: to("closing", "closed") };
      return { state };
    case "close":
      return { state: fanExpanded(phase) ? to("closing", "closed") : state };
    case "settled":
      if (phase === "opening") return { state: { phase: "open" } };
      if (phase === "closing") return { state: { phase: "closed" } };
      return { state };
    case "activate":
      if (!fanExpanded(phase)) return { state };
      return { state: to("closing", "closed"), fire: event.id };
  }
}

/** The trigger's `aria-expanded`; also whether the actions can be focused and activated. */
export function fanExpanded(phase: FanPhase): boolean {
  return phase === "opening" || phase === "open";
}
