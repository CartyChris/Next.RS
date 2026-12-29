export function redact(text: string): string;
export function redactDeep<T>(value: T): T;
export type Session = {
  format: string;
  document: { name: string; snippets: number };
  model: { sha256: string; labels: string[] };
  runtime: { onnxruntimeWeb: string; backend: string; threads: number };
  timings: { loadMs: number; totalMs: number | null };
  snippets: { index: number; text: string; label: string; probs: Record<string, number>; ms: number }[];
};
export function redactSession<T extends Session>(session: T): T & { redacted: true };
