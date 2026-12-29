// Babylon.js renderer (WebGL2), shipped only in the `babylon` build variant. Same
// interface and scene description as render-three.js: right-handed, Y-up
// (scene.useRightHandedSystem), the shared orbit camera mapped onto an
// ArcRotateCamera every frame (camera.js arcRotateFor), the beacon mesh loaded
// from the same embedded GLB bytes with Babylon's glTF loader, and picking through
// the shared pick.js math. Deep imports keep the bundle to what is used.
// Browser-only (not exercised by node tests).
import { Engine } from "@babylonjs/core/Engines/engine.js";
import { Scene } from "@babylonjs/core/scene.js";
import { ArcRotateCamera } from "@babylonjs/core/Cameras/arcRotateCamera.js";
import { Vector3 } from "@babylonjs/core/Maths/math.vector.js";
import { Color3, Color4 } from "@babylonjs/core/Maths/math.color.js";
import { HemisphericLight } from "@babylonjs/core/Lights/hemisphericLight.js";
import { DirectionalLight } from "@babylonjs/core/Lights/directionalLight.js";
import { ShadowGenerator } from "@babylonjs/core/Lights/Shadows/shadowGenerator.js";
import "@babylonjs/core/Lights/Shadows/shadowGeneratorSceneComponent.js";
import { CreateBox } from "@babylonjs/core/Meshes/Builders/boxBuilder.js";
import { CreateCapsule } from "@babylonjs/core/Meshes/Builders/capsuleBuilder.js";
import { CreatePlane } from "@babylonjs/core/Meshes/Builders/planeBuilder.js";
import { TransformNode } from "@babylonjs/core/Meshes/transformNode.js";
import { PBRMaterial } from "@babylonjs/core/Materials/PBR/pbrMaterial.js";
import { LoadAssetContainerAsync } from "@babylonjs/core/Loading/sceneLoader.js";
import "@babylonjs/loaders/glTF/2.0/glTFLoader.js";
import { colliderBox } from "../../../app/_course/scene.js";
import { PLAYER_RADIUS } from "../../../app/_course/sim.js";
import { arcRotateFor, FOV_Y } from "../../../app/_course/camera.js";
import { parseGlb, loadBytes, fitScale, BEACON_SIZE } from "../../../app/_course/glb.js";
import { pickBeacon, rayFromPixel } from "../../../app/_course/pick.js";
import beaconUrl from "../../../app/assets/beacon.glb";

const DOUBLE_SIDE = 2; // Mesh.DOUBLESIDE, without importing Mesh for one constant
const FOG_LINEAR = 3; // Scene.FOGMODE_LINEAR
const TONEMAP_ACES = 1; // ImageProcessingConfiguration.TONEMAPPING_ACES
const hex = (value) => Color3.FromInts((value >> 16) & 255, (value >> 8) & 255, value & 255);
const v3 = ([x, y, z]) => new Vector3(x, y, z);

