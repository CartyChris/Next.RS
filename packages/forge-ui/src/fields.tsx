import { useEffect, useId, useImperativeHandle, useRef, useState } from "react";
import type { CSSProperties, ComponentPropsWithRef, PointerEvent, ReactNode } from "react";
import { Icon } from "./icon";
import { useLens } from "./lens";
import { decayVelocity, lensStretch, snapToStep, valueRatio } from "./lens-state";
import { IconButton } from "./primitives";

export interface FieldContent {
  label: ReactNode;
  description?: ReactNode;
  error?: ReactNode;
}

export interface TextInputProps extends FieldContent, Omit<ComponentPropsWithRef<"input">, "children"> {}
export interface SelectProps extends FieldContent, ComponentPropsWithRef<"select"> {}
export interface TextareaProps extends FieldContent, Omit<ComponentPropsWithRef<"textarea">, "children"> {}
export interface CheckboxProps extends FieldContent, Omit<ComponentPropsWithRef<"input">, "type" | "children"> {}

function hasMessage(value: ReactNode) {
  return value != null && typeof value !== "boolean" && value !== "";
}

function useField(id: string | undefined, describedBy: string | undefined, description: ReactNode, error: ReactNode) {
  const generatedId = useId();
  const fieldId = id ?? generatedId;
  const descriptionId = hasMessage(description) ? `${fieldId}-description` : undefined;
  const errorId = hasMessage(error) ? `${fieldId}-error` : undefined;
  return {
    fieldId,
    descriptionId,
    errorId,
    describedBy: [descriptionId, errorId, describedBy].filter(Boolean).join(" ") || undefined,
  };
}

interface FieldProps extends FieldContent {
  ids: ReturnType<typeof useField>;
  required?: boolean;
  checkbox?: boolean;
  children: ReactNode;
}

function Field({ ids, label, description, error, required, checkbox, children }: FieldProps) {
  return (
    <div className="forge-ui-field" data-invalid={Boolean(ids.errorId) || undefined}
      data-checkbox={checkbox || undefined}>
      <label className="forge-ui-field-label" htmlFor={ids.fieldId}>
        {label}
        {required && <span className="forge-ui-field-required" aria-hidden="true"> *</span>}
      </label>
      {children}
      {ids.descriptionId && <div className="forge-ui-field-description" id={ids.descriptionId}>{description}</div>}
      {ids.errorId && <div className="forge-ui-field-error" id={ids.errorId}>{error}</div>}
    </div>
  );
}

export function TextInput({ id, label, description, error, className = "", ...props }: TextInputProps) {
  const ids = useField(id, props["aria-describedby"], description, error);
  return (
    <Field ids={ids} label={label} description={description} error={error} required={props.required}>
      <input {...props} id={ids.fieldId} className={`forge-ui-control ${className}`}
        aria-describedby={ids.describedBy} aria-invalid={ids.errorId ? true : props["aria-invalid"]} />
    </Field>
  );
}

export interface SearchInputProps extends Omit<TextInputProps, "type" | "value" | "defaultValue" | "onChange"> {
  value: string;
  /** Called when the user edits or clears the search. */
  onValueChange: (value: string) => void;
  /** Accessible name of the clear button. Defaults to "Clear search". */
  clearLabel?: string;
}

/** A labeled search field that clears by button or Escape and keeps focus on the input. */
export function SearchInput({
  id, label, description, error, className = "", value, onValueChange, clearLabel = "Clear search", onKeyDown, ref, ...props
}: SearchInputProps) {
  const ids = useField(id, props["aria-describedby"], description, error);
  const input = useRef<HTMLInputElement>(null);
  useImperativeHandle(ref, () => input.current!, []);
  const canClear = value.length > 0 && !props.disabled && !props.readOnly;

  return (
    <Field ids={ids} label={label} description={description} error={error} required={props.required}>
      <div className="forge-ui-search">
        <input {...props} ref={input} type="search" value={value} id={ids.fieldId} className={`forge-ui-control ${className}`}
          aria-describedby={ids.describedBy} aria-invalid={ids.errorId ? true : props["aria-invalid"]}
          onChange={(event) => onValueChange(event.currentTarget.value)}
          onKeyDown={(event) => {
            onKeyDown?.(event);
            if (event.key !== "Escape" || event.defaultPrevented || event.nativeEvent.isComposing || !canClear) return;
            event.preventDefault();
            event.stopPropagation();
            onValueChange("");
          }} />
        <Icon name="search" className="forge-ui-search-icon" />
        {canClear && (
          <IconButton label={clearLabel} className="forge-ui-search-clear" onClick={() => {
            input.current?.focus();
            onValueChange("");
          }}><Icon name="x" /></IconButton>
        )}
      </div>
    </Field>
  );
}

