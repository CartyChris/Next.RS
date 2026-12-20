import { useEffect, useRef, useState } from "react";
import type { CSSProperties, ComponentPropsWithRef, KeyboardEvent, PointerEvent, ReactNode } from "react";
import { cx } from "./config";

export type Material = "clear" | "frosted" | "tinted" | "solid";

export interface MaterialPreviewProps extends Omit<ComponentPropsWithRef<"div">, "children" | "defaultValue"> {
  /** Names the preview; the draggable sample is called "<label> sample position". */
  label: string;
  /** How the glass panel treats what is behind it. */
  material?: Material;
  /** Where the striped sample starts, 0–100. */
  defaultPosition?: number;
  /** Draw the panel opaque whatever `material` says. */
  solid?: boolean;
  /** Shown on the glass (decorative; `label` names the preview). It stays sharp: only what is behind the panel blurs. */
  children?: ReactNode;
}

const clamp = (value: number) => Math.min(100, Math.max(0, value));

/**
 * A striped sample behind a pane of glass, to show what a material blurs and tints. Drag the
 * sample, or focus it and use the arrow keys. Blur comes from CSS `backdrop-filter`; the
 * refraction at the edges is simulated with highlights, not computed. Nothing animates at rest.
 */
export function MaterialPreview({ label, material = "frosted", defaultPosition = 30, solid, children, className, style,
  ...props }: MaterialPreviewProps) {
  const [position, setPosition] = useState(() => clamp(defaultPosition));
  const stage = useRef<HTMLDivElement>(null);
  const drag = useRef({ active: false, left: 0, width: 1, rtl: false, x: 0, frame: 0, value: position });

  const apply = (value: number) => {
    drag.current.value = value;
    stage.current?.style.setProperty("--forge-ui-material-x", String(value));
    stage.current?.setAttribute("aria-valuenow", String(Math.round(value)));
  };
  const commit = (value: number) => {
    apply(value);
    setPosition(value);
  };
  useEffect(() => () => cancelAnimationFrame(drag.current.frame), []);

  const onPointerDown = (event: PointerEvent<HTMLDivElement>) => {
    if (!event.isPrimary || event.button !== 0) return;
    // One layout read per drag; moves only change a transform.
    const box = event.currentTarget.getBoundingClientRect();
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
    Object.assign(drag.current, { active: true, left: box.left, width: Math.max(1, box.width), rtl, x: event.clientX });
    event.currentTarget.setPointerCapture?.(event.pointerId);
    event.currentTarget.focus({ preventScroll: true });
  };
  const onPointerMove = (event: PointerEvent<HTMLDivElement>) => {
    const d = drag.current;
    if (!d.active) return;
    d.x = event.clientX;
    if (d.frame) return;
    d.frame = requestAnimationFrame(() => {
      d.frame = 0;
      const along = (d.x - d.left) / d.width;
      if (d.active) apply(clamp((d.rtl ? 1 - along : along) * 100));
    });
  };
  const end = () => {
    const d = drag.current;
    if (!d.active) return;
    d.active = false;
    cancelAnimationFrame(d.frame);
    d.frame = 0;
    commit(d.value);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const rtl = getComputedStyle(event.currentTarget).direction === "rtl";
    const keys: Record<string, number> = { ArrowLeft: rtl ? 5 : -5, ArrowRight: rtl ? -5 : 5, ArrowDown: -5, ArrowUp: 5,
      PageDown: -20, PageUp: 20 };
    let next: number | undefined;
    if (event.key === "Home") next = 0;
    else if (event.key === "End") next = 100;
    else if (event.key in keys) next = clamp(drag.current.value + keys[event.key]);
    if (next === undefined) return;
    event.preventDefault();
    commit(next);
  };

  return (
    <div role="group" aria-label={label} {...props} className={cx("forge-ui-material", className)}
      data-material={solid ? "solid" : material} data-solid={solid || material === "solid" || undefined} style={style}>
      <div ref={stage} className="forge-ui-material-stage" role="slider" tabIndex={0}
        aria-label={`${label} sample position`} aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(position)}
        aria-orientation="horizontal"
        style={{ "--forge-ui-material-x": position } as CSSProperties}
        onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={end} onPointerCancel={end}
        onLostPointerCapture={end} onKeyDown={onKeyDown}>
        <div className="forge-ui-material-sample" aria-hidden="true" />
        <div className="forge-ui-material-glass" aria-hidden="true">
          <span className="forge-ui-material-label">{children ?? label}</span>
        </div>
      </div>
    </div>
  );
}