export function createBabylonRenderer() {
  let engine = null, world = null, view = null, player = null, gate = null, beaconMaterial = null, container = null;
  let scene = null, last = null, highlighted = null, size = [1, 1], lost = false, shadows = null, crateMaterial = null, beaconScale = 1;
  const beacons = new Map(), crates = new Map();
  const self = {
    backend: null, fallbackReason: null, canvas: null, beaconWorldSize: null,
    async mount(canvas, nextScene) {
      scene = nextScene;
      const bytes = await loadBytes(beaconUrl);
      const glb = parseGlb(bytes);
      engine = new Engine(canvas, true, { stencil: true, preserveDrawingBuffer: false }, true);
      self.canvas = canvas;
      self.backend = engine.webGLVersion >= 2 ? "webgl" : "webgl1";
      engine.onContextLostObservable.add(() => { lost = true; });
      engine.onContextRestoredObservable.add(() => { lost = false; });

      world = new Scene(engine);
      world.useRightHandedSystem = true;
      world.clearColor = Color4.FromColor3(hex(0x0c0f18), 1);
      world.fogMode = FOG_LINEAR; world.fogStart = 18; world.fogEnd = 46; world.fogColor = hex(0x0c0f18);
      world.imageProcessingConfiguration.toneMappingEnabled = true;
      world.imageProcessingConfiguration.toneMappingType = TONEMAP_ACES;
      world.imageProcessingConfiguration.exposure = 1.05;

      view = new ArcRotateCamera("view", 0, 1, 10, Vector3.Zero(), world);
      view.fov = FOV_Y; view.minZ = 0.1; view.maxZ = 200;
      view.lowerBetaLimit = null; view.upperBetaLimit = null; view.lowerRadiusLimit = null; view.upperRadiusLimit = null;

      for (const light of scene.lights) {
        if (light.kind === "hemisphere" || light.kind === "ambient") {
          const sky = new HemisphericLight(light.id, new Vector3(0, 1, 0), world);
          sky.diffuse = hex(light.color);
          sky.groundColor = hex(light.kind === "hemisphere" ? light.ground : light.color);
          sky.specular = Color3.Black();
          sky.intensity = light.intensity;
        } else {
          const sun = new DirectionalLight(light.id, v3(light.position).normalize().scale(-1), world);
          sun.position = v3(light.position);
          sun.diffuse = hex(light.color);
          sun.intensity = light.intensity * 1.6;
          shadows = new ShadowGenerator(2048, sun);
          shadows.usePercentageCloserFiltering = true;
          shadows.bias = 0.0005;
        }
      }
      const materials = {};
      for (const [name, m] of Object.entries(scene.materials)) {
        const mat = new PBRMaterial(name, world);
        mat.albedoColor = hex(m.color).toLinearSpace();
        mat.roughness = m.roughness; mat.metallic = m.metalness;
        mat.emissiveColor = hex(m.emissive ?? 0).toLinearSpace();
        materials[name] = mat;
      }
      const caster = (mesh) => { shadows?.addShadowCaster(mesh); mesh.receiveShadows = true; return mesh; };
      for (const node of scene.nodes) {
        const mesh = CreateBox(node.id, { size: 1 }, world);
        mesh.position = v3(node.position); mesh.scaling = v3(node.size); mesh.rotation.y = node.rotationY;
        mesh.material = materials[node.material];
        mesh.receiveShadows = true;
        if (node.kind !== "floor") caster(mesh);
      }

      player = caster(CreateCapsule("player", { radius: PLAYER_RADIUS, height: 0.5 + 2 * PLAYER_RADIUS, tessellation: 16, subdivisions: 6 }, world));
      player.material = materials.player;

      beaconMaterial = materials.beacon.clone("beacon-lit");
      container = await LoadAssetContainerAsync(bytes, world, { pluginExtension: ".glb" });
      beaconScale = fitScale(glb.bounds, BEACON_SIZE);
      for (const beacon of scene.beacons) {
        const group = new TransformNode(beacon.id, world);
        group.position = v3(beacon.position);
        group.scaling.setAll(beaconScale);
        const { rootNodes } = container.instantiateModelsToScene((name) => `${beacon.id}:${name}`, false, { doNotInstantiate: true });
        for (const root of rootNodes) root.parent = group;
        const parts = {};
        for (const mesh of group.getChildMeshes(false)) {
          const name = mesh.name.slice(beacon.id.length + 1);
          if (name !== "beacon-core" && name !== "beacon-ring") continue;
          mesh.material = beaconMaterial;
          caster(mesh);
          parts[name] = mesh;
        }
        if (!parts["beacon-core"] || !parts["beacon-ring"]) throw new Error("beacon.glb is missing its beacon-core / beacon-ring nodes");
        beacons.set(beacon.id, { group, ...parts });
        if (self.beaconWorldSize === null) {
          group.computeWorldMatrix(true);
          const { min, max } = group.getHierarchyBoundingVectors(true);
          self.beaconWorldSize = Math.max(max.x - min.x, max.z - min.z);
        }
      }

      const [x0, z0, x1, z1] = colliderBox({ position: scene.exit.position, size: scene.exit.size });
      const h = scene.exit.size[1];
      for (const x of [x0, x1]) {
        const post = caster(CreateBox("gate-post", { width: 0.3, height: h, depth: z1 - z0 }, world));
        post.position = new Vector3(x, h / 2, (z0 + z1) / 2);
        post.material = materials.wall;
      }
      const lintel = caster(CreateBox("gate-lintel", { width: x1 - x0 + 0.3, height: 0.3, depth: z1 - z0 }, world));
      lintel.position = new Vector3((x0 + x1) / 2, h, (z0 + z1) / 2);
      lintel.material = materials.wall;
      gate = CreatePlane("gate", { width: x1 - x0 - 0.3, height: h - 0.15, sideOrientation: DOUBLE_SIDE }, world);
      gate.position = new Vector3((x0 + x1) / 2, (h - 0.15) / 2, (z0 + z1) / 2);
      gate.material = materials.exit.clone("gate");
      crateMaterial = new PBRMaterial("crate", world);
      crateMaterial.albedoColor = hex(0xaa7846).toLinearSpace(); crateMaterial.roughness = 0.8; crateMaterial.metallic = 0;
    },
    resize(width, height, dpr) {
      size = [width, height];
      if (!engine) return;
      engine.setHardwareScalingLevel(1 / dpr);
      engine.resize();
    },
    pick(x, y) {
      return last && scene ? pickBeacon(rayFromPixel(last.camera, x, y, size[0], size[1]), scene, last.state) : null;
    },
    highlight(id) { highlighted = id; },
    render(state, camera, alpha) {
      last = { state, camera };
      if (!engine || lost) return;
      const t = Math.min(1, Math.max(0, alpha)), p = state.player;
      player.position.set(p.px + (p.x - p.px) * t, PLAYER_RADIUS + 0.25, p.pz + (p.z - p.pz) * t);
      const pulse = 0.5 + 0.5 * Math.sin(state.time * 4);
      beaconMaterial.emissiveIntensity = 1.2 + 1.6 * pulse;
      for (const [id, b] of beacons) {
        b.group.setEnabled(!state.collected.includes(id));
        b.group.rotation.y = state.time * 1.5;
        b.group.scaling.setAll(beaconScale * (id === highlighted ? 1.3 : 1));
        b["beacon-core"].position.y = 0.12 * pulse;
        b["beacon-ring"].rotation.x = id === highlighted ? 0.6 + 0.3 * pulse : 0;
      }
      gate.material.alpha = state.exitOpen ? 0.45 + 0.35 * pulse : 0.12;
      gate.material.emissiveIntensity = state.exitOpen ? 1.5 : 0.1;
      for (const body of state.bodies ?? []) {
        let mesh = crates.get(body.id);
        if (!mesh) {
          mesh = CreateBox(body.id, { width: body.size[0], height: body.size[1], depth: body.size[2] }, world);
          mesh.material = crateMaterial;
          shadows?.addShadowCaster(mesh);
          mesh.receiveShadows = true;
          crates.set(body.id, mesh);
        }
        mesh.position.set(body.x, body.size[1] / 2, body.z);
      }
      const arc = arcRotateFor(camera);
      view.target.set(...arc.target);
      view.alpha = arc.alpha; view.beta = arc.beta; view.radius = arc.radius;
      world.render();
    },
    dispose() {
      container?.dispose();
      world?.dispose();
      engine?.dispose();
      container = null; world = null; engine = null; beacons.clear(); crates.clear(); last = null; scene = null;
    },
  };
  return self;
}