export function Select({ id, label, description, error, className = "", ...props }: SelectProps) {
  const ids = useField(id, props["aria-describedby"], description, error);
  return (
    <Field ids={ids} label={label} description={description} error={error} required={props.required}>
      <select {...props} id={ids.fieldId} className={`forge-ui-control ${className}`}
        aria-describedby={ids.describedBy} aria-invalid={ids.errorId ? true : props["aria-invalid"]} />
    </Field>
  );
}

export function Textarea({ id, label, description, error, className = "", ...props }: TextareaProps) {
  const ids = useField(id, props["aria-describedby"], description, error);
  return (
    <Field ids={ids} label={label} description={description} error={error} required={props.required}>
      <textarea {...props} id={ids.fieldId} className={`forge-ui-control ${className}`}
        aria-describedby={ids.describedBy} aria-invalid={ids.errorId ? true : props["aria-invalid"]} />
    </Field>
  );
}

export function Checkbox({ id, label, description, error, className = "", ...props }: CheckboxProps) {
  const ids = useField(id, props["aria-describedby"], description, error);
  return (
    <Field ids={ids} label={label} description={description} error={error} required={props.required} checkbox>
      <input {...props} type="checkbox" id={ids.fieldId} className={`forge-ui-checkbox ${className}`}
        aria-describedby={ids.describedBy} aria-invalid={ids.errorId ? true : props["aria-invalid"]} />
    </Field>
  );
}

export interface SwitchProps extends FieldContent, Omit<ComponentPropsWithRef<"input">, "type" | "children"> {}

/** An on/off setting that applies immediately. Use `Checkbox` for choices submitted with a form. */
export function Switch({ id, label, description, error, className = "", ...props }: SwitchProps) {
  const ids = useField(id, props["aria-describedby"], description, error);
  return (
    <Field ids={ids} label={label} description={description} error={error} required={props.required} checkbox>
      <input {...props} type="checkbox" role="switch" id={ids.fieldId} className={`forge-ui-switch ${className}`}
        aria-describedby={ids.describedBy} aria-invalid={ids.errorId ? true : props["aria-invalid"]} />
    </Field>
  );
}

export interface ChoiceOption {
  value: string;
  label: ReactNode;
  description?: ReactNode;
  disabled?: boolean;
}

interface ChoiceGroupProps extends FieldContent {
  /** Shared by the radio inputs; also the form field name. */
  name: string;
  options: readonly ChoiceOption[];
  value?: string;
  defaultValue?: string;
  onValueChange?: (value: string) => void;
  required?: boolean;
  disabled?: boolean;
  className?: string;
}

export interface RadioGroupProps extends ChoiceGroupProps {
  orientation?: "vertical" | "horizontal";
}

function useChoice({ value, defaultValue, onValueChange }: ChoiceGroupProps) {
  // Uncontrolled groups leave the checked state to the browser.
  return (option: ChoiceOption) => ({
    checked: value === undefined ? undefined : value === option.value,
    defaultChecked: value === undefined && defaultValue !== undefined ? defaultValue === option.value : undefined,
    onChange: () => onValueChange?.(option.value),
  });
}

