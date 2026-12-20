// Wraps forge:game's loop(): a hidden tab pauses the game and stops the loop;
// start() always begins a fresh loop, so wall time spent paused or hidden is never
// simulated. Becoming visible again does not auto-resume (the pause overlay waits).
export function createRunner({ loop, doc = globalThis.document, step = 1 / 120, update, render, onHidden }) {
  let stop = null, disposed = false;
  const halt = () => { stop?.(); stop = null; };
  const onVisibility = () => {
    if (!doc.hidden || !stop) return;
    halt();
    onHidden?.();
  };
  doc.addEventListener("visibilitychange", onVisibility);
  return {
    get running() { return stop !== null; },
    start() {
      if (disposed || stop || doc.hidden) return;
      stop = loop({ step, update, render });
    },
    stop: halt,
    dispose() {
      if (disposed) return;
      disposed = true;
      halt();
      doc.removeEventListener("visibilitychange", onVisibility);
    },
  };
}
