import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Alert, Badge, Button, Card, CardContent, CardDescription, CardHeader, CardTitle, Container, Grid, PageHeader, Row, Select, Stack, Stat, Text, TextInput } from "forge:ui";
import { cap, HEALTH_COMMAND, parseHealth, parseReport, REPORT_COMMAND, splitConsole } from "./_linux/console.ts";
import { imageKind } from "./_linux/blockdev.ts";
import { generateLevel, loadLevelCheck, renderLevel, type Generated, type LevelCheck } from "./_linux/level.ts";
import { guestFileName, guestPath, shellQuote } from "./_linux/protocol.ts";
import type { LinuxSession } from "./_linux/session.ts";

export const ssr = false;
export const meta = {
  title: "Linux Lab · Next.RS",
  description: "A Linux 7.3 kernel with a BusyBox shell, emulated as aarch64 in WebAssembly, inside one offline HTML file.",
};

type Phase = "idle" | "loading" | "booting" | "running" | "stopping";
type Distro = "busybox" | "alpine" | "debian";
type Report = { version: string; machine: string; osRelease: string };
type Health = { uptimeS: number; memTotalKiB: number; memAvailableKiB: number };

const DISTROS: { id: Distro; label: string }[] = [
  { id: "busybox", label: "BusyBox base (embedded in this file)" },
  { id: "alpine", label: "Alpine 3.24: needs a local image file" },
  { id: "debian", label: "Debian 13: needs a local image file" },
];
const SIZES: Record<string, [number, number]> = { "16 × 10": [16, 10], "32 × 20": [32, 20], "64 × 64": [64, 64] };
const MAX_LOG = 20000;
const MAX_TERM = 60000;

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const mib = (kib: number) => `${(kib / 1024).toFixed(0)} MiB`;

