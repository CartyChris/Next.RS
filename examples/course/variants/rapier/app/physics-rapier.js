// Optional Rapier physics behind the physics interface in physics.js. The caller
// passes the initialised Rapier module (so node tests and the `rapier` build share
// this file and the default build never imports Rapier).
//
// Fixed 1/60 s steps, zero gravity, everything on the XZ plane (Y translation and
// all rotations locked). The player is a dynamic ball whose velocity follows the
// same acceleration model as sim.js; walls and the arena bounds are fixed cuboids;
// beacons are sensors; crates are dynamic boxes the player can push. Collision
// layers keep crates out of the beacon sensors. A fresh world per create() and a
// fixed step make replays bit-identical on the same machine.
import { colliderBox } from "../../../app/_course/scene.js";
import { PLAYER_RADIUS, PICKUP_RADIUS, SIM_VERSION, accelerate, exitState } from "../../../app/_course/sim.js";

export const RAPIER_DT = 1 / 60;
export const LAYERS = { player: 1, wall: 2, beacon: 4, crate: 8 };
/** Rapier interaction groups: membership in the high 16 bits, filter in the low 16. */
export const groups = (member, filter) => ((member << 16) | filter) >>> 0;
const WALL_HALF_HEIGHT = 2;
const finite = (v) => typeof v === "number" && Number.isFinite(v);

/** `crates`: [{id, position, size}] or a function of the scene returning them. */
export function createRapierPhysics(RAPIER, { crates = [] } = {}) {
  let world = null, player = null, sensors = [], boxes = [];

  const free = () => { world?.free(); world = null; player = null; sensors = []; boxes = []; };
  const fixedBox = (x0, z0, x1, z1) => {
    const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation((x0 + x1) / 2, 0, (z0 + z1) / 2));
    world.createCollider(RAPIER.ColliderDesc.cuboid((x1 - x0) / 2, WALL_HALF_HEIGHT, (z1 - z0) / 2)
      .setCollisionGroups(groups(LAYERS.wall, LAYERS.player | LAYERS.crate)).setFriction(0), body);
  };
  const plane = (desc) => desc.enabledTranslations(true, false, true).lockRotations();

  const snapshot = (base, collected, extra) => {
    const t = player.translation(), v = player.linvel();
    const p = { x: t.x, z: t.z, px: base.player.x, pz: base.player.z, vx: v.x, vz: v.z };
    const bodies = boxes.map(({ id, body, size }) => {
      const b = body.translation();
      return { id, x: b.x, z: b.z, size: [...size] };
    });
    return { ...base, ...extra, collected, player: p, bodies };
  };

  return {
    kind: "rapier", dt: RAPIER_DT,
    create(scene, from) {
      free();
      world = new RAPIER.World({ x: 0, y: 0, z: 0 });
      world.timestep = RAPIER_DT;
      for (const node of scene.nodes) if (node.collider) fixedBox(...colliderBox(node));
      const { min, max } = scene.bounds;
      fixedBox(min[0] - 1, min[2] - 1, min[0], max[2] + 1); fixedBox(max[0], min[2] - 1, max[0] + 1, max[2] + 1);
      fixedBox(min[0], min[2] - 1, max[0], min[2]); fixedBox(min[0], max[2], max[0], max[2] + 1);
      for (const beacon of scene.beacons) {
        const body = world.createRigidBody(RAPIER.RigidBodyDesc.fixed().setTranslation(beacon.position[0], 0, beacon.position[2]));
        // Sensor radius + player radius = PICKUP_RADIUS: the same rule as sim.js.
        const collider = world.createCollider(RAPIER.ColliderDesc.ball(PICKUP_RADIUS - PLAYER_RADIUS).setSensor(true)
          .setCollisionGroups(groups(LAYERS.beacon, LAYERS.player)), body);
        sensors.push({ id: beacon.id, collider });
      }
      const start = from ?? {
        v: SIM_VERSION, tick: 0, time: 0, paused: false, won: false, exitOpen: false, collected: [],
        player: { x: scene.spawn[0], z: scene.spawn[2], px: scene.spawn[0], pz: scene.spawn[2], vx: 0, vz: 0 },
      };
      const sp = start.player;
      player = world.createRigidBody(plane(RAPIER.RigidBodyDesc.dynamic()).setTranslation(sp.x, 0, sp.z).setLinvel(sp.vx, 0, sp.vz));
      world.createCollider(RAPIER.ColliderDesc.ball(PLAYER_RADIUS).setFriction(0)
        .setCollisionGroups(groups(LAYERS.player, LAYERS.wall | LAYERS.beacon | LAYERS.crate)), player);
      const saved = new Map((Array.isArray(start.bodies) ? start.bodies : []).filter((b) => finite(b?.x) && finite(b?.z)).map((b) => [b.id, b]));
      for (const crate of typeof crates === "function" ? crates(scene) : crates) {
        const at = saved.get(crate.id) ?? { x: crate.position[0], z: crate.position[2] };
        const body = world.createRigidBody(plane(RAPIER.RigidBodyDesc.dynamic()).setTranslation(at.x, 0, at.z).setLinearDamping(4));
        world.createCollider(RAPIER.ColliderDesc.cuboid(crate.size[0] / 2, crate.size[1] / 2, crate.size[2] / 2).setDensity(0.5).setFriction(0)
          .setCollisionGroups(groups(LAYERS.crate, LAYERS.player | LAYERS.wall | LAYERS.crate)), body);
        boxes.push({ id: crate.id, body, size: crate.size });
      }
      return snapshot(start, start.collected, {});
    },
    step(state, input, dt, scene) {
      if (!Number.isFinite(dt) || dt <= 0 || dt > 0.25) throw new RangeError("dt must be in (0, 0.25]");
      if (!world) throw new Error("create() a run before stepping it");
      if (state.paused) return state;
      if (state.won) return { ...state, player: { ...state.player, px: state.player.x, pz: state.player.z, vx: 0, vz: 0 } };
      const v = player.linvel(), wish = { vx: v.x, vz: v.z };
      accelerate(wish, input, dt);
      player.setLinvel({ x: wish.vx, y: 0, z: wish.vz }, true);
      world.timestep = dt;
      world.step();
      let collected = state.collected;
      for (const { id, collider } of sensors) {
        if (!collected.includes(id) && world.intersectionPair(collider, player.collider(0))) collected = [...collected, id];
      }
      const next = snapshot(state, collected, { tick: state.tick + 1, time: state.time + dt });
      const { exitOpen, won } = exitState(collected, next.player, scene);
      if (won) { player.setLinvel({ x: 0, y: 0, z: 0 }, true); next.player.vx = 0; next.player.vz = 0; }
      return { ...next, exitOpen, won };
    },
    dispose: free,
  };
}
