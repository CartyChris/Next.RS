// Build variant: Babylon.js (WebGL2) + Canvas2D fallback, dependency-free simulation.
// Build from this folder: forge build --target single-html --offline
import { mountCourse } from "../../../app/_course/shell.js";
import { createBabylonRenderer } from "./render-babylon.js";
import { createIsoRenderer } from "../../../app/_course/render-iso.js";

export const meta = { title: "Beacon Course (Babylon.js)", description: "Light three beacons, then reach the gate. Babylon.js renderer." };

export function mount(el) {
  return mountCourse(el, { renderers: { babylon: createBabylonRenderer, canvas2d: createIsoRenderer } });
}
