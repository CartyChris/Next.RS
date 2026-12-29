import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { onDrop, openFile, saveFile } from "forge:file";
import { Alert, Badge, Button, Card, CardContent, CardHeader, CardTitle, Container, PageHeader, Progress, Row, Stack, Stat, Switch, Text } from "forge:ui";
import { splitSnippets } from "./_harness/preprocess.js";
import { redactSession, type Session } from "./_harness/redact.js";
import { parseWorkerMessage, type Ready, type Result, type RouteRequest } from "./_harness/protocol";
import sample from "./sample.md";

export const ssr = false;
export const meta = { title: "Document Router · Next.RS AI harness", description: "Offline document routing with an embedded ONNX model." };

// Hosted providers exist only outside the offline single-html build, which never bundles them.
const Connected = import.meta.env.TARGET === "single-html" ? null : lazy(() => import("./_harness/connected"));

const MAX_BYTES = 5 * 1024 * 1024;
type Status = "idle" | "ready" | "running" | "done" | "cancelled" | "error";
type Doc = { name: string; snippets: string[] };

const pct = (p: number) => `${(p * 100).toFixed(1)}%`;
const ms = (v: number) => (v < 10 ? `${v.toFixed(2)} ms` : `${v.toFixed(0)} ms`);

export default function DocumentRouter() {
  const worker = useRef<Worker | null>(null);
  const runId = useRef(0);
  const [status, setStatus] = useState<Status>("idle");
  const [info, setInfo] = useState<Ready | null>(null);
  const [doc, setDoc] = useState<Doc | null>(null);
  const [results, setResults] = useState<(Result | undefined)[]>([]);
  const [totalMs, setTotalMs] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [over, setOver] = useState(false);
  const [connected, setConnected] = useState(false);
  // Results arrive one message per snippet; rendering the list once per frame, not per message,
  // keeps a long document from flooding the main thread (and Cancel with it).
  const queued = useRef<Result[]>([]);
  const frame = useRef(0);
  const flush = useCallback(() => {
    cancelAnimationFrame(frame.current);
    frame.current = 0;
    const batch = queued.current.filter((m) => m.runId === runId.current);
    queued.current = [];
    if (batch.length) setResults((r) => { const next = r.slice(); for (const m of batch) next[m.index] = m; return next; });
  }, []);

  // The model loads on the first Route: the worker and everything it embeds are a lazy import.
  const spawn = useCallback(async () => {
    worker.current?.terminate();
    const { startRouter } = await import("./_harness/start-router");
    const w = startRouter();
    w.onmessage = (event: MessageEvent<unknown>) => {
      const msg = parseWorkerMessage(event.data);
      if (!msg) return;
      if (msg.type === "ready") {
        setInfo(msg);
        setStatus((s) => (s === "running" ? s : "ready"));
      } else if (msg.runId !== runId.current) {
        if (msg.type === "error" && msg.runId === null) { setError(msg.message); setStatus("error"); }
      } else if (msg.type === "result") {
        queued.current.push(msg);
        frame.current ||= requestAnimationFrame(flush);
      } else if (msg.type === "done") {
        flush();
        setTotalMs(msg.totalMs);
        setStatus("done");
      } else {
        flush();
        setError(msg.message);
        setStatus("error");
      }
    };
    w.onerror = (event) => {
      event.preventDefault();
      setError(event.message || "The router worker failed to start.");
      setStatus("error");
    };
    worker.current = w;
    return w;
  }, [flush]);

  useEffect(() => () => { worker.current?.terminate(); cancelAnimationFrame(frame.current); }, []);

  const load = useCallback(async (file: File) => {
    setError(null);
    if (file.size > MAX_BYTES) { setError(`${file.name} is larger than 5 MB.`); return; }
    if (!/\.(txt|md|markdown)$/i.test(file.name) && !file.type.startsWith("text/")) { setError(`${file.name} is not a .txt or .md file.`); return; }
    const snippets = splitSnippets(await file.text());
    if (snippets.length === 0) { setError(`${file.name} has no text.`); return; }
    setDoc({ name: file.name, snippets });
    setResults([]);
    setTotalMs(null);
  }, []);

  useEffect(() => onDrop((files) => { if (files[0]) void load(files[0]); }, { onOver: setOver }), [load]);

  async function route() {
    if (!doc) return;
    const id = ++runId.current;
    setResults([]);
    setTotalMs(null);
    setError(null);
    setStatus("running");
    const w = worker.current ?? (await spawn());
    if (id !== runId.current) return;
    const request: RouteRequest = { type: "route", runId: id, snippets: doc.snippets };
    w.postMessage(request);
  }

  function cancel() {
    runId.current += 1;
    worker.current?.terminate();
    worker.current = null;
    setStatus("cancelled");
  }

  async function exportSession() {
    if (!doc || !info) return;
    const session: Session = {
      format: "nextrs-ai-harness-session/1",
      document: { name: doc.name, snippets: doc.snippets.length },
      model: { sha256: info.modelSha256, labels: info.labels },
      runtime: { onnxruntimeWeb: info.ortVersion, backend: "wasm", threads: 1 },
      timings: { loadMs: info.loadMs, totalMs },
      snippets: doc.snippets.flatMap((text, index) => {
        const r = results[index];
        return r ? [{ index, text, label: r.label, probs: Object.fromEntries(r.top.map((t) => [t.label, t.p])), ms: r.ms }] : [];
      }),
    };
    await saveFile({ ...redactSession(session), exportedAt: new Date().toISOString() }, "router-session.json");
  }

  const done = results.filter(Boolean).length;
  const busy = status === "running";
  const routed = doc ? doc.snippets.flatMap((text, i) => { const r = results[i]; return r ? [{ text, label: r.label }] : []; }) : [];

  return (
    <main>
      <Container>
        <Stack gap="lg">
          <PageHeader
            title="Document Router"
            description="Splits a local document into paragraphs and routes each one to a tool (search, summarize, calculate, schedule, code) with a small ONNX model running in a worker. Nothing leaves this page."
            eyebrow={<Badge tone="success" dot data-testid="offline-badge">Offline · ONNX Runtime Web 1.31.1 · WASM single-thread</Badge>}
          />
          <Card>
            <CardContent>
              <div className="harness-drop" data-over={over}>
                <Stack gap="sm">
                  <Text>{doc ? `${doc.name}: ${doc.snippets.length} snippet${doc.snippets.length === 1 ? "" : "s"}` : "Drop a .txt or .md file here"}</Text>
                  <Row justify="center">
                    <Button variant="secondary" onClick={async () => { const f = await openFile({ accept: ".txt,.md,.markdown,text/plain,text/markdown" }); if (f) await load(f); }}>Open file…</Button>
                    <Button variant="ghost" onClick={() => { setDoc({ name: "sample.md", snippets: splitSnippets(sample) }); setResults([]); setTotalMs(null); }}>Use sample</Button>
                  </Row>
                </Stack>
              </div>
            </CardContent>
          </Card>
          <Row>
            {busy
              ? <Button variant="danger" onClick={cancel}>Cancel</Button>
              : <Button onClick={() => void route()} disabled={!doc}>Route</Button>}
            <Button variant="secondary" onClick={exportSession} disabled={!doc || !info || done === 0}>Export redacted session</Button>
            <Badge tone={status === "error" ? "danger" : status === "cancelled" ? "warning" : status === "done" ? "success" : "neutral"} data-testid="status">{status === "idle" ? "model loads on first Route" : status}</Badge>
          </Row>
          {error && <Alert tone="danger" live="polite" title="Routing failed">{error}</Alert>}
          {doc && (busy || done > 0) && <Progress label="Routing snippets" value={done} max={doc.snippets.length} showValue />}
          <Row gap="lg">
            <Stat label="Model load" value={info ? ms(info.loadMs) : "…"} hint={info ? `${(info.modelBytes / 1024).toFixed(1)} KB model · ${(info.wasmBytes / 1048576).toFixed(1)} MB wasm` : undefined} />
            <Stat label="Routed" value={doc ? `${done}/${doc.snippets.length}` : "0"} />
            <Stat label="Total latency" value={totalMs === null ? "…" : ms(totalMs)} />
            <Stat label="Model sha256" value={info ? info.modelSha256.slice(0, 12) : "…"} />
          </Row>
          {doc && (
            <ol className="harness-list" aria-label="Snippets">
              {doc.snippets.map((text, i) => {
                const r = results[i];
                return (
                  <li key={i} className="harness-item">
                    <span className="harness-index">{i + 1}</span>
                    <Stack gap="xs">
                      <p className="harness-text">{text}</p>
                      {r && <Text size="xs" tone="muted">{ms(r.ms)}</Text>}
                    </Stack>
                    {r ? (
                      <Stack gap="xs">
                        <Badge tone="accent">{r.label}</Badge>
                        <div className="harness-bars">
                          {r.top.slice(0, 3).map((t) => (
                            <div key={t.label} className="harness-bar"><span>{t.label}</span><span style={{ width: pct(t.p) }} /><span>{pct(t.p)}</span></div>
                          ))}
                        </div>
                      </Stack>
                    ) : <Text size="sm" tone="muted">{busy ? "queued" : "—"}</Text>}
                  </li>
                );
              })}
            </ol>
          )}
          {Connected && (
            <Card>
              <CardHeader><CardTitle as="h3">Connected mode</CardTitle></CardHeader>
              <CardContent>
                <Stack gap="sm">
                  <Switch label="Send routed snippets to a hosted model" description="Off by default. Not available in the offline build." checked={connected} onChange={(e) => setConnected(e.target.checked)} />
                  {connected && <Suspense fallback={<Text tone="muted">Loading…</Text>}><Connected routed={routed} /></Suspense>}
                </Stack>
              </CardContent>
            </Card>
          )}
        </Stack>
      </Container>
    </main>
  );
}