export default function LinuxLab() {
  const session = useRef<LinuxSession | null>(null);
  const kernel = useRef<ArrayBuffer | null>(null);
  const levelcheck = useRef<LevelCheck | null>(null);
  const pending = useRef("");
  const termEnd = useRef<HTMLPreElement | null>(null);
  const termRegion = useRef<HTMLDivElement | null>(null);
  const [phase, setPhase] = useState<Phase>("idle");
  const [distro, setDistro] = useState<Distro>("busybox");
  const [image, setImage] = useState<File | null>(null);
  const [memory, setMemory] = useState("256");
  const [log, setLog] = useState("");
  const [term, setTerm] = useState("");
  const [line, setLine] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [report, setReport] = useState<Report | null>(null);
  const [health, setHealth] = useState<Health | null>(null);
  const [files, setFiles] = useState<string | null>(null);
  const [exportPath, setExportPath] = useState("/tmp/notes.txt");
  const [download, setDownload] = useState<{ url: string; name: string } | null>(null);
  const [seed, setSeed] = useState("42");
  const [size, setSize] = useState("16 × 10");
  const [level, setLevel] = useState<Generated | null>(null);
  const [busy, setBusy] = useState(false);

  const addLog = useCallback((text: string) => setLog((l) => cap(`${l}${text}\n`, MAX_LOG)), []);

  // A block body: newer Chromium returns a Promise from scrollIntoView, and React would call
  // an effect's return value as its cleanup.
  useEffect(() => { termEnd.current?.scrollIntoView({ block: "nearest" }); }, [term]);
  useEffect(() => () => { if (download) URL.revokeObjectURL(download.url); }, [download]);
  useEffect(() => () => { void session.current?.stop(); }, []);

  // Health every 3 s while the guest runs.
  useEffect(() => {
    if (phase !== "running") return;
    const tick = () => {
      session.current?.exec(HEALTH_COMMAND).then((r) => setHealth(parseHealth(r.stdout)), () => {});
    };
    tick();
    const timer = setInterval(tick, 3000);
    return () => clearInterval(timer);
  }, [phase]);

  const boot = useCallback(async () => {
    setError(null);
    setReport(null);
    setHealth(null);
    setLevel(null);
    if (distro !== "busybox" && !image) {
      setError(`Pick a local ${distro === "alpine" ? "Alpine .erofs" : "Debian .ext4"} image first. Nothing is downloaded.`);
      return;
    }
    try {
      setPhase("loading");
      const lab = await import("./_linux/session.ts");
      if (!kernel.current) {
        addLog("forge: decoding the embedded kernel bundle (gzip, DecompressionStream)…");
        const t0 = performance.now();
        const { KERNEL_GZ } = await import("./_linux/payload.ts");
        kernel.current = await lab.inflateKernel(KERNEL_GZ);
        addLog(`forge: ${(kernel.current.byteLength / 1048576).toFixed(1)} MiB of WebAssembly in ${Math.round(performance.now() - t0)} ms`);
      }
      if (!levelcheck.current) {
        const { default: url } = await import("forge:wasm/levelcheck");
        levelcheck.current = await loadLevelCheck(await (await fetch(url)).arrayBuffer());
      }
      const s = new lab.LinuxSession({
        progress: (stage) => addLog(`forge: ${stage}`),
        booted: (ms) => {
          addLog(`forge: kernel running after ${ms} ms`);
          setPhase("running");
          s.exec(REPORT_COMMAND).then((r) => setReport(parseReport(r.stdout)), (e: unknown) => addLog(`forge: report failed: ${errorText(e)}`));
        },
        output: (text) => {
          const split = splitConsole(pending.current, text);
          pending.current = split.rest;
          if (split.kernel.length) addLog(split.kernel.join("\n"));
          if (split.shell) setTerm((t) => cap(t + split.shell, MAX_TERM));
        },
        exited: (code, reason, forced) => {
          addLog(`forge: guest ${forced ? "force-stopped" : "exited"} (${reason}${code === null ? "" : `, code ${code}`})`);
          setPhase("idle");
          setHealth(null);
        },
        error: (message) => setError(message),
      });
      session.current = s;
      setTerm("");
      pending.current = "";
      setPhase("booting");
      s.boot(kernel.current.slice(0), Number(memory), distro === "busybox" ? null : image);
    } catch (e) {
      setError(errorText(e));
      setPhase("idle");
    }
  }, [addLog, distro, image, memory]);

  const stop = useCallback(async () => {
    const s = session.current;
    if (!s) return;
    setPhase("stopping");
    const { forced } = await s.stop();
    if (forced) addLog("forge: the guest did not exit within 5 s; its worker was terminated");
  }, [addLog]);

  const reboot = useCallback(async () => {
    await stop();
    await boot();
  }, [boot, stop]);

  const onKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      termRegion.current?.focus();
      return;
    }
    // Enter while an IME is composing confirms the composition, not the line.
    if (e.key !== "Enter" || e.nativeEvent.isComposing || e.keyCode === 229) return;
    e.preventDefault();
    session.current?.input(`${line}\n`);
    setLine("");
  };

  const importFile = async (file: File) => {
    const name = guestFileName(file.name);
    const s = session.current;
    if (!name || !s) return setFiles("That file name cannot be used in the guest.");
    try {
      const r = await s.exec(`cat > ${shellQuote(`/root/${name}`)} && wc -c < ${shellQuote(`/root/${name}`)}`, { input: new Uint8Array(await file.arrayBuffer()) });
      setFiles(r.exitCode === 0 ? `Copied to /root/${name} (${r.stdout.trim()} bytes in the guest).` : `Import failed: ${r.stderr.trim()}`);
    } catch (e) {
      setFiles(`Import failed: ${errorText(e)}`);
    }
  };

  const exportFile = async () => {
    const path = guestPath(exportPath);
    const s = session.current;
    if (!path || !s) return setFiles("Give an absolute guest path without `..`.");
    try {
      const r = await s.exec(`cat -- ${shellQuote(path)}`, { binary: true });
      if (r.exitCode !== 0 || !r.bytes) return setFiles(`Export failed: ${r.stderr.trim() || `exit ${r.exitCode}`}`);
      if (download) URL.revokeObjectURL(download.url);
      const bytes = new Uint8Array(r.bytes);
      setDownload({ url: URL.createObjectURL(new Blob([bytes])), name: path.split("/").pop() || "file" });
      setFiles(`${bytes.length} bytes read from ${path}.`);
    } catch (e) {
      setFiles(`Export failed: ${errorText(e)}`);
    }
  };

  const makeLevel = async () => {
    const s = session.current;
    const check = levelcheck.current;
    const n = Number(seed);
    if (!s || !check || !Number.isInteger(n) || n < 0 || n > 2147483647) return setError("Seed: a whole number from 0 to 2147483647.");
    const [w, h] = SIZES[size] ?? [16, 10];
    setBusy(true);
    try {
      setLevel(await generateLevel((command, signal) => s.exec(command, { signal }), check, n, w, h));
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const running = phase === "running";
  return (
    <Container size="wide">
      <Stack gap="lg">
        <PageHeader
          eyebrow="Next.RS · forge:linux"
          title="Linux Lab"
          description="A Linux 7.3 kernel and a BusyBox shell, emulated as aarch64 in WebAssembly, inside this one HTML file. It runs offline and has no network device."
          actions={<Badge tone={running ? "success" : "neutral"} dot>{running ? "running" : phase === "idle" ? "stopped" : phase}</Badge>}
        />
        {error && <Alert tone="danger" title="Linux Lab" live="polite">{error}</Alert>}
        <Grid columns={3} gap="md">
          <Card>
            <CardHeader>
              <CardTitle>Machine</CardTitle>
              <CardDescription>Engine: unkernel 0.3.0 · aarch64 (kwemu JIT) · 1 CPU · no network</CardDescription>
            </CardHeader>
            <CardContent>
              <Stack gap="sm">
                <Select label="Distribution" value={distro} disabled={phase !== "idle"} onChange={(e) => {
                  const d = DISTROS.find((x) => x.id === e.target.value);
                  if (d) setDistro(d.id);
                }}>
                  {DISTROS.map((d) => <option key={d.id} value={d.id}>{d.label}</option>)}
                </Select>
                {distro !== "busybox" && (
                  <TextInput type="file" label="Local image file" description="Read from this device as a read-only disk; never uploaded." accept=".erofs,.ext4,.img" disabled={phase !== "idle"}
                    onChange={(e) => {
                      const f = e.target.files?.[0] ?? null;
                      setImage(f && imageKind(f.name) ? f : null);
                      if (f && !imageKind(f.name)) setError("Pick an .erofs or .ext4 image.");
                    }} />
                )}
                <Select label="Guest memory" value={memory} disabled={phase !== "idle"} onChange={(e) => setMemory(e.target.value)}>
                  {["256", "512", "1024"].map((m) => <option key={m} value={m}>{m} MiB</option>)}
                </Select>
                <Row gap="sm" wrap>
                  <Button onClick={() => void boot()} disabled={phase !== "idle"} loading={phase === "loading" || phase === "booting"}>Boot</Button>
                  <Button variant="secondary" onClick={() => void stop()} disabled={!running && phase !== "booting"}>Stop</Button>
                  <Button variant="ghost" onClick={() => void reboot()} disabled={!running}>Reboot</Button>
                </Row>
                <Text size="sm" tone="muted">Stop waits up to 5 s for the guest, then terminates its worker.</Text>
              </Stack>
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle>Health</CardTitle><CardDescription>/proc/uptime and /proc/meminfo, every 3 s</CardDescription></CardHeader>
            <CardContent>
              <Grid columns={3} gap="sm">
                <Stat label="Uptime" value={health ? `${health.uptimeS.toFixed(0)} s` : "–"} />
                <Stat label="Memory" value={health ? mib(health.memTotalKiB) : "–"} />
                <Stat label="Available" value={health ? mib(health.memAvailableKiB) : "–"} />
              </Grid>
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle>Guest report</CardTitle><CardDescription>/proc/version, uname -m, /etc/os-release</CardDescription></CardHeader>
            <CardContent>
              {report ? (
                <dl className="lab-report">
                  <dt>Kernel</dt><dd>{report.version}</dd>
                  <dt>Machine</dt><dd>{report.machine}</dd>
                  <dt>os-release</dt><dd>{report.osRelease}</dd>
                </dl>
              ) : <Text tone="muted">Boot to read it from the guest.</Text>}
            </CardContent>
          </Card>
        </Grid>
        <Card>
          <CardHeader>
            <CardTitle>Terminal</CardTitle>
            <CardDescription>The guest console (hvc0). Enter sends the line; Escape leaves the terminal.</CardDescription>
          </CardHeader>
          <CardContent>
            <div className="lab-term" ref={termRegion} tabIndex={-1} aria-label="Guest console output">
              <pre>{term || (phase === "idle" ? "Press Boot to start the guest." : "")}<span ref={termEnd} /></pre>
            </div>
            <Row gap="sm">
              <TextInput className="lab-line" label="Command" value={line} disabled={!running} autoComplete="off" spellCheck={false}
                onChange={(e) => setLine(e.target.value)} onKeyDown={onKey} />
              <Button variant="soft" disabled={!running} onClick={() => session.current?.input("\x03")}>Ctrl-C</Button>
            </Row>
          </CardContent>
        </Card>
        <Grid columns={2} gap="md">
          <Card>
            <CardHeader>
              <CardTitle>Level from the guest</CardTitle>
              <CardDescription>A BusyBox script (seq, awk) generates a seeded level; the Rust levelcheck module validates it before use.</CardDescription>
            </CardHeader>
            <CardContent>
              <Stack gap="sm">
                <Row gap="sm" wrap>
                  <TextInput label="Seed" inputMode="numeric" value={seed} onChange={(e) => setSeed(e.target.value)} />
                  <Select label="Size" value={size} onChange={(e) => setSize(e.target.value)}>
                    {Object.keys(SIZES).map((s) => <option key={s}>{s}</option>)}
                  </Select>
                  <Button onClick={() => void makeLevel()} disabled={!running || busy} loading={busy}>Generate</Button>
                </Row>
                {level && (
                  <>
                    <Text size="sm">
                      {level.source === "guest" ? `From the guest in ${level.ms} ms, checked by levelcheck.` : `JS fallback (${level.reason}).`}
                      {` ${level.level.walls.length} walls, ${level.level.gems.length} gems.`}
                    </Text>
                    <pre className="lab-level" aria-label="Level map: # wall, * gem, S start, E exit">{renderLevel(level.level)}</pre>
                  </>
                )}
              </Stack>
            </CardContent>
          </Card>
          <Card>
            <CardHeader><CardTitle>Files</CardTitle><CardDescription>Copy a file into /root, or save a guest file to this device.</CardDescription></CardHeader>
            <CardContent>
              <Stack gap="sm">
                <TextInput type="file" label="Import into /root" disabled={!running} onChange={(e) => { const f = e.target.files?.[0]; if (f) void importFile(f); }} />
                <Row gap="sm" align="end">
                  <TextInput label="Guest path" value={exportPath} onChange={(e) => setExportPath(e.target.value)} spellCheck={false} />
                  <Button variant="secondary" disabled={!running} onClick={() => void exportFile()}>Export</Button>
                </Row>
                {download && <a className="lab-download" href={download.url} download={download.name}>Save {download.name}</a>}
                {files && <Text size="sm" role="status">{files}</Text>}
              </Stack>
            </CardContent>
          </Card>
        </Grid>
        <Card>
          <CardHeader><CardTitle>Boot log</CardTitle><CardDescription>Kernel messages and Forge's own steps</CardDescription></CardHeader>
          <CardContent><pre className="lab-log">{log || "Nothing yet."}</pre></CardContent>
        </Card>
        <Card variant="ghost">
          <CardHeader><CardTitle as="h3">Licences</CardTitle></CardHeader>
          <CardContent>
            <ul className="lab-licences">
              <li>Linux 7.3 kernel with the arch/wasm port: GPL-2.0-only. Source: kernel.org (stable 7.3) and github.com/pithings/unkernel (kernel/patches).</li>
              <li>BusyBox 1.37.0 (Alpine busybox-static, aarch64): GPL-2.0-only. Source: busybox.net and Alpine aports (main/busybox).</li>
              <li>unkernel guest tools (kw layer): GPL-2.0-or-later. Source: github.com/pithings/unkernel (guest/).</li>
              <li>unkernel SDK (the JavaScript that runs the kernel): MIT, Copyright (c) 2026 Pooya Parsa. Source: github.com/pithings/unkernel.</li>
              <li>This page: MIT (Next.RS). The kernel and BusyBox are embedded unmodified from the unkernel 0.3.0-261211-8c60aa6 npm package; see LICENSES.md and SOURCES.md next to this example.</li>
            </ul>
          </CardContent>
        </Card>
      </Stack>
    </Container>
  );
}
