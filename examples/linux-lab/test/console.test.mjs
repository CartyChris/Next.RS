import { test } from "node:test";
import assert from "node:assert/strict";
import { cap, parseHealth, parseReport, splitConsole, stripAnsi } from "../app/_linux/console.ts";

test("escapes are removed and kernel lines go to the boot log", () => {
  assert.equal(stripAnsi("\x1b[33mbase\x1b[0m ~ # \x1b[6n"), "base ~ # ");
  const a = splitConsole("", "[    0.0659] No soundcards found.\r\nunkernel base shell\r\n\x1b[33mbase\x1b[0m ~ # \x1b[6n");
  assert.deepEqual(a, { kernel: ["[    0.0659] No soundcards found."], shell: "unkernel base shell\nbase ~ # ", rest: "" });
  // A line that may still become a kernel line waits for its newline.
  const b = splitConsole("", "[    0.18");
  assert.deepEqual(b, { kernel: [], shell: "", rest: "[    0.18" });
  assert.deepEqual(splitConsole(b.rest, "6781] reboot: Power down\n"), { kernel: ["[    0.186781] reboot: Power down"], shell: "", rest: "" });
});

test("report and health parse the guest's output", () => {
  const report = "Linux version 7.3.8+ (unkernel@unkernel)\n@@\naarch64\n@@\n(none: the base shell has no /etc/os-release)\n";
  assert.deepEqual(parseReport(report), { version: "Linux version 7.3.8+ (unkernel@unkernel)", machine: "aarch64", osRelease: "(none: the base shell has no /etc/os-release)" });
  assert.equal(parseReport("no markers"), null);
  assert.deepEqual(parseHealth("12.50 0.00\nMemTotal:         246972 kB\nMemAvailable:     237844 kB\n"), { uptimeS: 12.5, memTotalKiB: 246972, memAvailableKiB: 237844 });
  assert.equal(parseHealth("MemTotal: 1 kB\n"), null);
});

test("long output keeps its tail from a line start", () => {
  assert.equal(cap("one\ntwo\nthree\n", 9), "three\n");
  assert.equal(cap("short", 10), "short");
});
