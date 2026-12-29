// Python Lab, CPython profile: a console on real CPython (Pyodide) in a module worker, offline, in one
// HTML file. The worker host, protocol and styles are the MicroPython lab's (../../../app/).
import { useEffect, useRef, useState } from "react";
import { Alert, Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Container, Grid, PageHeader, Row, Select, Stack, Stat, TextInput } from "forge:ui";
import { createHost, type Host } from "../../../app/_lab/host.ts";
import type { Ready, Result } from "../../../app/_lab/protocol.ts";

export const ssr = false;
export const meta = { title: "Python Lab · CPython (Pyodide) · Next.RS", description: "CPython 3.14 (Pyodide WebAssembly) in a module worker, offline, in one HTML file." };

const EXAMPLES: Record<string, string> = {
  version: "import sys; print(sys.version)",
  sum: "sum(range(10))",
  stdlib: "import json, re, statistics, fractions, datetime\nwords = re.findall(r'[a-z]+', 'the quick brown fox jumps over the lazy dog')\nresult = {\n    'mean_len': statistics.mean(map(len, words)),\n    'third': str(fractions.Fraction(1, 3) + fractions.Fraction(1, 6)),\n    'epoch': datetime.datetime(2026, 12, 29).isoformat(),\n}",
  error: "def area(r):\n    return 3.14159 * r * r\n\nprint(area(2))\nprint(area('two'))  # TypeError on line 2, called from line 5",
  loop: "# Cancel terminates the worker and boots a fresh CPython (no SharedArrayBuffer interrupt on file://).\nn = 0\nwhile True:\n    n += 1",
};

const ms = (v: number) => (v < 10 ? `${v.toFixed(2)} ms` : `${v.toFixed(0)} ms`);

export default function PyodideLab() {
  const host = useRef<Host | null>(null);
  const [ready, setReady] = useState<Ready | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [restarts, setRestarts] = useState(0);

  useEffect(() => {
    const h = createHost((onMessage, onError) => {
      const w = new Worker(new URL("./py.worker.ts", import.meta.url), { type: "module" });
      w.onmessage = (event: MessageEvent<unknown>) => onMessage(event.data);
      w.onerror = (event) => { event.preventDefault(); onError(event.message || "The Python worker failed."); };
      return { postMessage: (m) => w.postMessage(m), terminate: () => w.terminate() };
    }, { onReady: setReady, onFatal: setFatal, onRestart: () => { setReady(null); setRestarts((n) => n + 1); } });
    host.current = h;
    return () => h.dispose();
  }, []);

  const [code, setCode] = useState(EXAMPLES.version);
  const [timeoutMs, setTimeoutMs] = useState(10_000);
  const [running, setRunning] = useState<number | null>(null);
  const [output, setOutput] = useState<{ kind: "stdout" | "stderr"; text: string }[]>([]);
  const [last, setLast] = useState<Result | null>(null);
  async function runCode() {
    const h = host.current;
    if (!h) return;
    setOutput([]);
    setLast(null);
    const job = h.run(code, { timeoutMs, maxOutputBytes: 32 * 1024, onOutput: (o) => setOutput((prev) => [...prev, { kind: o.type, text: o.text }]) });
    setRunning(job.id);
    const r = await job.result;
    setRunning(null);
    setLast(r);
  }

  return (
    <main>
      <Container>
        <Stack gap="lg">
          <PageHeader
            title="Python Lab · CPython"
            description="CPython itself, compiled to WebAssembly by Pyodide, running in a worker inside this one HTML file with its standard library. No server, no network, no packages beyond the stdlib."
            eyebrow={<Badge tone={ready ? "success" : fatal ? "danger" : "neutral"} dot data-testid="interpreter">{ready ? ready.interpreter : fatal ? "Python failed to start" : "Starting CPython (Pyodide)…"}</Badge>}
          />
          {fatal && <Alert tone="danger" title="Python is unavailable">{fatal}</Alert>}
          <Grid columns={3}>
            <Stat label="Interpreter boot" value={ready ? ms(ready.bootMs) : "…"} hint={ready ? `${(ready.wasmBytes / 1048576).toFixed(1)} MB wasm, embedded` : undefined} />
            <Stat label="Worker restarts" value={String(restarts)} hint="after cancel or timeout" />
            <Stat label="Last run" value={last ? ms(last.ms) : "…"} hint={last ? `${last.outputBytes} bytes of output` : undefined} />
          </Grid>
          <Card>
            <CardHeader>
              <CardTitle>Python console</CardTitle>
              <CardDescription>The value of the last expression is shown, or set <code>result</code> to return JSON. Output is capped at 32 KB; Cancel or the timeout terminates the worker and boots a fresh interpreter.</CardDescription>
            </CardHeader>
            <CardContent>
              <Stack gap="md">
                <Row>
                  <Select label="Example" value="" onChange={(e) => { const ex = EXAMPLES[e.target.value]; if (ex) setCode(ex); }}>
                    <option value="">Load an example…</option>
                    <option value="version">sys.version</option>
                    <option value="sum">sum(range(10))</option>
                    <option value="stdlib">Standard library + JSON result</option>
                    <option value="error">Error with a line number</option>
                    <option value="loop">Infinite loop (try Cancel)</option>
                  </Select>
                  <TextInput label="Timeout (ms)" type="number" min={100} max={120000} value={timeoutMs} onChange={(e) => setTimeoutMs(Math.min(120_000, Math.max(100, Math.floor(Number(e.target.value) || 100))))} />
                </Row>
                <textarea className="lab-code" spellCheck={false} aria-label="Python code" value={code} onChange={(e) => setCode(e.target.value)} />
                <Row>
                  {running !== null
                    ? <Button variant="danger" onClick={() => host.current?.cancel(running)}>Cancel</Button>
                    : <Button onClick={runCode} disabled={!ready}>Run</Button>}
                  {last && <Badge tone={last.ok ? "success" : last.error?.type === "Interrupted" ? "warning" : "danger"} data-testid="run-status">{last.ok ? `ok · ${ms(last.ms)}` : last.error?.type ?? "error"}</Badge>}
                  {last?.truncated && <Badge tone="warning">output truncated</Badge>}
                </Row>
                {last?.error && <Alert tone={last.error.type === "Interrupted" ? "warning" : "danger"} title={`${last.error.type}${last.error.line ? ` on line ${last.error.line}` : ""}`}>{last.error.message || "(no message)"}</Alert>}
                {output.length > 0 && <pre className="lab-out" data-testid="output">{output.map((o, i) => <span key={i} className={o.kind === "stderr" ? "err" : undefined}>{o.text}</span>)}</pre>}
                {last?.ok && last.value !== null && <pre className="lab-out lab-mono" data-testid="value">{JSON.stringify(last.value, null, 2)}</pre>}
              </Stack>
            </CardContent>
          </Card>
        </Stack>
      </Container>
    </main>
  );
}
