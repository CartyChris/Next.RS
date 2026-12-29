import type { PreprocessSpec, Vocab } from "./preprocess.js";

export const ORT_VERSION: string;
export type Scored = { label: string; p: number };
export type Classification = { label: string; probs: number[]; top: Scored[]; ms: number };
export type Router = {
  classify(text: string): Promise<Classification>;
  readonly features: number;
  readonly labels: string[];
  release(): Promise<void>;
};
export type RouterAssets = {
  wasmBinary: ArrayBuffer;
  modelBytes: Uint8Array;
  vocab: Vocab;
  labels: unknown;
  spec: PreprocessSpec | unknown;
};
type OrtLike = typeof import("onnxruntime-web/wasm");
export function configureOrt(ort: OrtLike, wasmBinary: ArrayBuffer): void;
export function createRouter(ort: OrtLike, assets: RouterAssets): Promise<Router>;