/** One choice from a short list, all visible. Arrow keys move between options. */
export function RadioGroup(props: RadioGroupProps) {
  const { name, label, description, error, options, required, disabled, orientation = "vertical", className = "" } = props;
  const id = useId();
  const choice = useChoice(props);
  const describedBy = [hasMessage(description) && `${id}-description`, hasMessage(error) && `${id}-error`]
    .filter(Boolean).join(" ") || undefined;
  return (
    <fieldset className={`forge-ui-fieldset ${className}`} aria-describedby={describedBy} disabled={disabled}
      data-invalid={hasMessage(error) || undefined}>
      <legend className="forge-ui-field-label">
        {label}
        {required && <span className="forge-ui-field-required" aria-hidden="true"> *</span>}
      </legend>
      {hasMessage(description) && <div className="forge-ui-field-description" id={`${id}-description`}>{description}</div>}
      <div className="forge-ui-radio-list" data-orientation={orientation}>
        {options.map((option) => (
          <label key={option.value} className="forge-ui-radio">
            <input type="radio" name={name} value={option.value} required={required} disabled={option.disabled}
              {...choice(option)} />
            <span>
              <span className="forge-ui-radio-label">{option.label}</span>
              {option.description != null && <span className="forge-ui-field-description">{option.description}</span>}
            </span>
          </label>
        ))}
      </div>
      {hasMessage(error) && <div className="forge-ui-field-error" id={`${id}-error`}>{error}</div>}
    </fieldset>
  );
}

export interface SegmentedControlProps extends Omit<ChoiceGroupProps, "description" | "error" | "required"> {
  size?: "sm" | "md";
  /** Hide the visible label (it still names the group for assistive technology). */
  hideLabel?: boolean;
  /** Draw the track and its lens opaque, even under `surface="glass"`. */
  solid?: boolean;
}

/**
 * Two to five mutually exclusive views or modes, shown as one joined control. Native radios,
 * so forms and arrow keys work as usual; press and drag to slide a glass lens across the
 * options, release to pick one, Escape to keep the current one.
 */
export function SegmentedControl(props: SegmentedControlProps) {
  const { name, label, options, disabled, size = "md", hideLabel, solid, className = "" } = props;
  const choice = useChoice(props);
  const inputs = useRef<Array<HTMLInputElement | null>>([]);
  const lens = useLens<HTMLDivElement>({
    selector: ":scope > .forge-ui-segment",
    disabled: options.map((option) => Boolean(disabled || option.disabled)),
    selected: () => inputs.current.findIndex((input) => input?.checked),
    onCommit(index) {
      const input = inputs.current[index];
      input?.focus({ preventScroll: true });
      // A real click, so the browser checks the radio and fires one change event.
      input?.click();
    },
  });
  return (
    <fieldset className={`forge-ui-fieldset forge-ui-segmented ${className}`} disabled={disabled} data-size={size}
      data-solid={solid || undefined}>
      <legend className={hideLabel ? "forge-ui-visually-hidden" : "forge-ui-field-label"}>{label}</legend>
      <div ref={lens.track} className="forge-ui-segmented-track" data-lens={lens.dragging ? "lifted" : undefined}
        {...lens.trackProps}>
        <span ref={lens.lens} className="forge-ui-lens" aria-hidden="true" />
        {options.map((option, index) => (
          <label key={option.value} className="forge-ui-segment" data-preview={index === lens.preview || undefined}>
            <input ref={(input) => { inputs.current[index] = input; }} type="radio" name={name} value={option.value}
              disabled={option.disabled} {...choice(option)} />
            <span>{option.label}</span>
          </label>
        ))}
      </div>
    </fieldset>
  );
}

export interface SliderProps extends FieldContent, Omit<ComponentPropsWithRef<"input">, "type" | "children"> {
  /** Show the current value beside the label. A function formats it. */
  showValue?: boolean | ((value: number) => ReactNode);
  /** Draw the glass lens opaque, even under `surface="glass"`. */
  solid?: boolean;
}

/**
 * A number picked from a range: a native `<input type=range>`, so forms, keys and assistive
 * technology work as usual. A decorative glass lens over the thumb stretches with drag speed and
 * settles when the drag stops; it animates only while dragging or settling.
 */
