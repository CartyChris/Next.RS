// three.js renderer: WebGPU first, WebGL2 fallback, through forge:game's
// createRenderer. Hemisphere + directional light with soft shadows, fog and
// emissive pulsing beacons loaded from app/assets/beacon.glb (bytes, no loader
// dependency). Browser-only (not exercised by node tests).
import * as THREE from "three/webgpu";
import { createRenderer } from "forge:game";
import { colliderBox } from "./scene.js";
import { PLAYER_RADIUS } from "./sim.js";
import { cameraPosition, lookTarget, FOV_Y } from "./camera.js";
import { parseGlb, loadBytes, fitScale, BEACON_SIZE } from "./glb.js";
import { pickBeacon, rayFromPixel } from "./pick.js";
import { probedFactories } from "./gl-probe.js";
import beaconUrl from "../assets/beacon.glb";

function backendOf(renderer) {
  return "isWebGPUBackend" in renderer.backend && renderer.backend.isWebGPUBackend === true ? "webgpu" : "webgl";
}

export function createThreeRenderer({ prefer = "auto" } = {}) {
  let renderer = null, world = null, view = null, player = null, lost = false, canvas = null;
  let scene = null, last = null, highlighted = null, crateGeometry = null, crateMaterial = null, size = [1, 1], beaconScale = 1;
  const beacons = new Map(), crates = new Map();
  let gate = null, beaconMaterial = null;
  const onLost = (event) => { event.preventDefault?.(); lost = true; };
  const self = {
    backend: null, fallbackReason: null, canvas: null, beaconWorldSize: null,
    async mount(target, nextScene) {
      canvas = target; scene = nextScene;
      const glb = parseGlb(await loadBytes(beaconUrl));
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
        ...probedFactories({
          doc: canvas.ownerDocument, gpu: globalThis.navigator?.gpu,
          webgpu: () => { triedWebGPU = true; return new THREE.WebGPURenderer({ canvas, antialias: true }); },
          webgl: () => new THREE.WebGPURenderer({ canvas: fresh(), antialias: true, forceWebGL: true }),
        }),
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
      view = new THREE.PerspectiveCamera(FOV_Y * 180 / Math.PI, 1, 0.1, 200);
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

      beaconMaterial = materials.beacon.clone();
      beaconMaterial.vertexColors = true;
      const parts = glb.meshes.map((m) => {
        const geometry = new THREE.BufferGeometry();
        geometry.setAttribute("position", new THREE.BufferAttribute(m.positions, 3));
        geometry.setAttribute("normal", new THREE.BufferAttribute(m.normals, 3));
        geometry.setAttribute("color", new THREE.BufferAttribute(m.colors, 3));
        geometry.setIndex(new THREE.BufferAttribute(m.indices, 1));
        return { name: m.name, geometry, translation: m.translation };
      });
      const scale = beaconScale = fitScale(glb.bounds, BEACON_SIZE);
      for (const beacon of scene.beacons) {
        const group = new THREE.Group();
        group.position.set(...beacon.position);
        group.scale.setScalar(scale);
        for (const part of parts) {
          const mesh = new THREE.Mesh(part.geometry, beaconMaterial);
          mesh.name = part.name;
          mesh.position.set(...part.translation);
          mesh.castShadow = true;
          group.add(mesh);
        }
        world.add(group);
        beacons.set(beacon.id, group);
        if (self.beaconWorldSize === null) {
          const box = new THREE.Box3().setFromObject(group);
          self.beaconWorldSize = Math.max(box.max.x - box.min.x, box.max.z - box.min.z);
        }
      }
      crateGeometry = new THREE.BoxGeometry(1, 1, 1);
      crateMaterial = new THREE.MeshStandardMaterial({ color: 0xaa7846, roughness: 0.8, metalness: 0 });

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
      size = [width, height];
      view.aspect = width / height;
      view.updateProjectionMatrix();
    },
    pick(x, y) {
      return last && scene ? pickBeacon(rayFromPixel(last.camera, x, y, size[0], size[1]), scene, last.state) : null;
    },
    highlight(id) { highlighted = id; },
    render(state, camera, alpha) {
      last = { state, camera };
      if (!renderer || lost) return;
      const t = Math.min(1, Math.max(0, alpha)), p = state.player;
      player.position.set(p.px + (p.x - p.px) * t, PLAYER_RADIUS + 0.25, p.pz + (p.z - p.pz) * t);
      const pulse = 0.5 + 0.5 * Math.sin(state.time * 4);
      beaconMaterial.emissiveIntensity = 1.2 + 1.6 * pulse;
      for (const [id, group] of beacons) {
        group.visible = !state.collected.includes(id);
        group.rotation.y = state.time * 1.5;
        group.children[0].position.y = 0.12 * pulse;
        group.children[1].rotation.x = id === highlighted ? 0.6 + 0.3 * pulse : 0;
        group.scale.setScalar(beaconScale * (id === highlighted ? 1.3 : 1));
      }
      for (const body of state.bodies ?? []) {
        let mesh = crates.get(body.id);
        if (!mesh) {
          mesh = new THREE.Mesh(crateGeometry, crateMaterial);
          mesh.castShadow = true; mesh.receiveShadow = true;
          mesh.scale.set(...body.size);
          world.add(mesh);
          crates.set(body.id, mesh);
        }
        mesh.position.set(body.x, body.size[1] / 2, body.z);
      }
      gate.material.opacity = state.exitOpen ? 0.45 + 0.35 * pulse : 0.12;
      gate.material.emissiveIntensity = state.exitOpen ? 1.5 : 0.1;
      view.position.set(...cameraPosition(camera));
      view.lookAt(...lookTarget(camera));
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
      renderer = null; world = null; beacons.clear(); crates.clear(); last = null; scene = null;
    },
  };
  return self;
}
