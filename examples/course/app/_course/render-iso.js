// Canvas2D isometric renderer: no three.js, works wherever a 2D canvas does.
// Boxes are split into short pieces and painter-sorted by view depth.
import { colliderBox } from "./scene.js";
import { PLAYER_RADIUS, PICKUP_RADIUS } from "./sim.js";

const BACKGROUND = [12, 15, 24];

/** World point -> screen {x, y} in CSS pixels plus depth (larger = nearer the camera). */
export function projectIso([px, py, pz], camera, width, height) {
  const { target, yaw, pitch, distance } = camera;
  const scale = (Math.min(width, height) * 1.6) / distance;
  const dx = px - target[0], dy = py - target[1], dz = pz - target[2];
  const c = Math.cos(yaw), s = Math.sin(yaw);
  const u = dx * c - dz * s, d = dx * s + dz * c;
  return {
    x: width / 2 + u * scale,
    y: height / 2 + d * scale * Math.sin(pitch) - dy * scale * Math.cos(pitch),
    depth: d * Math.cos(pitch) + dy * Math.sin(pitch),
    scale,
  };
}

export const sortByDepth = (items) => items.sort((a, b) => a.depth - b.depth);

const rgb = (hex) => [(hex >> 16) & 255, (hex >> 8) & 255, hex & 255];
const css = ([r, g, b], a = 1) => `rgba(${r | 0},${g | 0},${b | 0},${a})`;
const mix = (a, b, t) => a.map((v, i) => v + (b[i] - v) * t);

/** Split long boxes into <= 2 m pieces so depth sorting stays correct. */
function pieces(node) {
  const [x0, z0, x1, z1] = node.collider ? colliderBox(node) : colliderBox({ ...node, rotationY: 0 });
  const y0 = node.position[1] - node.size[1] / 2, y1 = node.position[1] + node.size[1] / 2;
  const nx = Math.max(1, Math.ceil((x1 - x0) / 2)), nz = Math.max(1, Math.ceil((z1 - z0) / 2));
  const out = [];
  for (let i = 0; i < nx; i++) for (let j = 0; j < nz; j++) {
    out.push({ min: [x0 + (x1 - x0) * i / nx, y0, z0 + (z1 - z0) * j / nz], max: [x0 + (x1 - x0) * (i + 1) / nx, y1, z0 + (z1 - z0) * (j + 1) / nz] });
  }
  return out;
}

