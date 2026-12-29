// One interface for every renderer:
//   { backend, fallbackReason, mount(canvas, scene), render(state, camera, alpha), resize(w, h, dpr), dispose(),
//     pick(x, y) -> beacon id | null, highlight(id | null) }   (pick.js has the shared math)
// The host owns canvases (a canvas that held a WebGL/WebGPU context cannot become
// 2D), disposes the previous renderer on every switch and falls back to Canvas2D
// when three.js cannot start. The camera is passed in per frame and never owned.
export function createRendererHost({ stage, makeCanvas, factories, onChange }) {
  let current = null, generation = 0, size = null, disposed = false, highlighted = null;

  const tearDown = (entry) => {
    try { entry.renderer.dispose(); } finally { entry.canvas.remove(); }
  };

  const attempt = async (kind, scene) => {
    const canvas = makeCanvas();
    stage.append(canvas);
    const renderer = factories[kind]();
    try {
      await renderer.mount(canvas, scene);
    } catch (cause) {
      try { renderer.dispose(); } catch { /* best effort after a failed mount */ }
      (renderer.canvas ?? canvas).remove();
      throw cause;
    }
    return { kind, renderer, canvas: renderer.canvas ?? canvas };
  };

  const describe = () => (current
    ? { kind: current.kind, backend: current.renderer.backend, fallbackReason: current.fallbackReason ?? current.renderer.fallbackReason ?? null }
    : null);

  return {
    get active() { return describe(); },
    async use(kind, scene) {
      if (disposed) throw new Error("renderer host is disposed");
      if (!Object.hasOwn(factories, kind)) throw new RangeError(`unknown renderer "${kind}"`);
      const gen = ++generation;
      let next, fallbackReason = null;
      try {
        next = await attempt(kind, scene);
      } catch (cause) {
        if (kind === "canvas2d" || gen !== generation) throw cause;
        fallbackReason = `${kind} renderer failed: ${cause instanceof Error ? cause.message : String(cause)}`;
        next = await attempt("canvas2d", scene);
      }
      if (gen !== generation || disposed) { tearDown(next); return describe(); }
      next.fallbackReason = fallbackReason;
      const previous = current;
      current = next;
      if (previous) tearDown(previous);
      if (size) current.renderer.resize(...size);
      current.renderer.highlight?.(highlighted);
      const active = describe();
      onChange?.(active);
      return active;
    },
    render(state, camera, alpha) { current?.renderer.render(state, camera, alpha); },
    /** Beacon id under a canvas pixel of the live renderer, or null. */
    pick(x, y) { return current?.renderer.pick?.(x, y) ?? null; },
    /** Highlight one beacon (null clears); kept across renderer switches. */
    highlight(id) { highlighted = id; current?.renderer.highlight?.(id); },
    resize(width, height, dpr) { size = [width, height, dpr]; current?.renderer.resize(width, height, dpr); },
    dispose() {
      if (disposed) return;
      disposed = true; generation++;
      if (current) tearDown(current);
      current = null;
    },
  };
}
