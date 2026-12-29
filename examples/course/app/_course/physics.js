// Physics interface, shared by every simulation the course can run:
//   { kind, dt, create(scene, from?) -> state, step(state, input, dt, scene) -> state, dispose() }
// `create` starts a run (or restores one from a saved state); `step` advances one
// fixed step and returns the next state (same shape as sim.js, plus optional
// `bodies`). The default is the dependency-free pure sim; variants/rapier/app/physics-rapier.js is the
// optional Rapier backend, shipped only in the `rapier` build variant.
import { createSim, step } from "./sim.js";

export function createSimplePhysics({ dt = 1 / 120 } = {}) {
  return {
    kind: "simple", dt,
    create: (scene, from) => from ?? createSim(scene),
    step,
    dispose() {},
  };
}
