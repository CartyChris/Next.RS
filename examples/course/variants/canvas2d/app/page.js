// Build variant: Canvas2D isometric only (no WebGL, no three.js), dependency-free simulation.
// Build from this folder: forge build --target single-html --offline
import { mountCourse } from "../../../app/_course/shell.js";
import { createIsoRenderer } from "../../../app/_course/render-iso.js";

export const meta = { title: "Beacon Course (Canvas2D)", description: "Light three beacons, then reach the gate. Canvas2D renderer, no WebGL." };

export function mount(el) {
  return mountCourse(el, { renderers: { canvas2d: createIsoRenderer } });
}
