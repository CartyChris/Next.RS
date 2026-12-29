// Beacon Course shell: HUD, orbit camera, input, overlay and autosave around a set
// of renderers and one physics backend. Every build variant's page calls
// mountCourse() with only the engines it ships (see docs/GAME.md, "Build variants").
import { loop, input, fit, joystick, gamepad, adaptiveQuality } from "forge:game";
import { store } from "forge:store";
import { generateCourse } from "./course.js";
import { setPaused } from "./sim.js";
import { createSimplePhysics } from "./physics.js";
import { createCamera, orbit, zoom, follow, createGestures } from "./camera.js";
import { createRendererHost } from "./renderers.js";
import { rendererOptions, initialRenderer } from "./engines.js";
import { createRunner } from "./runner.js";
import { makeSave, readSave, writeSave, clearSave } from "./save.js";
import "../course.css";

const AUTOSAVE_SECONDS = 5;
const BEST_KEY = "beacon-course:best";
const LABELS = { webgpu: "WebGPU", webgl: "WebGL2", canvas2d: "Canvas2D" };

/** Mounts the game. `renderers` maps kind -> factory (include canvas2d: it is the
 * fallback); `physics` returns (or resolves to) a physics backend (physics.js). */
export function mountCourse(el, { renderers, physics = () => createSimplePhysics() }) {
  let cleanup = null, gone = false;
  Promise.resolve().then(physics).then((backend) => {
    if (gone) backend.dispose();
    else cleanup = start(el, renderers, backend);
  }).catch((cause) => {
    if (!gone) el.textContent = `Beacon Course could not start: ${cause instanceof Error ? cause.message : String(cause)}`;
  });
  return () => { gone = true; cleanup?.(); };
}

