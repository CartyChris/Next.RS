// Beacon Course, default build: three.js (WebGPU / WebGL2) + Canvas2D and the
// dependency-free simulation. Client-only (no `render` export). Gameplay modules
// under app/_course are engine-independent and tested with `node --test`; the
// shell (app/_course/shell.js) is the browser UI around them. Other engines ship
// as separate build variants under variants/ (docs/GAME.md, "Build variants").
import { mountCourse } from "./_course/shell.js";
import { createIsoRenderer } from "./_course/render-iso.js";
import { createThreeRenderer } from "./_course/render-three.js";

export const meta = { title: "Beacon Course", description: "Light three beacons, then reach the gate. Keyboard, touch or gamepad." };

export function mount(el) {
  return mountCourse(el, {
    renderers: {
      three: () => createThreeRenderer({ prefer: new URLSearchParams(location.search).get("renderer") === "webgl" ? "webgl" : "auto" }),
      canvas2d: createIsoRenderer,
    },
  });
}
