// Build variant: three.js + Canvas2D renderers with Rapier physics (a pushable crate
// in front of the spawn). Build from this folder: forge build --target single-html --offline
import RAPIER from "@dimforge/rapier3d-compat";
import { mountCourse } from "../../../app/_course/shell.js";
import { createRapierPhysics } from "./physics-rapier.js";
import { createIsoRenderer } from "../../../app/_course/render-iso.js";
import { createThreeRenderer } from "../../../app/_course/render-three.js";

export const meta = { title: "Beacon Course (Rapier physics)", description: "Light three beacons, then reach the gate. Rapier physics with a pushable crate." };

const crates = (scene) => [{ id: "crate-1", position: [scene.spawn[0] + 1.6, 0.4, scene.spawn[2] - 1.6], size: [0.8, 0.8, 0.8] }];

export function mount(el) {
  return mountCourse(el, {
    renderers: {
      three: () => createThreeRenderer({ prefer: new URLSearchParams(location.search).get("renderer") === "webgl" ? "webgl" : "auto" }),
      canvas2d: createIsoRenderer,
    },
    physics: async () => { await RAPIER.init(); return createRapierPhysics(RAPIER, { crates }); },
  });
}
