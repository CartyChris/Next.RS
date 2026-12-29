// What the engine picker offers: only the renderers this build was made with.
export const ENGINE_LABELS = {
  three: "three.js (WebGPU / WebGL2)",
  babylon: "Babylon.js (WebGL2)",
  canvas2d: "Canvas2D isometric",
};

export const rendererOptions = (factories) =>
  Object.keys(factories).map((value) => ({ value, label: ENGINE_LABELS[value] ?? value }));

/** The saved choice when this build has it, else the build's first renderer. */
export const initialRenderer = (saved, available) => (available.includes(saved) ? saved : available[0]);