export function Slider({ id, label, description, error, showValue, solid, className = "", onChange, ...props }: SliderProps) {
  const ids = useField(id, props["aria-describedby"], description, error);
  const min = Number(props.min ?? 0);
  const max = Number(props.max ?? 100);
  const step = props.step === "any" ? "any" : Number(props.step ?? 1);
  const snap = (value: number) => snapToStep(value, min, max, step);
  const [current, setCurrent] = useState(() => snap(Number(props.value ?? props.defaultValue ?? (min + max) / 2)));
  const shown = props.value === undefined ? current : snap(Number(props.value));
  const lens = useRef<HTMLSpanElement>(null);
  const drag = useRef({ active: false, x: 0, t: 0, velocity: 0, last: 0, frame: 0 });

  const tick = (now: number) => {
    const d = drag.current;
    d.velocity = decayVelocity(d.velocity, Math.min(64, now - d.last));
    d.last = now;
    const scale = lensStretch(d.velocity);
    const el = lens.current;
    if (!d.active && d.velocity === 0) {
      d.frame = 0;
      if (el) el.style.transform = "";
      return;
    }
    if (el) el.style.transform = `scale(${scale}, ${1 / Math.sqrt(scale)})`;
    d.frame = requestAnimationFrame(tick);
  };
  const stop = () => {
    drag.current.active = false;
    lens.current?.removeAttribute("data-dragging");
  };
  const rest = () => {
    const d = drag.current;
    stop();
    d.velocity = 0;
    cancelAnimationFrame(d.frame);
    d.frame = 0;
    if (lens.current) lens.current.style.transform = "";
  };

  useEffect(() => {
    window.addEventListener("resize", rest);
    return () => {
      window.removeEventListener("resize", rest);
      cancelAnimationFrame(drag.current.frame);
    };
  }, []);

  const pointer = {
    onPointerDown(event: PointerEvent<HTMLInputElement>) {
      props.onPointerDown?.(event);
      if (!event.isPrimary || typeof matchMedia !== "function" || matchMedia("(prefers-reduced-motion: reduce)").matches) return;
      const d = drag.current;
      Object.assign(d, { active: true, x: event.clientX, t: event.timeStamp, velocity: 0, last: performance.now() });
      lens.current?.setAttribute("data-dragging", "");
      // Keep the moves and the release even when the pointer leaves the track.
      event.currentTarget.setPointerCapture?.(event.pointerId);
      if (!d.frame) d.frame = requestAnimationFrame(tick);
    },
    onPointerMove(event: PointerEvent<HTMLInputElement>) {
      props.onPointerMove?.(event);
      const d = drag.current;
      if (!d.active || event.timeStamp <= d.t) return;
      const instant = (event.clientX - d.x) / (event.timeStamp - d.t);
      d.velocity = d.velocity * 0.5 + instant * 0.5;
      d.x = event.clientX;
      d.t = event.timeStamp;
    },
    onPointerUp(event: PointerEvent<HTMLInputElement>) {
      props.onPointerUp?.(event);
      stop();
    },
    onPointerCancel(event: PointerEvent<HTMLInputElement>) {
      props.onPointerCancel?.(event);
      stop();
    },
    onLostPointerCapture(event: PointerEvent<HTMLInputElement>) {
      props.onLostPointerCapture?.(event);
      stop();
    },
  };

  const output = showValue ? (
    <output className="forge-ui-slider-value" htmlFor={ids.fieldId}>
      {typeof showValue === "function" ? showValue(shown) : shown}
    </output>
  ) : null;
  return (
    <Field ids={ids} label={label} description={description} error={error}>
      <div className="forge-ui-slider-row" data-solid={solid || undefined}>
        <div className="forge-ui-slider-track" style={{ "--forge-ui-slider-ratio": valueRatio(shown, min, max) } as CSSProperties}>
          <input {...props} {...pointer} type="range" id={ids.fieldId} className={`forge-ui-slider ${className}`}
            aria-describedby={ids.describedBy}
            onChange={(event) => {
              setCurrent(snap(event.currentTarget.valueAsNumber));
              onChange?.(event);
            }} />
          <span ref={lens} className="forge-ui-slider-lens" aria-hidden="true" />
        </div>
        {output}
      </div>
    </Field>
  );
}
