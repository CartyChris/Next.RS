// Probes run before a three.js renderer is constructed. A WebGPURenderer whose init failed (no
// WebGL2 context: "this.gl is null") rejects again from its own dispose(), outside any try, so the
// page gets an uncaught error. Throwing here instead keeps the failure inside createRenderer's
// fallback. No graphics library imported; plain inputs so node tests can drive it.

export function requireWebGL2(doc) {
  const gl = doc.createElement("canvas").getContext("webgl2");
  if (!gl) throw new Error("WebGL2 is unavailable in this browser/context");
  gl.getExtension("WEBGL_lose_context")?.loseContext();
}

export async function requireWebGPUAdapter(gpu) {
  if (!(await gpu?.requestAdapter())) throw new Error("no WebGPU adapter");
}

/** createRenderer's webgpu/webgl factories, each behind its probe. */
export function probedFactories({ doc, gpu, webgpu, webgl }) {
  return {
    webgpu: async () => { await requireWebGPUAdapter(gpu); return webgpu(); },
    webgl: () => { requireWebGL2(doc); return webgl(); },
  };
}
