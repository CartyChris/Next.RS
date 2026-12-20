import { useEffect, useId, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import { cx } from "./config";
import { Icon } from "./icon";
import { IconButton } from "./primitives";
import { fanExpanded, fanReducer } from "./fan-state";
import type { FanEvent, FanState } from "./fan-state";

export interface FanAction {
  /** Unique within the fan. */
  id: string;
  /** Shown on the action itself, so every action is labeled. */
  label: string;
  icon?: ReactNode;
  onSelect: () => void;
}

export interface ActionFanProps {
  actions: readonly FanAction[];
  /** The "+" button's accessible name; also names the group of actions. */
  label?: string;
  /** Where the actions fan out to. */
  direction?: "up" | "down";
  /** Which edge of the button the actions line up with. */
  align?: "start" | "end";
  className?: string;
}

const STAGGER_MS = 30;

/**
 * An expanding action button: a "+" that separates into labeled actions and fuses back
 * when closed. Escape and a click outside close it, focus returns to the button, hidden
 * actions are inert, and one opening runs at most one action.
 */
export function ActionFan({ actions, label = "Actions", direction = "down", align = "end", className }: ActionFanProps) {
  const id = useId();
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const [state, setState] = useState<FanState>({ phase: "closed" });
  // Read and written synchronously, so two clicks in one frame see each other.
  const current = useRef(state);
  const latestActions = useRef(actions);
  latestActions.current = actions;
  const expanded = fanExpanded(state.phase);

  const send = (event: FanEvent, refocus = false) => {
    const reducedMotion = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
    const next = fanReducer(current.current, event, { reducedMotion });
    current.current = next.state;
    setState(next.state);
    if (refocus) trigger.current?.focus();
    if (next.fire) latestActions.current.find((action) => action.id === next.fire)?.onSelect();
  };
  const sendRef = useRef(send);
  sendRef.current = send;

  useEffect(() => {
    if (state.phase !== "opening" && state.phase !== "closing") return;
    const el = root.current;
    const motion = el ? parseFloat(getComputedStyle(el).getPropertyValue("--forge-ui-motion")) : NaN;
    const ms = (Number.isFinite(motion) ? motion : 140) * 1.5 + STAGGER_MS * Math.max(0, latestActions.current.length - 1);
    const timer = setTimeout(() => sendRef.current({ type: "settled" }), ms);
    return () => clearTimeout(timer);
  }, [state.phase]);

  useEffect(() => {
    if (!expanded) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      sendRef.current({ type: "close" }, true);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || !root.current?.contains(event.target)) sendRef.current({ type: "close" });
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("pointerdown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("pointerdown", onPointerDown);
    };
  }, [expanded]);

  return (
    <div ref={root} className={cx("forge-ui-fan", className)} data-phase={state.phase} data-direction={direction} data-align={align}>
      <IconButton ref={trigger} label={label} variant="primary" className="forge-ui-fan-trigger" aria-expanded={expanded}
        aria-controls={`${id}-actions`} onClick={() => send({ type: "toggle" })}>
        <Icon name="plus" />
      </IconButton>
      <div id={`${id}-actions`} role="group" aria-label={label} className="forge-ui-fan-actions" inert={!expanded}>
        {actions.map((action, index) => (
          <button key={action.id} type="button" className="forge-ui-button forge-ui-button--secondary forge-ui-fan-action"
            data-size="md" tabIndex={expanded ? undefined : -1} style={{ "--forge-ui-fan-i": index } as CSSProperties}
            onClick={() => send({ type: "activate", id: action.id }, true)}>
            {action.icon}
            {action.label}
          </button>
        ))}
      </div>
    </div>
  );
}
