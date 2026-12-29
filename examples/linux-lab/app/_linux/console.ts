// Console text for display: kernel log lines apart from the shell, escapes removed.

/** Removes CSI and OSC escape sequences and carriage returns. */
export const stripAnsi = (s: string): string =>
  s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\x1b\][^\x07]*\x07/g, "").replace(/\r/g, "");

const KERNEL_LINE = /^\[\s*\d+\.\d+\]/;

/** Splits complete lines into kernel log lines and everything else; returns the unfinished tail. */
export function splitConsole(pending: string, chunk: string): { kernel: string[]; shell: string; rest: string } {
  const text = pending + stripAnsi(chunk);
  const lines = text.split("\n");
  const rest = lines.pop() ?? "";
  const kernel: string[] = [];
  let shell = "";
  for (const line of lines) {
    if (KERNEL_LINE.test(line)) kernel.push(line);
    else shell += `${line}\n`;
  }
  // A prompt has no newline: show it now unless it might still become a kernel line.
  if (rest && !rest.startsWith("[")) return { kernel, shell: shell + rest, rest: "" };
  return { kernel, shell, rest };
}

/** Keeps the last `max` characters, cut at a line start. */
export function cap(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.indexOf("\n", text.length - max);
  return cut < 0 ? text.slice(-max) : text.slice(cut + 1);
}

/** The guest report: /proc/version, uname -m and /etc/os-release, split by marker lines. */
export const REPORT_COMMAND = "cat /proc/version; echo @@; uname -m; echo @@; cat /etc/os-release 2>/dev/null || echo '(none: the base shell has no /etc/os-release)'";

export function parseReport(stdout: string): { version: string; machine: string; osRelease: string } | null {
  const parts = stdout.split("@@\n");
  if (parts.length !== 3) return null;
  return { version: parts[0].trim(), machine: parts[1].trim(), osRelease: parts[2].trim() };
}

export const HEALTH_COMMAND = "cat /proc/uptime; grep -E '^(MemTotal|MemAvailable):' /proc/meminfo";

export function parseHealth(stdout: string): { uptimeS: number; memTotalKiB: number; memAvailableKiB: number } | null {
  const up = stdout.match(/^(\d+(?:\.\d+)?)\s/m);
  const total = stdout.match(/^MemTotal:\s+(\d+) kB$/m);
  const avail = stdout.match(/^MemAvailable:\s+(\d+) kB$/m);
  if (!up || !total || !avail) return null;
  return { uptimeS: Number(up[1]), memTotalKiB: Number(total[1]), memAvailableKiB: Number(avail[1]) };
}
