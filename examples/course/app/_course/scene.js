// Scene description v1: plain data shared by the simulation, the save file and
// every renderer. Metres, +Y up, right-handed. validateScene() is the one boundary
// check; everything downstream trusts a scene that returned no errors.
export const SCENE_VERSION = 1;
export const NODE_KINDS = ["floor", "wall", "platform"];
export const LIGHT_KINDS = ["hemisphere", "directional", "ambient"];
const ID = /^[a-z0-9][a-z0-9-]{0,47}$/;
const QUARTER = Math.PI / 2;

const isObject = (value) => typeof value === "object" && value !== null && !Array.isArray(value);
const finite = (value) => typeof value === "number" && Number.isFinite(value);
const vec3 = (value) => Array.isArray(value) && value.length === 3 && value.every(finite);
const color = (value) => Number.isInteger(value) && value >= 0 && value <= 0xffffff;

/** Axis-aligned [minX, minZ, maxX, maxZ] of a collider; quarter turns swap extents. */
export function colliderBox({ position, size, rotationY = 0 }) {
  const turned = Math.abs(Math.round(rotationY / QUARTER)) % 2 === 1;
  const hx = (turned ? size[2] : size[0]) / 2, hz = (turned ? size[0] : size[2]) / 2;
  return [position[0] - hx, position[2] - hz, position[0] + hx, position[2] + hz];
}

/** Returns a list of human-readable problems; an empty list means valid. */
export function validateScene(scene) {
  const errors = [];
  if (!isObject(scene)) return ["scene must be an object"];
  if (scene.version !== SCENE_VERSION) errors.push(`version must be ${SCENE_VERSION}`);
  if (scene.units !== "m") errors.push('units must be "m"');
  if (scene.up !== "+Y") errors.push('up must be "+Y"');
  if (scene.handedness !== "right") errors.push('handedness must be "right"');

  const bounds = scene.bounds;
  const boundsOk = isObject(bounds) && vec3(bounds.min) && vec3(bounds.max) && bounds.min.every((v, i) => v < bounds.max[i]);
  if (!boundsOk) errors.push("bounds must have finite min < max");
  const inside = (p) => !boundsOk || p.every((v, i) => v >= bounds.min[i] && v <= bounds.max[i]);
  const point = (label, p) => {
    if (!vec3(p)) errors.push(`${label} must be three finite numbers`);
    else if (!inside(p)) errors.push(`${label} is outside the scene bounds`);
  };

  const cam = scene.camera;
  if (!isObject(cam) || !vec3(cam.target) || !finite(cam.yaw) || !finite(cam.pitch) || !finite(cam.distance) || cam.distance <= 0) {
    errors.push("camera needs a finite target, yaw, pitch and a distance > 0");
  }

  const ids = new Set();
  const claim = (label, id) => {
    if (typeof id !== "string" || !ID.test(id)) errors.push(`${label} id must match ${ID}`);
    else if (ids.has(id)) errors.push(`duplicate id "${id}"`);
    else ids.add(id);
  };

  if (!Array.isArray(scene.lights) || scene.lights.length === 0) errors.push("lights must be a non-empty array");
  else scene.lights.forEach((light, i) => {
    if (!isObject(light)) return void errors.push(`lights[${i}] must be an object`);
    claim(`lights[${i}]`, light.id);
    if (!LIGHT_KINDS.includes(light.kind)) errors.push(`lights[${i}].kind must be one of ${LIGHT_KINDS.join(", ")}`);
    if (!color(light.color) || !finite(light.intensity) || light.intensity < 0) errors.push(`lights[${i}] needs a color and intensity >= 0`);
    if (light.kind === "directional" && !vec3(light.position)) errors.push(`lights[${i}].position must be three finite numbers`);
    if (light.kind === "hemisphere" && !color(light.ground)) errors.push(`lights[${i}].ground must be a color`);
  });

  const materials = isObject(scene.materials) ? scene.materials : null;
  if (!materials) errors.push("materials must be an object");
  else for (const [name, m] of Object.entries(materials)) {
    if (!isObject(m) || !color(m.color) || !finite(m.roughness) || !finite(m.metalness)
      || (m.emissive !== undefined && !color(m.emissive))) errors.push(`material "${name}" needs color, roughness, metalness`);
  }

  if (!Array.isArray(scene.nodes)) errors.push("nodes must be an array");
  else scene.nodes.forEach((node, i) => {
    const label = `nodes[${i}]`;
    if (!isObject(node)) return void errors.push(`${label} must be an object`);
    claim(label, node.id);
    if (!NODE_KINDS.includes(node.kind)) errors.push(`${label}.kind must be one of ${NODE_KINDS.join(", ")}`);
    point(`${label}.position`, node.position);
    if (!vec3(node.size) || !node.size.every((v) => v > 0)) errors.push(`${label}.size must be three numbers > 0`);
    if (!finite(node.rotationY)) errors.push(`${label}.rotationY must be finite`);
    else if (node.collider === true && Math.abs(node.rotationY / QUARTER - Math.round(node.rotationY / QUARTER)) > 1e-9) {
      errors.push(`${label}.rotationY must be a quarter turn for a collider`);
    }
    if (!materials || !Object.hasOwn(materials, node.material)) errors.push(`${label}.material "${node.material}" is not defined`);
    if (typeof node.collider !== "boolean") errors.push(`${label}.collider must be a boolean`);
  });

  if (!Array.isArray(scene.beacons)) errors.push("beacons must be an array");
  else scene.beacons.forEach((beacon, i) => {
    if (!isObject(beacon)) return void errors.push(`beacons[${i}] must be an object`);
    claim(`beacons[${i}]`, beacon.id);
    point(`beacons[${i}].position`, beacon.position);
  });

  const exit = scene.exit;
  if (!isObject(exit) || !vec3(exit.size) || !exit.size.every((v) => v > 0)) errors.push("exit needs a size of three numbers > 0");
  if (isObject(exit)) point("exit.position", exit.position);
  else errors.push("exit must be an object");
  point("spawn", scene.spawn);
  return errors;
}
