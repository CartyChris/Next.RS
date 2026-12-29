// Draws the Python-generated mesh: three.js on WebGL2 when the browser has it, otherwise a
// Canvas2D wireframe with the same slow spin. Browser-only (not covered by the Node tests).
import { BufferAttribute, BufferGeometry, Color, DirectionalLight, HemisphereLight, Mesh as ThreeMesh, MeshStandardMaterial, PerspectiveCamera, Scene, WebGLRenderer } from "three";
import type { Mesh } from "./mesh.ts";

export type View = { mode: "webgl2" | "canvas2d"; setMesh(mesh: Mesh): void; dispose(): void };

const hasWebGL2 = () => {
  try {
    return document.createElement("canvas").getContext("webgl2") !== null;
  } catch {
    return false;
  }
};

function size(canvas: HTMLCanvasElement) {
  const r = canvas.getBoundingClientRect();
  return { w: Math.max(1, Math.round(r.width)), h: Math.max(1, Math.round(r.height)), dpr: Math.min(2, window.devicePixelRatio || 1) };
}

function webgl(canvas: HTMLCanvasElement): View {
  const renderer = new WebGLRenderer({ canvas, antialias: true, powerPreference: "high-performance" });
  const scene = new Scene();
  scene.background = new Color(0x0b0f17);
  const camera = new PerspectiveCamera(40, 1, 0.1, 100);
  camera.position.set(0, 0.6, 4.2);
  camera.lookAt(0, 0, 0);
  const key = new DirectionalLight(0xffffff, 2.2);
  key.position.set(3, 4, 5);
  const rim = new DirectionalLight(0x6aa8ff, 1.4);
  rim.position.set(-4, -2, -3);
  scene.add(new HemisphereLight(0xbcd7ff, 0x1a1020, 0.6), key, rim);
  const material = new MeshStandardMaterial({ color: 0xf2a65a, metalness: 0.35, roughness: 0.32, emissive: 0x3a1500, emissiveIntensity: 0.35 });
  let mesh: ThreeMesh | null = null;
  let geometry: BufferGeometry | null = null;
  let frame = 0;
  const resize = () => {
    const { w, h, dpr } = size(canvas);
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  };
  const observer = new ResizeObserver(resize);
  observer.observe(canvas);
  const tick = (t: number) => {
    if (mesh) mesh.rotation.set(0.35 + Math.sin(t / 3100) * 0.2, t / 2400, 0);
    renderer.render(scene, camera);
    frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
  return {
    mode: "webgl2",
    setMesh(m) {
      const next = new BufferGeometry();
      next.setAttribute("position", new BufferAttribute(m.positions, 3));
      next.setIndex(new BufferAttribute(m.indices, 1));
      next.computeVertexNormals();
      const nextMesh = new ThreeMesh(next, material);
      if (mesh) {
        nextMesh.rotation.set(mesh.rotation.x, mesh.rotation.y, mesh.rotation.z);
        scene.remove(mesh);
      }
      geometry?.dispose();
      geometry = next;
      mesh = nextMesh;
      scene.add(mesh);
    },
    dispose() {
      cancelAnimationFrame(frame);
      observer.disconnect();
      geometry?.dispose();
      material.dispose();
      renderer.dispose();
    },
  };
}

function canvas2d(canvas: HTMLCanvasElement): View {
  const ctx = canvas.getContext("2d");
  let current: Mesh | null = null;
  let frame = 0;
  const draw = (t: number) => {
    frame = requestAnimationFrame(draw);
    if (!ctx || !current) return;
    const { w, h, dpr } = size(canvas);
    if (canvas.width !== w * dpr || canvas.height !== h * dpr) { canvas.width = w * dpr; canvas.height = h * dpr; }
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.fillStyle = "#0b0f17";
    ctx.fillRect(0, 0, w, h);
    const ay = t / 2400, ax = 0.35;
    const [cy, sy, cx, sx] = [Math.cos(ay), Math.sin(ay), Math.cos(ax), Math.sin(ax)];
    const p = current.positions;
    const n = current.vertices;
    const xs = new Float32Array(n), ys = new Float32Array(n);
    const scale = Math.min(w, h) * 0.9;
    for (let i = 0; i < n; i++) {
      const x0 = p[i * 3], y0 = p[i * 3 + 1], z0 = p[i * 3 + 2];
      const x1 = x0 * cy + z0 * sy, z1 = -x0 * sy + z0 * cy;
      const y2 = y0 * cx - z1 * sx, z2 = y0 * sx + z1 * cx;
      const k = scale / (4.2 - z2);
      xs[i] = w / 2 + x1 * k * 0.42;
      ys[i] = h / 2 - y2 * k * 0.42;
    }
    ctx.strokeStyle = "rgba(242, 166, 90, 0.55)";
    ctx.lineWidth = 0.6;
    ctx.beginPath();
    const ix = current.indices;
    const step = Math.max(1, Math.floor(current.triangles / 12000)) * 3;
    for (let i = 0; i < ix.length; i += step) {
      const a = ix[i], b = ix[i + 1], c = ix[i + 2];
      ctx.moveTo(xs[a], ys[a]);
      ctx.lineTo(xs[b], ys[b]);
      ctx.lineTo(xs[c], ys[c]);
    }
    ctx.stroke();
  };
  frame = requestAnimationFrame(draw);
  return { mode: "canvas2d", setMesh: (m) => { current = m; }, dispose: () => cancelAnimationFrame(frame) };
}

export function createView(canvas: HTMLCanvasElement): View {
  if (hasWebGL2()) {
    try {
      return webgl(canvas);
    } catch {
      // fall through to the wireframe
    }
  }
  return canvas2d(canvas);
}
