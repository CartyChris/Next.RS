// Connected mode: sends the routed (redacted) snippets to a hosted model through forge:ai.
// Loaded only by server/static builds; the offline single-html page never imports this file.
import { useRef, useState } from "react";
import { chat, type Provider } from "forge:ai";
import { Alert, Button, Card, CardContent, Select, Stack, Text, TextInput } from "forge:ui";
import { redact } from "./redact.js";

const PROVIDERS: Provider[] = ["openai", "anthropic", "gemini", "ollama"];
const isProvider = (v: string): v is Provider => PROVIDERS.some((p) => p === v);

export default function Connected({ routed }: { routed: { text: string; label: string }[] }) {
  const [provider, setProvider] = useState<Provider>("openai");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [reply, setReply] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);

  async function ask() {
    setBusy(true);
    setReply("");
    setError(null);
    abort.current = new AbortController();
    const lines = routed.map((r, i) => `${i + 1}. [${r.label}] ${redact(r.text)}`).join("\n");
    try {
      for await (const ev of chat({
        provider, model, apiKey: apiKey || undefined, signal: abort.current.signal,
        system: "Each snippet was routed offline to a tool label. Say briefly how you would handle each one.",
        messages: [{ role: "user", content: lines }],
      })) {
        if (ev.type === "text") setReply((t) => t + ev.text);
      }
    } catch (e) {
      if (!abort.current.signal.aborted) setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Card>
      <CardContent>
        <Stack gap="sm">
          <Text tone="muted" size="sm">Redacted snippets and their labels are sent to the provider you choose. The key stays in this tab's memory.</Text>
          <Select label="Provider" value={provider} onChange={(e) => { if (isProvider(e.target.value)) setProvider(e.target.value); }}>
            {PROVIDERS.map((p) => <option key={p} value={p}>{p}</option>)}
          </Select>
          <TextInput label="Model" value={model} onChange={(e) => setModel(e.target.value)} placeholder="model id" />
          <TextInput label="API key" type="password" autoComplete="off" value={apiKey} onChange={(e) => setApiKey(e.target.value)} />
          {busy
            ? <Button variant="secondary" onClick={() => abort.current?.abort()}>Stop</Button>
            : <Button onClick={ask} disabled={routed.length === 0 || !model}>Ask hosted model</Button>}
          {error && <Alert tone="danger" title="Connected mode failed">{error}</Alert>}
          {reply && <Text className="harness-reply">{reply}</Text>}
        </Stack>
      </CardContent>
    </Card>
  );
}
