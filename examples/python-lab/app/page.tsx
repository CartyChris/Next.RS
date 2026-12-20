import { useCallback, useEffect, useRef, useState } from "react";
import { Alert, Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Container, Grid, PageHeader, Row, Select, Slider, Stack, Stat, Text, Textarea, TextInput } from "forge:ui";
import { createHost, type Host } from "./_lab/host.ts";
import { meshHash, validateMesh, type Mesh } from "./_lab/mesh.ts";
import { parseInferMessage, type InferReady, type PyFile, type Ready, type Result } from "./_lab/protocol.ts";
import { createView, type View } from "./_lab/view.ts";
import vocab from "../model/vocab.json";
import labels from "../model/labels.json";
import spec from "../model/preprocess.json";

export const ssr = false;
export const meta = { title: "Python Lab · Next.RS", description: "Genuine Python (MicroPython WebAssembly) in a worker, offline: seeded 3D geometry and AI pre/post-processing." };

const SOURCES = {
  geometry: new URL("./python/geometry.py", import.meta.url),
  preprocess: new URL("./python/preprocess.py", import.meta.url),
  postprocess: new URL("./python/postprocess.py", import.meta.url),
};
type Sources = Record<keyof typeof SOURCES, string>;
const STATIC_FILES: PyFile[] = [
  { path: "/lab/vocab.json", text: JSON.stringify(vocab) },
  { path: "/lab/preprocess.json", text: JSON.stringify(spec) },
];

const EXAMPLES: Record<string, string> = {
  hello: "import sys\nprint('Hello from', sys.implementation.name, sys.version)\nresult = {'squares': [i * i for i in range(8)]}",
  error: "def area(r):\n    return 3.14159 * r * r\n\nprint(area(2))\nprint(area('two'))  # TypeError on line 2, called from line 5",
  loop: "# No cooperative interrupt in MicroPython here: Cancel terminates the worker and starts a new one.\nn = 0\nwhile True:\n    n += 1",
  flood: "for i in range(100000):\n    print('line', i)",
  mesh: "import geometry\nm = geometry.build(42, {'tubular': 120, 'radial': 12})\nresult = m['info']",
};

const ms = (v: number) => (v < 10 ? `${v.toFixed(2)} ms` : `${v.toFixed(0)} ms`);
const pct = (p: number) => `${(p * 100).toFixed(1)}%`;
type Ranked = { label: string; p: number }[];
const isRanked = (v: unknown): v is Ranked => Array.isArray(v) && v.every((r) => typeof r === "object" && r !== null && typeof Reflect.get(r, "label") === "string" && typeof Reflect.get(r, "p") === "number");
const isFeatures = (v: unknown): v is number[] => Array.isArray(v) && v.every((x) => typeof x === "number" && Number.isFinite(x));

async function loadSources(): Promise<Sources> {
  const entries = await Promise.all(Object.entries(SOURCES).map(async ([k, url]) => [k, await (await fetch(url)).text()] as const));
  return { geometry: "", preprocess: "", postprocess: "", ...Object.fromEntries(entries) };
}

/** The ONNX Runtime worker: one request at a time per id. */
function useInfer() {
  const worker = useRef<Worker | null>(null);
  const pending = useRef(new Map<number, { resolve(p: number[]): void; reject(e: Error): void }>());
  const [info, setInfo] = useState<InferReady | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    const w = new Worker(new URL("./infer.worker.ts", import.meta.url), { type: "module" });
    w.onmessage = (event: MessageEvent<unknown>) => {
      const msg = parseInferMessage(event.data);
      if (!msg) return;
      if (msg.type === "infer-ready") { setInfo(msg); return; }
      const job = msg.id === null ? undefined : pending.current.get(msg.id);
      if (msg.type === "infer-error" && !job) { setError(msg.message); return; }
      if (!job || msg.id === null) return;
      pending.current.delete(msg.id);
      if (msg.type === "probs") job.resolve(msg.probs);
      else job.reject(new Error(msg.message));
    };
    w.onerror = (event) => { event.preventDefault(); setError(event.message || "The inference worker failed to start."); };
    worker.current = w;
    return () => w.terminate();
  }, []);
  const nextId = useRef(1);
  const infer = useCallback((features: number[]) => new Promise<number[]>((resolve, reject) => {
    const id = nextId.current++;
    pending.current.set(id, { resolve, reject });
    worker.current?.postMessage({ type: "infer", id, features });
  }), []);
  return { info, error, infer };
}

