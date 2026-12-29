import { useEffect, useRef, useState } from "react";
import { Effect, Exit } from "effect";
import { chat } from "forge:ai";
import { Alert, Badge, Button, Card, CardContent, CardHeader, CardTitle, Container, PageHeader, Progress, Row, Stack, Text, TextInput } from "forge:ui";
import { CONCURRENCY, failureOf, parseCheckpoint, runWorkflow, type Checkpoint, type Doc, type Provider } from "./_flow/workflow";

export const meta = { title: "AI Studio · Effect workflow" };

const STORE = "ai-studio.checkpoint.v1";
const DOCS: Doc[] = [
  { id: "brief", title: "Launch brief", text: "The offline build ships as one HTML file with no network access and a strict CSP." },
  { id: "notes", title: "Meeting notes", text: "We agreed to cap model concurrency at two and to never retry provider calls automatically." },
  { id: "bug", title: "Bug report", text: "Interrupting a long job left a stream open; finalizers now abort the fetch." },
  { id: "spec", title: "Checkpoint spec", text: "Completed item ids and outputs are saved as versioned JSON so a job resumes where it stopped." },
  { id: "voice", title: "Voice plan", text: "Connected voice uses LiveKit with a short-lived server token and an explicit microphone button." },
];

// forge:ai's real offline mock model, streamed word by word; the abort signal stops it.
const mockProvider = (delay: number): Provider =>
  async function* (prompt, signal) {
    for await (const ev of chat({ provider: "mock", messages: [{ role: "user", content: prompt }], delay, signal })) {
      if (ev.type === "text") yield ev.text;
    }
  };

type State = "queued" | "streaming" | "done" | "failed" | "interrupted";

function loadCheckpoint(): Checkpoint | undefined {
  try {
    const raw = localStorage.getItem(STORE);
    return raw ? parseCheckpoint(raw) : undefined;
  } catch {
    return undefined;
  }
}

export default function Studio() {
  const [checkpoint, setCheckpoint] = useState<Checkpoint | undefined>(undefined);
  const [states, setStates] = useState<Record<string, State>>({});
  const [text, setText] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [timeoutMs, setTimeoutMs] = useState("4000");
  const [delay, setDelay] = useState("60");
  const abort = useRef<AbortController | null>(null);

  useEffect(() => {
    const cp = loadCheckpoint();
    if (cp) {
      setCheckpoint(cp);
      setText(cp.done);
      setStates(Object.fromEntries(Object.keys(cp.done).map((id) => [id, "done"])));
    }
    return () => abort.current?.abort(); // unmount interrupts the fiber
  }, []);

  const save = (cp: Checkpoint | undefined) => {
    setCheckpoint(cp);
    try {
      if (cp) localStorage.setItem(STORE, JSON.stringify(cp));
      else localStorage.removeItem(STORE);
    } catch {
      // storage unavailable (e.g. file:// in some browsers): checkpoint stays in memory
    }
  };

  async function run() {
    setBusy(true);
    setError(null);
    const from = checkpoint;
    setStates(Object.fromEntries(DOCS.map((d) => [d.id, from?.done[d.id] !== undefined ? "done" : "queued"])));
    setText(Object.fromEntries(DOCS.map((d) => [d.id, from?.done[d.id] ?? ""])));
    const ac = new AbortController();
    abort.current = ac;
    const exit = await Effect.runPromiseExit(
      runWorkflow(DOCS, {
        provider: mockProvider(Math.max(0, Number(delay) || 0)),
        checkpoint: from,
        timeoutMs: Math.max(50, Number(timeoutMs) || 4000),
        onDelta: (id, piece) => {
          setStates((s) => (s[id] === "streaming" ? s : { ...s, [id]: "streaming" }));
          setText((t) => ({ ...t, [id]: (t[id] ?? "") + piece }));
        },
        onCheckpoint: (cp) => {
          save(cp);
          setStates((s) => {
            const next = { ...s };
            for (const id of Object.keys(cp.done)) next[id] = "done";
            return next;
          });
        },
      }),
      { signal: ac.signal },
    );
    abort.current = null;
    setBusy(false);
    if (Exit.isSuccess(exit)) return;
    const err = failureOf(exit);
    setStates((s) => Object.fromEntries(Object.entries(s).map(([id, st]) => [id, st === "done" ? st : err && err.id === id ? "failed" : "interrupted"])));
    setError(err ? `${err._tag}: ${err.message}` : null);
  }

  const doneCount = checkpoint ? DOCS.filter((d) => checkpoint.done[d.id] !== undefined).length : 0;
  const tone = (s: State | undefined) => (s === "done" ? "success" : s === "failed" ? "danger" : s === "interrupted" ? "warning" : s === "streaming" ? "accent" : "neutral");

  return (
    <main>
      <Container>
        <Stack gap="lg">
          <PageHeader
            title="AI Studio"
            description={`Summarises ${DOCS.length} documents with an Effect workflow: at most ${CONCURRENCY} streams at once, a per-item timeout, typed failures, structured cancellation and a resumable checkpoint.`}
            eyebrow={<Badge tone="success" dot data-testid="mode-badge">Effect 4.2.1 · forge:ai mock provider</Badge>}
          />
          <Card>
            <CardContent>
              <Row>
                <TextInput label="Per-item timeout (ms)" value={timeoutMs} onChange={(e) => setTimeoutMs(e.target.value)} inputMode="numeric" />
                <TextInput label="Mock delay per word (ms)" value={delay} onChange={(e) => setDelay(e.target.value)} inputMode="numeric" />
              </Row>
            </CardContent>
          </Card>
          <Row>
            {busy ? (
              <Button variant="danger" onClick={() => abort.current?.abort()} data-testid="interrupt">Interrupt</Button>
            ) : (
              <Button onClick={run} disabled={doneCount === DOCS.length} data-testid="run">{doneCount > 0 ? `Resume (${DOCS.length - doneCount} left)` : "Run"}</Button>
            )}
            <Button variant="secondary" disabled={busy || !checkpoint} onClick={() => { save(undefined); setStates({}); setText({}); setError(null); }}>Reset checkpoint</Button>
            {import.meta.env.TARGET !== "single-html" && <a href="/voice">Connected voice →</a>}
          </Row>
          {error && <Alert tone="danger" live="polite" title="Workflow failed">{error}</Alert>}
          <Progress label="Documents summarised" value={doneCount} max={DOCS.length} showValue />
          <ol className="studio-list" aria-label="Documents">
            {DOCS.map((d) => (
              <li key={d.id} className="studio-item" data-state={states[d.id] ?? "idle"}>
                <Stack gap="xs">
                  <Text as="strong">{d.title}</Text>
                  <Text size="sm" tone="muted">{d.text}</Text>
                </Stack>
                <Badge tone={tone(states[d.id])}>{states[d.id] ?? "idle"}</Badge>
                <p className="studio-out">{text[d.id] ?? ""}</p>
              </li>
            ))}
          </ol>
          <Card>
            <CardHeader><CardTitle as="h3">Checkpoint (v1)</CardTitle></CardHeader>
            <CardContent>
              <pre className="studio-pre" data-testid="checkpoint">{checkpoint ? JSON.stringify(checkpoint, null, 2) : "none yet"}</pre>
            </CardContent>
          </Card>
        </Stack>
      </Container>
    </main>
  );
}
