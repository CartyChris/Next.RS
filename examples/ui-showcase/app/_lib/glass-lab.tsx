// The gallery's glass section: the lens controls and MaterialPreview under the rust-glass look,
// and a HUD settings overlay over a small Canvas2D scene that pauses while settings are open.
import {
  ActionFan, Badge, Button, Grid, Hud, HudSlot, Icon, IconButton, MaterialPreview, SegmentedControl, Slider, Stack, Switch,
  Tabs, Text, Theme, toast,
} from "forge:ui";
import { useEffect, useRef, useState } from "react";
import { createClock, pauseClock, resumeClock, tickClock } from "./scene-clock";

const trails = { off: 1, short: 0.35, long: 0.12 } as const;
type Trail = keyof typeof trails;
const isTrail = (value: string): value is Trail => value in trails;

interface Pulse {
  x: number;
  y: number;
  born: number;
}

function Scene({ solid }: { solid: boolean }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const [open, setOpen] = useState(false);
  const [speed, setSpeed] = useState(1);
  const [trail, setTrail] = useState<Trail>("short");
  const [taps, setTaps] = useState(0);
  const [inView, setInView] = useState(false);
  const [reducedMotion, setReducedMotion] = useState(false);
  const clock = useRef(createClock());
  const pulses = useRef<Pulse[]>([]);
  const settings = useRef({ speed, trail });
  settings.current = { speed, trail };
  const running = !open && inView && !reducedMotion;

  useEffect(() => {
    const query = matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReducedMotion(query.matches);
    update();
    query.addEventListener("change", update);
    const el = canvas.current;
    if (!el) return () => query.removeEventListener("change", update);
    const seen = new IntersectionObserver(([entry]) => setInView(entry.isIntersecting));
    seen.observe(el);
    const fit = new ResizeObserver(() => {
      const ratio = Math.min(2, devicePixelRatio || 1);
      el.width = Math.round(el.clientWidth * ratio);
      el.height = Math.round(el.clientHeight * ratio);
      draw(el, clock.current.time, 1);
    });
    fit.observe(el);
    return () => {
      query.removeEventListener("change", update);
      seen.disconnect();
      fit.disconnect();
    };
  }, []);

  useEffect(() => {
    clock.current = running ? resumeClock(clock.current) : pauseClock(clock.current);
    if (!running) return;
    let frame = requestAnimationFrame(function loop(now) {
      const next = tickClock(clock.current, now);
      clock.current = next.clock;
      if (canvas.current) draw(canvas.current, clock.current.time, trails[settings.current.trail]);
      frame = requestAnimationFrame(loop);
    });
    return () => cancelAnimationFrame(frame);
  }, [running]);

  useEffect(() => {
    if (!open) return;
    panel.current?.querySelector<HTMLElement>("input, button")?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      close();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [open]);

  function close() {
    setOpen(false);
    opener.current?.focus();
  }

  function draw(el: HTMLCanvasElement, time: number, fade: number) {
    const ctx = el.getContext("2d");
    if (!ctx) return;
    const { width: w, height: h } = el;
    const t = (time / 1000) * settings.current.speed;
    ctx.fillStyle = `rgb(22 16 34 / ${fade})`;
    ctx.fillRect(0, 0, w, h);
    for (let i = 0; i < 7; i++) {
      const angle = t * (0.4 + i * 0.13) + i;
      const radius = Math.min(w, h) * (0.12 + i * 0.05);
      ctx.beginPath();
      ctx.fillStyle = i % 2 ? "rgb(255 154 77)" : "rgb(255 214 170)";
      ctx.arc(w / 2 + Math.cos(angle) * radius * 1.6, h / 2 + Math.sin(angle) * radius, (4 + i) * (w / 600 + 0.5), 0, Math.PI * 2);
      ctx.fill();
    }
    pulses.current = pulses.current.filter((pulse) => time - pulse.born < 900);
    for (const pulse of pulses.current) {
      const age = (time - pulse.born) / 900;
      ctx.beginPath();
      ctx.strokeStyle = `rgb(255 154 77 / ${1 - age})`;
      ctx.lineWidth = 2;
      ctx.arc(pulse.x * w, pulse.y * h, age * Math.min(w, h) * 0.3, 0, Math.PI * 2);
      ctx.stroke();
    }
  }

  return (
    <div className="relay-scene">
      <canvas ref={canvas} className="relay-scene-canvas" aria-label="Orbiting embers. Click to send a pulse." role="img"
        onPointerDown={(event) => {
          if (open) return;
          const box = event.currentTarget.getBoundingClientRect();
          pulses.current.push({ x: (event.clientX - box.left) / box.width, y: (event.clientY - box.top) / box.height,
            born: clock.current.time });
          setTaps((count) => count + 1);
          if (!running) draw(event.currentTarget, clock.current.time, 1);
        }} />
      {open && <div className="relay-scene-scrim" data-testid="scene-scrim" />}
      <Hud>
        <HudSlot position="top-left" panel>
          <Text size="sm"><Badge tone={running ? "success" : "neutral"} dot>{running ? "Running" : "Paused"}</Badge> · {taps} pulses</Text>
        </HudSlot>
        <HudSlot position="top-right" interactive>
          <IconButton ref={opener} label="Scene settings" aria-expanded={open} onClick={() => (open ? close() : setOpen(true))}>
            <Icon name="settings" />
          </IconButton>
        </HudSlot>
        {open && (
          <HudSlot position="center" interactive panel>
            <div ref={panel} role="group" aria-label="Scene settings" className="relay-scene-settings">
              <Stack gap="sm">
                <Slider label="Orbit speed" min={0.2} max={2} step={0.1} value={speed} solid={solid} showValue={(value) => `${value}×`}
                  onChange={(event) => setSpeed(event.currentTarget.valueAsNumber)} />
                <SegmentedControl name="scene-trail" label="Trail" value={trail} solid={solid}
                  onValueChange={(value) => { if (isTrail(value)) setTrail(value); }}
                  options={[{ value: "off", label: "Off" }, { value: "short", label: "Short" }, { value: "long", label: "Long" }]} />
                <Button onClick={close}>Resume</Button>
              </Stack>
            </div>
          </HudSlot>
        )}
      </Hud>
    </div>
  );
}

export function GlassLab() {
  const [solid, setSolid] = useState(false);
  const [tab, setTab] = useState("overview");
  const [tint, setTint] = useState(0.4);
  return (
    <Theme preset="rust-glass" theme="inherit" className="relay-glass" id="glass-lab" tokens={{ "glass-tint": String(tint) }}>
      <Stack>
        <Switch label="Solid controls" description="Opaque lenses and panels, as with reduced transparency." checked={solid}
          onChange={(event) => setSolid(event.currentTarget.checked)} />
        <Tabs label="Glass tabs" value={tab} onValueChange={setTab} solid={solid} items={[
          { value: "overview", label: "Overview", content: <Text size="sm">Press a tab and drag: the lens previews, release picks.</Text> },
          { value: "metrics", label: "Metrics", content: <Text size="sm">Escape while dragging keeps the current tab.</Text> },
          { value: "archive", label: "Archive", disabled: true, content: null },
          { value: "logs", label: "Logs", content: <Text size="sm">Arrow keys, Home and End still move between tabs.</Text> },
        ]} />
        <SegmentedControl name="glass-layout" label="Layout" defaultValue="list" solid={solid} options={[
          { value: "list", label: "List" }, { value: "grid", label: "Grid" }, { value: "board", label: "Board", disabled: true },
          { value: "map", label: "Map" },
        ]} />
        <Slider label="Backdrop tint" description="Fractional steps; 0 and 1 are exact." min={0} max={1} step={0.1} value={tint}
          showValue solid={solid} onChange={(event) => setTint(event.currentTarget.valueAsNumber)} />
        <Grid columns={4}>
          <MaterialPreview label="Clear glass" material="clear" solid={solid} defaultPosition={20} />
          <MaterialPreview label="Frosted glass" material="frosted" solid={solid} defaultPosition={40} />
          <MaterialPreview label="Tinted glass" material="tinted" solid={solid} defaultPosition={60} />
          <MaterialPreview label="Solid panel" material="solid" defaultPosition={80} />
        </Grid>
        <ActionFan label="Glass actions" direction="up" align="start" actions={[
          { id: "blur", label: "More blur", icon: <Icon name="plus" />, onSelect: () => toast("More blur") },
          { id: "tint", label: "Tint", icon: <Icon name="star" />, onSelect: () => toast("Tinted") },
        ]} />
        <Scene solid={solid} />
      </Stack>
    </Theme>
  );
}
