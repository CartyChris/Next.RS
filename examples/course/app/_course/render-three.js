// three.js renderer: WebGPU first, WebGL2 fallback, through forge:game's
// createRenderer. Hemisphere + directional light with soft shadows, fog and
// emissive pulsing beacons. Browser-only (not exercised by node tests).
import * as THREE from "three/webgpu";
import { createRenderer } from "forge:game";
import { colliderBox } from "./scene.js";
import { PLAYER_RADIUS } from "./sim.js";
import { cameraPosition } from "./camera.js";

function backendOf(renderer) {
  return "isWebGPUBackend" in renderer.backend && renderer.backend.isWebGPUBackend === true ? "webgpu" : "webgl";
}

export function createThreeRenderer({ prefer = "auto" } = {}) {
  let renderer = null, world = null, view = null, player = null, lost = false, canvas = null;
  const beacons = new Map();
  let gate = null, beaconMaterial = null;
  const onLost = (event) => { event.preventDefault?.(); lost = true; };
  const self = {
    backend: null, fallbackReason: null, canvas: null,
    async mount(target, scene) {
      canvas = target;
      let triedWebGPU = false;
      const fresh = () => {
        if (!triedWebGPU) return canvas;
        // A canvas that WebGPU claimed cannot hand out a WebGL2 context.
        const next = canvas.ownerDocument.createElement("canvas");
        next.className = canvas.className;
        next.setAttribute("aria-label", canvas.getAttribute("aria-label") ?? "");
        canvas.replaceWith(next);
        canvas = next;
        return next;
      };
      const made = await createRenderer({
        webgpu: () => { triedWebGPU = true; return new THREE.WebGPURenderer({ canvas, antialias: true }); },
        webgl: () => new THREE.WebGPURenderer({ canvas: fresh(), antialias: true, forceWebGL: true }),
        prefer, backendOf,
      });
      renderer = made.renderer;
      self.backend = made.backend; self.fallbackReason = made.fallbackReason; self.canvas = canvas;
      canvas.addEventListener("webglcontextlost", onLost);
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.05;
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFSoftShadowMap;

      world = new THREE.Scene();
      world.background = new THREE.Color(0x0c0f18);
      world.fog = new THREE.Fog(0x0c0f18, 18, 46);
      view = new THREE.PerspectiveCamera(50, 1, 0.1, 200);
      for (const light of scene.lights) {
        if (light.kind === "hemisphere") world.add(new THREE.HemisphereLight(light.color, light.ground, light.intensity));
        else if (light.kind === "ambient") world.add(new THREE.AmbientLight(light.color, light.intensity));
        else {
          const sun = new THREE.DirectionalLight(light.color, light.intensity);
          sun.position.set(...light.position);
          sun.castShadow = true;
          sun.shadow.mapSize.set(2048, 2048);
          sun.shadow.radius = 4;
          sun.shadow.bias = -0.0005;
          const half = Math.max(scene.bounds.max[0] - scene.bounds.min[0], scene.bounds.max[2] - scene.bounds.min[2]) / 2 + 2;
          Object.assign(sun.shadow.camera, { left: -half, right: half, top: half, bottom: -half, near: 1, far: 60 });
          world.add(sun, sun.target);
        }
      }
      const materials = {};
      for (const [name, m] of Object.entries(scene.materials)) {
        materials[name] = new THREE.MeshStandardMaterial({ color: m.color, roughness: m.roughness, metalness: m.metalness, emissive: m.emissive ?? 0 });
      }
      const unitBox = new THREE.BoxGeometry(1, 1, 1);
      for (const node of scene.nodes) {
        const mesh = new THREE.Mesh(unitBox, materials[node.material]);
        mesh.position.set(...node.position);
        mesh.scale.set(...node.size);
        mesh.rotation.y = node.rotationY;
        mesh.receiveShadow = true;
        mesh.castShadow = node.kind !== "floor";
        world.add(mesh);
      }
      const grid = new THREE.GridHelper(scene.bounds.max[0] - scene.bounds.min[0], 12, 0x3a4a7a, 0x222a44);
      grid.position.y = 0.002;
      world.add(grid);

      player = new THREE.Mesh(new THREE.CapsuleGeometry(PLAYER_RADIUS, 0.5, 6, 16), materials.player);
      player.material.emissiveIntensity = 0.35;
      player.castShadow = true;
      world.add(player);

      beaconMaterial = materials.beacon;
      const orb = new THREE.IcosahedronGeometry(0.28, 2);
      const ring = new THREE.TorusGeometry(0.5, 0.03, 8, 40);
      for (const beacon of scene.beacons) {
        const group = new THREE.Group();
        group.position.set(...beacon.position);
        const core = new THREE.Mesh(orb, beaconMaterial);
        core.castShadow = true;
        const halo = new THREE.Mesh(ring, beaconMaterial);
        halo.rotation.x = Math.PI / 2;
        group.add(core, halo);
        world.add(group);
        beacons.set(beacon.id, group);
      }

      const [x0, z0, x1, z1] = colliderBox({ position: scene.exit.position, size: scene.exit.size });
      const h = scene.exit.size[1];
      const frame = materials.wall;
      const pillar = new THREE.BoxGeometry(0.3, h, z1 - z0);
      for (const x of [x0, x1]) {
        const post = new THREE.Mesh(pillar, frame);
        post.position.set(x, h / 2, (z0 + z1) / 2);
        post.castShadow = true;
        world.add(post);
      }
      const lintel = new THREE.Mesh(new THREE.BoxGeometry(x1 - x0 + 0.3, 0.3, z1 - z0), frame);
      lintel.position.set((x0 + x1) / 2, h, (z0 + z1) / 2);
      world.add(lintel);
      gate = new THREE.Mesh(new THREE.PlaneGeometry(x1 - x0 - 0.3, h - 0.15), materials.exit.clone());
      gate.material.transparent = true;
      gate.material.side = THREE.DoubleSide;
      gate.position.set((x0 + x1) / 2, (h - 0.15) / 2, (z0 + z1) / 2);
      world.add(gate);
    },
    resize(width, height, dpr) {
      if (!renderer) return;
      renderer.setPixelRatio(dpr);
      renderer.setSize(width, height, false);
      view.aspect = width / height;
      view.updateProjectionMatrix();
    },
    render(state, camera, alpha) {
      if (!renderer || lost) return;
      const t = Math.min(1, Math.max(0, alpha)), p = state.player;
      player.position.set(p.px + (p.x - p.px) * t, PLAYER_RADIUS + 0.25, p.pz + (p.z - p.pz) * t);
      const pulse = 0.5 + 0.5 * Math.sin(state.time * 4);
      beaconMaterial.emissiveIntensity = 1.2 + 1.6 * pulse;
      for (const [id, group] of beacons) {
        group.visible = !state.collected.includes(id);
        group.rotation.y = state.time * 1.5;
        group.children[0].position.y = 0.12 * pulse;
      }
      gate.material.opacity = state.exitOpen ? 0.45 + 0.35 * pulse : 0.12;
      gate.material.emissiveIntensity = state.exitOpen ? 1.5 : 0.1;
      view.position.set(...cameraPosition(camera));
      view.lookAt(camera.target[0], camera.target[1] + 0.5, camera.target[2]);
      renderer.render(world, view);
    },
    dispose() {
      canvas?.removeEventListener("webglcontextlost", onLost);
      if (world) {
        const geometries = new Set(), materials = new Set();
        world.traverse((object) => {
          if (object.geometry) geometries.add(object.geometry);
          if (object.material) materials.add(object.material);
        });
        geometries.forEach((g) => g.dispose());
        materials.forEach((m) => m.dispose());
      }
      renderer?.dispose();
      renderer = null; world = null; beacons.clear();
    },
  };
  return self;
}