export function createIsoRenderer() {
  let canvas = null, ctx = null, scene = null, boxes = [], floor = null, light = [0.4, 0.8, 0.3], width = 1, height = 1;
  let last = null, highlighted = null;
  const onLost = () => { ctx = null; };
  const onRestored = () => { ctx = canvas?.getContext("2d") ?? null; };

  const shade = (base, normal, depth, fogNear, fogFar) => {
    const lit = 0.45 + 0.55 * Math.max(0, normal[0] * light[0] + normal[1] * light[1] + normal[2] * light[2]);
    const fog = Math.min(1, Math.max(0, (-depth - fogNear) / (fogFar - fogNear)));
    return mix(base.map((v) => v * lit), BACKGROUND, fog * 0.75);
  };

  const face = (points, fill, stroke) => {
    ctx.beginPath();
    ctx.moveTo(points[0].x, points[0].y);
    for (let i = 1; i < points.length; i++) ctx.lineTo(points[i].x, points[i].y);
    ctx.closePath();
    ctx.fillStyle = fill; ctx.fill();
    if (stroke) { ctx.strokeStyle = stroke; ctx.lineWidth = 1; ctx.stroke(); }
  };

  const drawBox = (box, camera, view, fog) => {
    const [x0, y0, z0] = box.min, [x1, y1, z1] = box.max;
    const p = (x, y, z) => projectIso([x, y, z], camera, width, height);
    const faces = [
      { n: [0, 1, 0], pts: [[x0, y1, z0], [x1, y1, z0], [x1, y1, z1], [x0, y1, z1]] },
      { n: [1, 0, 0], pts: [[x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [x1, y0, z1]] },
      { n: [-1, 0, 0], pts: [[x0, y0, z0], [x0, y1, z0], [x0, y1, z1], [x0, y0, z1]] },
      { n: [0, 0, 1], pts: [[x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1]] },
      { n: [0, 0, -1], pts: [[x0, y0, z0], [x1, y0, z0], [x1, y1, z0], [x0, y1, z0]] },
    ];
    // Sides first, top last, only faces turned toward the viewer.
    for (const f of [...faces.slice(1), faces[0]]) {
      if (f.n[0] * view[0] + f.n[1] * view[1] + f.n[2] * view[2] <= 0) continue;
      const color = shade(box.color, f.n, box.depth, fog[0], fog[1]);
      face(f.pts.map(([x, y, z]) => p(x, y, z)), css(color), css(mix(color, [255, 255, 255], 0.12), 0.6));
    }
  };

  return {
    backend: "canvas2d",
    fallbackReason: null,
    mount(target, nextScene) {
      canvas = target; scene = nextScene;
      ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("Canvas2D is unavailable");
      canvas.addEventListener("contextlost", onLost);
      canvas.addEventListener?.("contextrestored", onRestored);
      const sun = scene.lights.find((l) => l.kind === "directional");
      if (sun) {
        const len = Math.hypot(...sun.position) || 1;
        light = sun.position.map((v) => v / len);
      }
      floor = scene.nodes.find((n) => n.kind === "floor") ?? null;
      boxes = scene.nodes.filter((n) => n.kind !== "floor").flatMap((node) =>
        pieces(node).map((piece) => ({ ...piece, color: rgb(scene.materials[node.material].color), kind: node.kind })));
    },
    resize(w, h, dpr) {
      width = w; height = h;
      if (!canvas) return;
      canvas.width = Math.max(1, Math.round(w * dpr));
      canvas.height = Math.max(1, Math.round(h * dpr));
      ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
    },
    pick(x, y) {
      if (!scene || !last) return null;
      let best = null, bestD = Infinity;
      for (const beacon of scene.beacons) {
        if (last.state.collected.includes(beacon.id)) continue;
        const s = projectIso(beacon.position, last.camera, width, height);
        const d = Math.hypot(s.x - x, s.y - y);
        if (d <= Math.max(12, s.scale * 0.6) && d < bestD) { bestD = d; best = beacon.id; }
      }
      return best;
    },
    highlight(id) { highlighted = id; },
    render(state, camera, alpha) {
      last = { state, camera };
      if (!ctx || !scene) return;
      const t = Math.min(1, Math.max(0, alpha));
      const player = state.player;
      const px = player.px + (player.x - player.px) * t, pz = player.pz + (player.z - player.pz) * t;
      const view = [Math.sin(camera.yaw) * Math.cos(camera.pitch), Math.sin(camera.pitch), Math.cos(camera.yaw) * Math.cos(camera.pitch)];
      const fog = [camera.distance * 0.35, camera.distance * 1.4];
      const sky = ctx.createLinearGradient(0, 0, 0, height);
      sky.addColorStop(0, "#1a2140"); sky.addColorStop(1, css(BACKGROUND));
      ctx.fillStyle = sky; ctx.fillRect(0, 0, width, height);

      if (floor) {
        const [x0, z0, x1, z1] = colliderBox({ ...floor, rotationY: 0 });
        const y = floor.position[1] + floor.size[1] / 2;
        const base = rgb(scene.materials[floor.material].color);
        face([[x0, y, z0], [x1, y, z0], [x1, y, z1], [x0, y, z1]].map((q) => projectIso(q, camera, width, height)), css(shade(base, [0, 1, 0], 0, 1e9, 2e9)));
        ctx.strokeStyle = "rgba(140,170,255,0.08)"; ctx.lineWidth = 1;
        for (let g = Math.ceil(x0); g <= x1; g += 2) {
          const a = projectIso([g, y, z0], camera, width, height), b = projectIso([g, y, z1], camera, width, height);
          ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
        }
        for (let g = Math.ceil(z0); g <= z1; g += 2) {
          const a = projectIso([x0, y, g], camera, width, height), b = projectIso([x1, y, g], camera, width, height);
          ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(b.x, b.y); ctx.stroke();
        }
      }

      const items = boxes.map((box) => ({
        draw: drawBox, box,
        depth: projectIso([(box.min[0] + box.max[0]) / 2, box.min[1], (box.min[2] + box.max[2]) / 2], camera, width, height).depth,
      }));
      const pulse = 0.5 + 0.5 * Math.sin(state.time * 4);
      const sprite = (position, depth, draw) => items.push({ depth, draw: () => draw(projectIso(position, camera, width, height)) });

      const [ex0, ez0, ex1, ez1] = colliderBox({ position: scene.exit.position, size: scene.exit.size });
      const gateColor = state.exitOpen ? [126, 240, 200] : [90, 96, 120];
      for (const x of [ex0, ex1]) {
        items.push({ depth: projectIso([x, 0, (ez0 + ez1) / 2], camera, width, height).depth, draw: drawBox,
          box: { min: [x - 0.15, 0, ez0], max: [x + 0.15, scene.exit.size[1], ez1], color: gateColor } });
      }
      const gateFloor = projectIso([(ex0 + ex1) / 2, 0.02, (ez0 + ez1) / 2], camera, width, height);
      items.push({ depth: gateFloor.depth - 0.5, draw: () => {
        const q = [[ex0, 0.02, ez0], [ex1, 0.02, ez0], [ex1, 0.02, ez1], [ex0, 0.02, ez1]].map((v) => projectIso(v, camera, width, height));
        face(q, css(gateColor, state.exitOpen ? 0.35 + 0.3 * pulse : 0.15));
      } });

      for (const beacon of scene.beacons) {
        if (state.collected.includes(beacon.id)) continue;
        const pos = [beacon.position[0], beacon.position[1] + 0.15 * pulse, beacon.position[2]];
        sprite(pos, projectIso(pos, camera, width, height).depth, (s) => {
          const r = s.scale * (0.28 + 0.04 * pulse), glow = s.scale * PICKUP_RADIUS * (0.9 + 0.3 * pulse);
          const g = ctx.createRadialGradient(s.x, s.y, 0, s.x, s.y, glow);
          g.addColorStop(0, "rgba(255,214,120,0.85)"); g.addColorStop(1, "rgba(255,176,46,0)");
          ctx.fillStyle = g; ctx.beginPath(); ctx.arc(s.x, s.y, glow, 0, Math.PI * 2); ctx.fill();
          ctx.fillStyle = "#fff2c4"; ctx.beginPath(); ctx.arc(s.x, s.y, r, 0, Math.PI * 2); ctx.fill();
          if (beacon.id === highlighted) { ctx.strokeStyle = "#7ef0c8"; ctx.lineWidth = 2; ctx.beginPath(); ctx.arc(s.x, s.y, r * 2.2, 0, Math.PI * 2); ctx.stroke(); }
        });
      }
      for (const body of state.bodies ?? []) {
        const [sx, sy, sz] = body.size;
        items.push({ depth: projectIso([body.x, 0, body.z], camera, width, height).depth, draw: drawBox,
          box: { min: [body.x - sx / 2, 0, body.z - sz / 2], max: [body.x + sx / 2, sy, body.z + sz / 2], color: [170, 120, 70] } });
      }

      const head = projectIso([px, 0.9, pz], camera, width, height);
      sprite([px, 0, pz], head.depth, () => {
        const foot = projectIso([px, 0, pz], camera, width, height);
        const r = foot.scale * PLAYER_RADIUS;
        ctx.fillStyle = "rgba(0,0,0,0.35)";
        ctx.beginPath(); ctx.ellipse(foot.x, foot.y, r * 1.2, r * 1.2 * Math.sin(camera.pitch), 0, 0, Math.PI * 2); ctx.fill();
        const body = ctx.createLinearGradient(head.x - r, 0, head.x + r, 0);
        body.addColorStop(0, "#8fb3ff"); body.addColorStop(1, "#f4f7ff");
        ctx.fillStyle = body;
        ctx.beginPath(); ctx.moveTo(foot.x - r, foot.y); ctx.lineTo(head.x - r, head.y); ctx.lineTo(head.x + r, head.y); ctx.lineTo(foot.x + r, foot.y); ctx.closePath(); ctx.fill();
        ctx.beginPath(); ctx.arc(head.x, head.y, r, 0, Math.PI * 2); ctx.fill();
      });

      for (const item of sortByDepth(items)) item.draw(item.box, camera, view, fog);
    },
    dispose() {
      canvas?.removeEventListener("contextlost", onLost);
      canvas?.removeEventListener?.("contextrestored", onRestored);
      canvas = null; ctx = null; scene = null; boxes = []; last = null;
    },
  };
}
