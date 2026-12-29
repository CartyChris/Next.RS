// The slice of three@0.180.0 that view.ts uses (three ships no types; @types/three is not a
// dependency of this example).
declare module "three" {
  type Vec = { x: number; y: number; z: number; set(x: number, y: number, z: number): Vec };
  export class Object3D {
    position: Vec;
    rotation: Vec;
    add(...objects: Object3D[]): this;
    remove(...objects: Object3D[]): this;
  }
  export class Color {
    constructor(color: number | string);
  }
  export class Scene extends Object3D {
    background: Color | null;
  }
  export class PerspectiveCamera extends Object3D {
    constructor(fov: number, aspect: number, near: number, far: number);
    aspect: number;
    updateProjectionMatrix(): void;
    lookAt(x: number, y: number, z: number): void;
  }
  export class BufferAttribute {
    constructor(array: Float32Array | Uint32Array, itemSize: number);
  }
  export class BufferGeometry {
    setAttribute(name: string, attribute: BufferAttribute): this;
    setIndex(index: BufferAttribute): this;
    computeVertexNormals(): void;
    computeBoundingSphere(): void;
    boundingSphere: { radius: number } | null;
    dispose(): void;
  }
  export class MeshStandardMaterial {
    constructor(parameters?: { color?: number; metalness?: number; roughness?: number; emissive?: number; emissiveIntensity?: number });
    dispose(): void;
  }
  export class Mesh extends Object3D {
    constructor(geometry: BufferGeometry, material: MeshStandardMaterial);
  }
  export class DirectionalLight extends Object3D {
    constructor(color: number, intensity: number);
  }
  export class HemisphereLight extends Object3D {
    constructor(sky: number, ground: number, intensity: number);
  }
  export class WebGLRenderer {
    constructor(parameters: { canvas: HTMLCanvasElement; antialias?: boolean; powerPreference?: "high-performance" | "low-power" | "default" });
    setPixelRatio(ratio: number): void;
    setSize(width: number, height: number, updateStyle?: boolean): void;
    render(scene: Scene, camera: PerspectiveCamera): void;
    dispose(): void;
  }
}
