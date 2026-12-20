// Connected voice (LiveKit). Client-only: livekit-client is imported dynamically inside an effect,
// so SSR/QuickJS never loads it, and the offline single-html build compiles it out entirely.
import { useEffect, useRef, useState } from "react";
import type { Room } from "livekit-client";
import { Alert, Badge, Button, Card, CardContent, Container, PageHeader, Row, Stack, Text, TextInput } from "forge:ui";

export const meta = { title: "AI Studio · Connected voice" };

/** Capabilities that stay off in this example (the token grants microphone publishing only). */
const CAPABILITIES = { microphone: true, camera: false, screenShare: false, speechModels: false } as const;
const INTERRUPT_TOPIC = "lk.agent.interrupt";

type Phase = "idle" | "connecting" | "connected" | "error";
type Grant = { token: string; url: string };

function isGrant(v: unknown): v is Grant {
  return typeof v === "object" && v !== null && typeof Reflect.get(v, "token") === "string" && typeof Reflect.get(v, "url") === "string";
}

export default function VoicePage() {
  if (import.meta.env.TARGET === "single-html") {
    return (
      <main>
        <Container>
          <Alert tone="warning" title="Needs a server">Connected voice issues LiveKit tokens from a server route; it is not part of the offline build. Run <code>forge dev</code>.</Alert>
        </Container>
      </main>
    );
  }
  return <Voice />;
}

function Voice() {
  const [session, setSession] = useState("");
  const [room, setRoomName] = useState("studio");
  const [micWanted, setMicWanted] = useState(false);
  const [attempt, setAttempt] = useState(0); // >0 while a connection should exist
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [agentAudio, setAgentAudio] = useState(0);
  const roomRef = useRef<Room | null>(null);
  const audioRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    // Constant-folded per build: the server (SSR) and single-html bundles drop the import entirely.
    const loadLiveKit = import.meta.env.SSR || import.meta.env.TARGET === "single-html" ? null : () => import("livekit-client");
    if (attempt === 0 || !loadLiveKit) return;
    let cancelled = false;
    let active: Room | null = null;
    const elements: HTMLMediaElement[] = [];
    setPhase("connecting");
    setError(null);
    (async () => {
      const res = await fetch("/api/livekit/token", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${session}` },
        body: JSON.stringify({ room }),
      });
      const body: unknown = await res.json().catch(() => null);
      if (!res.ok || !isGrant(body)) throw new Error(res.status === 401 ? "Session rejected (401)" : `Token request failed (${res.status})`);
      const lk = await loadLiveKit();
      if (cancelled) return;
      const r = new lk.Room({ adaptiveStream: true, dynacast: true });
      active = r;
      roomRef.current = r;
      r.on(lk.RoomEvent.TrackSubscribed, (track) => {
        if (track.kind !== lk.Track.Kind.Audio) return;
        const el = track.attach();
        elements.push(el);
        audioRef.current?.appendChild(el);
        setAgentAudio((n) => n + 1);
      });
      r.on(lk.RoomEvent.TrackUnsubscribed, (track) => {
        for (const el of track.detach()) el.remove();
        setAgentAudio((n) => Math.max(0, n - 1));
      });
      r.on(lk.RoomEvent.Disconnected, () => { if (!cancelled) setPhase("idle"); });
      await r.connect(body.url, body.token);
      if (cancelled) return;
      if (micWanted) await r.localParticipant.setMicrophoneEnabled(true);
      setPhase("connected");
    })().catch((e: unknown) => {
      if (cancelled) return;
      setPhase("error");
      setError(e instanceof Error ? e.message : String(e));
    });
    return () => {
      // Disconnect or unmount: stop local tracks, detach remote audio, leave the room.
      cancelled = true;
      roomRef.current = null;
      if (active) {
        for (const pub of active.localParticipant.trackPublications.values()) pub.track?.stop();
        void active.disconnect(true);
      }
      for (const el of elements) el.remove();
      setAgentAudio(0);
    };
    // micWanted is read at connect time only; toggling later goes through enableMic().
  }, [attempt]);

  async function enableMic() {
    setMicWanted(true);
    const r = roomRef.current;
    if (r) await r.localParticipant.setMicrophoneEnabled(true).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)));
  }

  async function interrupt() {
    const r = roomRef.current;
    if (!r) return;
    // Silence agent playback locally right away, then tell the agent to stop speaking.
    const els = audioRef.current ? Array.from(audioRef.current.querySelectorAll("audio")) : [];
    for (const el of els) el.muted = true;
    setTimeout(() => { for (const el of els) el.muted = false; }, 750);
    await r.localParticipant.publishData(new TextEncoder().encode(JSON.stringify({ type: "interrupt" })), { reliable: true, topic: INTERRUPT_TOPIC });
  }

  const connected = phase === "connected";
  return (
    <main>
      <Container>
        <Stack gap="lg">
          <PageHeader
            title="Connected voice"
            description="Talk to a separately operated LiveKit agent. The server issues a 10-minute room token for an authenticated session; the API secret never reaches this page."
            eyebrow={<Badge tone={connected ? "success" : "neutral"} dot>{connected ? "Connected · LiveKit" : "Connected mode · needs a server"}</Badge>}
          />
          <Card>
            <CardContent>
              <Stack gap="sm">
                <TextInput label="Demo session token" type="password" autoComplete="off" value={session} onChange={(e) => setSession(e.target.value)} />
                <TextInput label="Room" value={room} onChange={(e) => setRoomName(e.target.value)} />
                <Row>
                  <Button variant="secondary" onClick={enableMic} disabled={micWanted && (connected || phase === "idle")}>{micWanted ? "Microphone enabled" : "Enable microphone"}</Button>
                  {attempt > 0 && phase !== "error"
                    ? <Button variant="danger" onClick={() => { setAttempt(0); setPhase("idle"); }}>Disconnect</Button>
                    : <Button onClick={() => setAttempt((n) => n + 1)} disabled={!session}>Connect</Button>}
                  <Button variant="ghost" onClick={interrupt} disabled={!connected}>Interrupt</Button>
                </Row>
                <Text size="sm" tone="muted">
                  Phase: {phase} · agent audio tracks: {agentAudio} · camera {CAPABILITIES.camera ? "on" : "off"}, screen share {CAPABILITIES.screenShare ? "on" : "off"}, speech models {CAPABILITIES.speechModels ? "on" : "off"}
                </Text>
                {error && <Alert tone="danger" live="polite" title="Voice">{error}</Alert>}
              </Stack>
            </CardContent>
          </Card>
          <div ref={audioRef} hidden />
          <a href="/">← Effect workflow</a>
        </Stack>
      </Container>
    </main>
  );
}