function start(el, factories, physics) {
  el.innerHTML = `
    <div class="course">
      <div class="stage" aria-label="Beacon Course arena"></div>
      <header class="hud" aria-live="polite">
        <span class="chip"><i class="dot"></i>Beacons <b data-beacons>0/3</b></span>
        <span class="chip">Time <b data-time>0.0</b>s</span>
        <span class="chip backend" data-backend title="">…</span>
        <button type="button" class="chip pause" data-pause aria-keyshortcuts="Escape P">Pause</button>
      </header>
      <p class="toast" data-toast role="status" hidden></p>
      <div class="touch" role="group" aria-label="Touch controls">
        <div class="stick" data-stick role="group" aria-label="Movement joystick" tabindex="0"><span class="thumb" aria-hidden="true"></span></div>
      </div>
      <div class="overlay" data-overlay>
        <section class="panel" role="dialog" aria-modal="true" aria-labelledby="course-title">
          <h1 id="course-title" data-title>Beacon Course</h1>
          <p data-text>Light all three beacons, then reach the gate.</p>
          <div class="actions" data-actions></div>
          <label class="field">Renderer
            <select data-renderer></select>
          </label>
          <p class="help">WASD / arrows / stick to move · drag, Q / E or right stick to orbit · wheel or pinch to zoom · Esc / P to pause</p>
        </section>
      </div>
    </div>`;
  const $ = (name) => el.querySelector(`[data-${name}]`);
  const stage = el.querySelector(".stage"), overlay = $("overlay"), stickEl = $("stick"), thumb = stickEl.querySelector(".thumb");
  const hud = { beacons: $("beacons"), time: $("time"), backend: $("backend"), toast: $("toast") };
  const rendererSelect = $("renderer");
  // Only the engines this build was made with.
  rendererSelect.replaceChildren(...rendererOptions(factories).map(({ value, label }) => Object.assign(document.createElement("option"), { value, textContent: label })));
  const available = Object.keys(factories);

  const game = { seed: 0, scene: null, sim: null, camera: null, renderer: available[0], lastSave: 0, mode: "start" };
  const newRun = (seed) => {
    game.seed = seed;
    game.scene = generateCourse(seed);
    game.sim = setPaused(physics.create(game.scene), true);
    game.camera = createCamera(game.scene.camera);
    game.lastSave = 0;
  };

  let toastTimer = 0;
  const toast = (message) => {
    hud.toast.textContent = message; hud.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { hud.toast.hidden = true; }, 5000);
  };

  // Renderers: the host owns canvases; the camera stays in `game`.
  const host = createRendererHost({
    stage,
    makeCanvas: () => Object.assign(document.createElement("canvas"), { className: "view" }),
    factories,
    onChange(active) {
      hud.backend.textContent = LABELS[active.backend] ?? active.backend;
      hud.backend.title = active.fallbackReason ?? "";
      if (active.fallbackReason) toast(active.fallbackReason);
    },
  });
  const useRenderer = async (kind) => {
    game.renderer = kind;
    rendererSelect.value = kind;
    try {
      const active = await host.use(kind, game.scene);
      if (active) { game.renderer = active.kind; rendererSelect.value = active.kind; }
    } catch (cause) {
      toast(`No renderer could start: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
    host.render(game.sim, game.camera, 1);
  };

  // Gameplay input. UI keys (Esc/P) are handled separately, and every gameplay
  // source is reset when the overlay closes so nothing held under it leaks through.
  const keys = input();
  const pad = gamepad();
  const stick = joystick(stickEl, {
    onChange({ x, y, active }) {
      const travel = Math.max(0, (stickEl.clientWidth - thumb.clientWidth) / 2 - 6);
      thumb.style.transform = `translate(${x * travel}px, ${y * travel}px)`;
      stickEl.dataset.active = String(active);
    },
  });
  const gestures = createGestures(() => game.camera);
  const resetInput = () => { keys.reset(); stick.reset(); gestures.reset(); };

  let shown = { beacons: "", time: "" }, lastFrame = 0, padPause = false;
  const drawHud = () => {
    const beacons = `${game.sim.collected.length}/${game.scene.beacons.length}`;
    const time = game.sim.time.toFixed(1);
    if (beacons !== shown.beacons) { hud.beacons.textContent = shown.beacons = beacons; el.querySelector(".course").dataset.open = String(game.sim.exitOpen); }
    if (time !== shown.time) hud.time.textContent = shown.time = time;
  };

  const save = () => {
    if (!game.sim || game.sim.won || game.sim.tick === 0) return;
    writeSave(store, makeSave({ seed: game.seed, sim: setPaused(game.sim, true), camera: game.camera, renderer: game.renderer }));
    game.lastSave = game.sim.time;
  };

  const runner = createRunner({
    loop, step: physics.dt,
    update(dt) {
      pad.poll();
      if (pad.down(9) && !padPause) { padPause = true; pause(); return; }
      padPause = pad.down(9);
      const right = keys.axis("KeyA", "KeyD") || keys.axis("ArrowLeft", "ArrowRight") || stick.x || pad.x;
      const forward = keys.axis("KeyS", "KeyW") || keys.axis("ArrowDown", "ArrowUp") || -stick.y || -pad.y;
      orbit(game.camera, (keys.axis("KeyE", "KeyQ") * 1.8 - pad.axis(2) * 2.2) * dt, pad.axis(3) * 1.4 * dt);
      game.sim = physics.step(game.sim, { right, forward, yaw: game.camera.yaw }, dt, game.scene);
      follow(game.camera, game.sim.player.x, game.sim.player.z, dt);
      keys.endFrame();
      if (game.sim.won) { win(); return; }
      if (game.sim.time - game.lastSave >= AUTOSAVE_SECONDS) save();
    },
    render(alpha) {
      const now = performance.now();
      if (lastFrame) quality.sample(now - lastFrame);
      lastFrame = now;
      host.render(game.sim, game.camera, alpha);
      drawHud();
    },
    onHidden: () => pause(),
  });

  const quality = adaptiveQuality({ maxDpr: 2, onChange: () => stopFit.refresh() });
  const stopFit = fit(stage, (w, h, dpr) => {
    host.resize(w, h, dpr);
    if (!runner.running && game.sim) host.render(game.sim, game.camera, 1);
  }, { maxDpr: () => quality.dpr });

  // Overlay (start, pause, win). While it is open the loop is stopped.
  const showOverlay = (mode, title, text, actions) => {
    game.mode = mode;
    $("title").textContent = title;
    $("text").textContent = text;
    const box = $("actions");
    box.replaceChildren(...actions.map(([label, run], i) => {
      const b = Object.assign(document.createElement("button"), { type: "button", textContent: label, className: i === 0 ? "primary" : "" });
      b.addEventListener("click", run);
      return b;
    }));
    overlay.hidden = false;
    box.firstElementChild?.focus();
  };
  const play = () => {
    overlay.hidden = true;
    game.mode = "play";
    game.sim = setPaused(game.sim, false);
    resetInput();
    lastFrame = 0;
    runner.start();
  };
  const restart = (seed) => { newRun(seed); clearSave(store); host.use(game.renderer, game.scene).then(() => { drawHud(); play(); }); };
  const nextSeed = () => 1 + Math.floor(Math.random() * 0x7fffffff);
  function pause() {
    if (game.mode !== "play") return;
    runner.stop();
    game.sim = setPaused(game.sim, true);
    save();
    host.render(game.sim, game.camera, 1);
    showOverlay("pause", "Paused", `Beacons ${game.sim.collected.length}/3 · ${game.sim.time.toFixed(1)}s. Progress saved.`, [
      ["Resume", play], ["Retry", () => restart(game.seed)], ["New variant", () => restart(nextSeed())],
    ]);
  }
  function win() {
    runner.stop();
    clearSave(store);
    const raw = store.get(BEST_KEY, {});
    const best = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? raw : {};
    const key = String(game.seed), previous = Number.isFinite(best[key]) ? best[key] : Infinity;
    if (game.sim.time < previous) store.set(BEST_KEY, { ...best, [key]: game.sim.time });
    game.mode = "won";
    drawHud();
    host.render(game.sim, game.camera, 1);
    showOverlay("won", "Course complete", `${game.sim.time.toFixed(2)}s${game.sim.time < previous ? " · new best!" : ` · best ${previous.toFixed(2)}s`}`, [
      ["Retry", () => restart(game.seed)], ["New variant", () => restart(nextSeed())], ["Hand-designed course", () => restart(0)],
    ]);
  }

  const onKey = (event) => {
    if (event.code !== "Escape" && event.code !== "KeyP") return;
    if (game.mode === "play") { event.preventDefault(); pause(); }
    else if (game.mode === "pause") { event.preventDefault(); play(); }
  };
  const blocked = () => game.mode !== "play";
  // A click (press and release without dragging) picks a beacon through the shared pick interface.
  let press = null;
  const onDown = (event) => {
    if (event.target !== stage && !stage.contains(event.target)) return;
    press = { id: event.pointerId, x: event.clientX, y: event.clientY };
    if (blocked()) return;
    gestures.down(event.pointerId, event.clientX, event.clientY);
    stage.setPointerCapture?.(event.pointerId);
  };
  const onMove = (event) => { if (!blocked()) gestures.move(event.pointerId, event.clientX, event.clientY); };
  const onUp = (event) => {
    gestures.up(event.pointerId);
    if (!press || press.id !== event.pointerId || Math.hypot(event.clientX - press.x, event.clientY - press.y) > 5) { press = null; return; }
    press = null;
    const box = stage.getBoundingClientRect();
    const id = host.pick(event.clientX - box.left, event.clientY - box.top);
    host.highlight(id);
    if (id) { console.info(`[beacon-course] picked ${id}`); toast(`Beacon ${id}`); }
    if (!runner.running && game.sim) host.render(game.sim, game.camera, 1);
  };
  const onWheel = (event) => { if (blocked()) return; event.preventDefault(); zoom(game.camera, Math.exp(event.deltaY * 0.0015)); };
  const onPageHide = () => { if (game.mode === "play") { game.sim = setPaused(game.sim, true); save(); } };
  const onSelect = () => useRenderer(rendererSelect.value);
  const pauseButton = $("pause");
  const onPauseClick = () => pause();
  const off = [
    [window, "keydown", onKey], [stage, "pointerdown", onDown], [stage, "pointermove", onMove], [stage, "pointerup", onUp],
    [stage, "pointercancel", onUp], [stage, "wheel", onWheel, { passive: false }], [window, "pagehide", onPageHide],
    [rendererSelect, "change", onSelect], [pauseButton, "click", onPauseClick],
  ].map(([target, type, fn, options]) => { target.addEventListener(type, fn, options); return () => target.removeEventListener(type, fn, options); });

  // Start: offer the saved run when there is one.
  const saved = readSave(store);
  if (saved.status === "ok") {
    newRun(saved.save.seed);
    game.renderer = initialRenderer(saved.save.renderer, available);
  } else {
    newRun(0);
    if (saved.status !== "none") toast(saved.message);
  }
  useRenderer(game.renderer).then(drawHud);
  const startActions = [["Play the course", () => restart(0)], ["Random variant", () => restart(nextSeed())]];
  if (saved.status === "ok") {
    startActions.unshift(["Resume save", () => {
      game.sim = physics.create(game.scene, saved.save.sim);
      game.camera = createCamera(saved.save.camera);
      game.lastSave = game.sim.time;
      drawHud();
      play();
    }]);
  }
  showOverlay("start", "Beacon Course", saved.status === "ok"
    ? `Saved run: beacons ${saved.save.sim.collected.length}/3 at ${saved.save.sim.time.toFixed(1)}s.`
    : "Light all three beacons, then reach the gate.", startActions);

  return () => {
    onPageHide();
    runner.dispose();
    off.forEach((remove) => remove());
    clearTimeout(toastTimer);
    stopFit(); quality.dispose(); keys.dispose(); pad.dispose(); stick.dispose();
    host.dispose();
    physics.dispose();
  };
}