export default function PythonLab() {
  const host = useRef<Host | null>(null);
  const view = useRef<View | null>(null);
  const canvas = useRef<HTMLCanvasElement | null>(null);
  const [ready, setReady] = useState<Ready | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [restarts, setRestarts] = useState(0);
  const [sources, setSources] = useState<Sources | null>(null);
  const { info: ort, error: ortError, infer } = useInfer();

  useEffect(() => {
    const h = createHost((onMessage, onError) => {
      const w = new Worker(new URL("./py.worker.ts", import.meta.url), { type: "module" });
      w.onmessage = (event: MessageEvent<unknown>) => onMessage(event.data);
      w.onerror = (event) => { event.preventDefault(); onError(event.message || "The Python worker failed."); };
      return { postMessage: (m) => w.postMessage(m), terminate: () => w.terminate() };
    }, { onReady: setReady, onFatal: setFatal, onRestart: () => { setReady(null); setRestarts((n) => n + 1); } });
    host.current = h;
    void loadSources().then(setSources, (e: unknown) => setFatal(`Could not read the embedded Python sources: ${String(e)}`));
    return () => h.dispose();
  }, []);

  useEffect(() => {
    if (!canvas.current) return;
    const v = createView(canvas.current);
    view.current = v;
    return () => v.dispose();
  }, []);

  // ── Geometry: the seed goes to Python on every change; the newest result wins.
  const [seed, setSeed] = useState(2026);
  const [detail, setDetail] = useState(220);
  const [mesh, setMesh] = useState<{ mesh: Mesh; hash: string; ms: number; previous: string | null } | null>(null);
  const [meshError, setMeshError] = useState<string | null>(null);
  const geoSeq = useRef(0);
  useEffect(() => {
    const h = host.current;
    if (!h || !sources) return;
    const seq = ++geoSeq.current;
    const timer = setTimeout(async () => {
      const { result } = h.run(`import geometry\nresult = geometry.build(${seed}, {"tubular": ${detail}, "radial": 18})`, { files: [{ path: "/lab/geometry.py", text: sources.geometry }], timeoutMs: 15_000 });
      const r = await result;
      if (seq !== geoSeq.current) return;
      if (!r.ok) { setMeshError(`${r.error?.type}: ${r.error?.message}${r.error?.line ? ` (line ${r.error.line})` : ""}`); return; }
      try {
        const m = validateMesh(r.value);
        view.current?.setMesh(m);
        setMesh((prev) => ({ mesh: m, hash: meshHash(m), ms: r.ms, previous: prev ? prev.hash : null }));
        setMeshError(null);
      } catch (e) {
        setMeshError(e instanceof Error ? e.message : String(e));
      }
    }, 120);
    return () => clearTimeout(timer);
  }, [seed, detail, sources]);

  // ── AI: preprocess.py → ONNX Runtime → postprocess.py.
  const [prompt, setPrompt] = useState("Book a meeting with the design team next Tuesday at 3pm");
  const [ranked, setRanked] = useState<{ top: Ranked; pre: number; inf: number; post: number } | null>(null);
  const [aiError, setAiError] = useState<string | null>(null);
  const [aiBusy, setAiBusy] = useState(false);
  async function classify() {
    const h = host.current;
    if (!h || !sources) return;
    setAiBusy(true);
    setAiError(null);
    try {
      const files = [...STATIC_FILES, { path: "/lab/preprocess.py", text: sources.preprocess }, { path: "/lab/postprocess.py", text: sources.postprocess }];
      const pre = await h.run(`import json, preprocess\nv = preprocess.load('/lab/vocab.json', '/lab/preprocess.json')\nresult = preprocess.features(json.loads(${JSON.stringify(JSON.stringify(prompt))}), v)`, { files }).result;
      if (!pre.ok || !isFeatures(pre.value)) throw new Error(pre.error ? `preprocess.py: ${pre.error.type}: ${pre.error.message}` : "preprocess.py did not return a list of numbers");
      const start = performance.now();
      const probs = await infer(pre.value);
      const inf = performance.now() - start;
      const post = await h.run(`import postprocess\nresult = postprocess.rank(${JSON.stringify(probs)}, ${JSON.stringify(labels)})`, { files: [] }).result;
      if (!post.ok || !isRanked(post.value)) throw new Error(post.error ? `postprocess.py: ${post.error.type}: ${post.error.message}` : "postprocess.py did not return a ranked list");
      setRanked({ top: post.value, pre: pre.ms, inf, post: post.ms });
    } catch (e) {
      setAiError(e instanceof Error ? e.message : String(e));
    } finally {
      setAiBusy(false);
    }
  }

  // ── Console: any Python, with a timeout and Cancel.
  const [code, setCode] = useState(EXAMPLES.hello);
  const [timeoutMs, setTimeoutMs] = useState(5000);
  const [running, setRunning] = useState<number | null>(null);
  const [output, setOutput] = useState<{ kind: "stdout" | "stderr"; text: string }[]>([]);
  const [last, setLast] = useState<Result | null>(null);
  async function runCode() {
    const h = host.current;
    if (!h || !sources) return;
    setOutput([]);
    setLast(null);
    const job = h.run(code, { files: [{ path: "/lab/geometry.py", text: sources.geometry }], timeoutMs, maxOutputBytes: 32 * 1024, onOutput: (o) => setOutput((prev) => [...prev, { kind: o.type, text: o.text }]) });
    setRunning(job.id);
    const r = await job.result;
    setRunning(null);
    setLast(r);
  }

  const booting = !ready && !fatal;
  return (
    <main>
      <Container>
        <Stack gap="lg">
          <PageHeader
            title="Python Lab"
            description="Real Python running in a worker inside this one HTML file: it builds 3D geometry from a seed and does the pre- and post-processing around an ONNX model. No server, no network."
            eyebrow={<Badge tone={ready ? "success" : fatal ? "danger" : "neutral"} dot data-testid="interpreter">{ready ? ready.interpreter : fatal ? "Python failed to start" : "Starting MicroPython…"}</Badge>}
          />
          {fatal && <Alert tone="danger" title="Python is unavailable">{fatal}</Alert>}
          <Grid columns={4}>
            <Stat label="Interpreter boot" value={ready ? ms(ready.bootMs) : "…"} hint={ready ? `${(ready.wasmBytes / 1024).toFixed(0)} KB wasm, embedded` : undefined} />
            <Stat label="Worker restarts" value={String(restarts)} hint="after cancel or timeout" />
            <Stat label="ONNX Runtime Web" value={ort ? ort.ortVersion : ortError ? "failed" : "…"} hint={ort ? `wasm · 1 thread · ${ms(ort.loadMs)}` : undefined} />
            <Stat label="Mesh" value={mesh ? `${mesh.mesh.vertices.toLocaleString()} v` : "…"} hint={mesh ? `${mesh.mesh.triangles.toLocaleString()} triangles` : undefined} />
          </Grid>

          <Card>
            <CardHeader>
              <CardTitle>Seeded geometry (geometry.py)</CardTitle>
              <CardDescription>Change the seed: Python rebuilds the twisted torus-knot beacon and the page validates it (finite numbers, ≤ 50,000 vertices, triangle indices in range) before drawing.</CardDescription>
            </CardHeader>
            <CardContent>
              <Stack gap="md">
                <div className="lab-stage">
                  <canvas ref={canvas} aria-label="Python-generated mesh" />
                  <div className="lab-stage-meta" data-testid="mesh-meta">
                    {mesh ? `seed ${seed} · p/q ${String(mesh.mesh.info.p)}/${String(mesh.mesh.info.q)} · hash ${mesh.hash}${mesh.previous && mesh.previous !== mesh.hash ? ` (was ${mesh.previous})` : ""} · ${ms(mesh.ms)} in Python · ${view.current?.mode ?? ""}` : booting ? "waiting for Python…" : ""}
                  </div>
                </div>
                <Row>
                  <TextInput label="Seed" type="number" value={seed} onChange={(e) => setSeed(Math.max(0, Math.floor(Number(e.target.value) || 0)))} />
                  <Button variant="secondary" onClick={() => setSeed(Math.floor(Math.random() * 1_000_000))}>Random seed</Button>
                  <Slider label="Detail (rings)" min={40} max={600} step={10} value={detail} showValue onChange={(e) => setDetail(Number(e.target.value))} />
                </Row>
                {meshError && <Alert tone="danger" title="Geometry rejected">{meshError}</Alert>}
              </Stack>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>AI step: Python around the model</CardTitle>
              <CardDescription>preprocess.py tokenises and L2-normalises the text into 512 features, ONNX Runtime Web runs the embedded router model, postprocess.py ranks the labels.</CardDescription>
            </CardHeader>
            <CardContent>
              <Stack gap="md">
                <Textarea label="Input" rows={2} value={prompt} onChange={(e) => setPrompt(e.target.value)} />
                <Row>
                  <Button onClick={classify} disabled={aiBusy || !ready || !ort || !prompt.trim()}>{aiBusy ? "Classifying…" : "Classify"}</Button>
                  {ranked && <Text tone="muted">pre {ms(ranked.pre)} · model {ms(ranked.inf)} · post {ms(ranked.post)}</Text>}
                </Row>
                {(aiError || ortError) && <Alert tone="danger" title="Classification failed">{aiError ?? ortError}</Alert>}
                {ranked && (
                  <div className="lab-bars" data-testid="ranked">
                    {ranked.top.map((r) => (
                      <div className="lab-bar" key={r.label}><span>{r.label}</span><span style={{ width: pct(r.p) }} /><span>{pct(r.p)}</span></div>
                    ))}
                  </div>
                )}
              </Stack>
            </CardContent>
          </Card>

          <Card>
            <CardHeader>
              <CardTitle>Python console</CardTitle>
              <CardDescription>Runs in the same worker. Set <code>result</code> to return JSON. Output is capped at 32 KB; Cancel or the timeout terminates the worker and starts a fresh interpreter.</CardDescription>
            </CardHeader>
            <CardContent>
              <Stack gap="md">
                <Row>
                  <Select label="Example" value="" onChange={(e) => { const ex = EXAMPLES[e.target.value]; if (ex) setCode(ex); }}>
                    <option value="">Load an example…</option>
                    <option value="hello">Hello + JSON result</option>
                    <option value="error">Error with a line number</option>
                    <option value="loop">Infinite loop (try Cancel)</option>
                    <option value="flood">Output flood (truncated)</option>
                    <option value="mesh">Import geometry.py</option>
                  </Select>
                  <TextInput label="Timeout (ms)" type="number" min={100} max={120000} value={timeoutMs} onChange={(e) => setTimeoutMs(Math.min(120_000, Math.max(100, Math.floor(Number(e.target.value) || 100))))} />
                </Row>
                <textarea className="lab-code" spellCheck={false} aria-label="Python code" value={code} onChange={(e) => setCode(e.target.value)} />
                <Row>
                  {running !== null
                    ? <Button variant="danger" onClick={() => host.current?.cancel(running)}>Cancel</Button>
                    : <Button onClick={runCode} disabled={!ready || !sources}>Run</Button>}
                  {last && <Badge tone={last.ok ? "success" : last.error?.type === "Interrupted" ? "warning" : "danger"} data-testid="run-status">{last.ok ? `ok · ${ms(last.ms)}` : last.error?.type ?? "error"}</Badge>}
                  {last?.truncated && <Badge tone="warning">output truncated</Badge>}
                </Row>
                {last?.error && <Alert tone={last.error.type === "Interrupted" ? "warning" : "danger"} title={`${last.error.type}${last.error.line ? ` on line ${last.error.line}` : ""}`}>{last.error.message || "(no message)"}</Alert>}
                {output.length > 0 && <pre className="lab-out">{output.map((o, i) => <span key={i} className={o.kind === "stderr" ? "err" : undefined}>{o.text}</span>)}</pre>}
                {last?.ok && last.value !== null && <pre className="lab-out lab-mono">{JSON.stringify(last.value, null, 2)}</pre>}
              </Stack>
            </CardContent>
          </Card>
        </Stack>
      </Container>
    </main>
  );
}
