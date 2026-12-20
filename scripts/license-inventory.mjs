// Third-party license inventory: every package-lock.json under examples/ and packages/, plus the
// forge crate's Cargo graph. Writes docs/LICENSES-THIRD-PARTY.md (or the path in argv[2]).
// Usage: node scripts/license-inventory.mjs [output.md]
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const output = resolve(process.argv[2] ?? join(root, "docs/LICENSES-THIRD-PARTY.md"));
const COPYLEFT = /\b(AGPL|LGPL|GPL|MPL)(-[0-9.]+)?/i;

function lockfiles(dir) {
  const found = [];
  for (const name of readdirSync(dir)) {
    if (name === "node_modules" || name.startsWith(".")) continue;
    const path = join(dir, name);
    if (statSync(path).isDirectory()) found.push(...lockfiles(path));
    else if (name === "package-lock.json") found.push(path);
  }
  return found;
}

const text = (value) => typeof value === "string" ? value : Array.isArray(value) ? value.map((v) => text(v?.type ?? v)).join(" OR ") : value?.type ?? "";

function flags(license) {
  const out = [];
  if (!license || /^(UNKNOWN|UNLICENSED|SEE LICENSE)/i.test(license)) out.push("MISSING/UNKNOWN");
  const copyleft = license.match(new RegExp(COPYLEFT, "gi"));
  if (copyleft) {
    const permissive = license.split(/\s+OR\s+/i).some((alt) => !COPYLEFT.test(alt));
    out.push(`COPYLEFT (${[...new Set(copyleft.map((s) => s.toUpperCase()))].join(", ")})${permissive ? ", permissive alternative offered" : ""}`);
  }
  return out;
}

function npmInventory(lockPath) {
  const lock = JSON.parse(readFileSync(lockPath, "utf8"));
  const base = dirname(lockPath);
  const seen = new Map();
  for (const [key, entry] of Object.entries(lock.packages ?? {})) {
    if (key === "" || entry.link) continue;
    const name = entry.name ?? key.slice(key.lastIndexOf("node_modules/") + "node_modules/".length);
    let license = text(entry.license), source = "lockfile";
    if (!license) {
      const manifest = join(base, key, "package.json");
      if (existsSync(manifest)) {
        const pkg = JSON.parse(readFileSync(manifest, "utf8"));
        license = text(pkg.license ?? pkg.licenses);
        source = license ? "node_modules" : "none";
      } else source = "not installed";
    }
    const id = `${name}@${entry.version}`;
    if (!seen.has(id)) seen.set(id, { name, version: entry.version ?? "", license, source, dev: Boolean(entry.dev), flags: flags(license) });
  }
  return { version: lock.lockfileVersion, rows: [...seen.values()].sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version)) };
}

function cargoInventory() {
  const meta = JSON.parse(execFileSync("cargo", ["metadata", "--format-version", "1", "--locked"], { cwd: root, maxBuffer: 256 << 20, stdio: ["ignore", "pipe", "ignore"] }));
  const byId = new Map(meta.packages.map((p) => [p.id, p]));
  const nodes = new Map(meta.resolve.nodes.map((n) => [n.id, n]));
  const shipped = new Set(), all = new Set();
  const walk = (id, set) => {
    if (set.has(id)) return;
    set.add(id);
    for (const dep of nodes.get(id)?.deps ?? []) {
      const kinds = dep.dep_kinds.map((k) => k.kind);
      if (kinds.some((k) => k !== "dev")) walk(dep.pkg, set);
    }
  };
  walk(meta.resolve.root, shipped);
  // Dev-dependencies of the root only (tests); their own graphs are normal deps.
  all.add(meta.resolve.root);
  for (const dep of nodes.get(meta.resolve.root).deps) walk(dep.pkg, all);
  return [...all].filter((id) => id !== meta.resolve.root).map((id) => {
    const p = byId.get(id);
    const license = p.license ?? (p.license_file ? `file: ${p.license_file.split("/").pop()}` : "");
    return { name: p.name, version: p.version, license, source: "cargo metadata", dev: !shipped.has(id), flags: p.license_file && !p.license ? [] : flags(license) };
  }).sort((a, b) => a.name.localeCompare(b.name) || a.version.localeCompare(b.version));
}

const esc = (s) => String(s).replaceAll("|", "\\|");
function table(rows) {
  const lines = ["| Package | Version | License | Scope | Flags |", "|---|---|---|---|---|"];
  for (const r of rows) lines.push(`| ${esc(r.name)} | ${esc(r.version)} | ${esc(r.license || "—")}${r.source === "node_modules" ? " (from node_modules)" : ""} | ${r.dev ? "dev" : "runtime"} | ${r.flags.join("; ")} |`);
  return lines.join("\n");
}

const sections = [];
const flagged = [];
const cargo = cargoInventory();
for (const r of cargo) if (r.flags.length) flagged.push(`forge (Cargo) ${r.name}@${r.version}: ${r.license || "none"} (${r.flags.join("; ")})`);
sections.push(`## forge crate (Cargo.lock)\n\n${cargo.length} crates reachable from \`nextrs\` across all targets (\`cargo metadata --format-version 1 --locked\`). Scope \`dev\` means reachable only through dev-dependencies (tests), not shipped in the binary.\n\n${table(cargo)}`);

for (const path of [...lockfiles(join(root, "examples")), ...lockfiles(join(root, "packages"))].sort()) {
  const where = relative(root, dirname(path));
  const inv = npmInventory(path);
  for (const r of inv.rows) if (r.flags.length) flagged.push(`${where} ${r.name}@${r.version}: ${r.license || "none"} (${r.flags.join("; ")}${r.dev ? ", dev" : ""})`);
  sections.push(`## ${where}\n\n\`${relative(root, path)}\` (lockfile v${inv.version}), ${inv.rows.length} package${inv.rows.length === 1 ? "" : "s"}.\n\n${inv.rows.length ? table(inv.rows) : "No third-party packages."}`);
}

const doc = `# Third-party licenses

Generated by \`node scripts/license-inventory.mjs\` from the committed lockfiles; do not edit by hand. Regenerate after any dependency change.

- npm: every \`package-lock.json\` under \`examples/\` and \`packages/\` (\`packages\` entries; license from the lockfile, else from the installed \`node_modules/<pkg>/package.json\`). Packages are listed once per name and version per lockfile. Scope \`dev\` = devDependency, not part of a built page.
- Cargo: the forge crate's resolved graph.
- Flags: \`MISSING/UNKNOWN\` (no license metadata found) and \`COPYLEFT\` (GPL, LGPL, AGPL, MPL) are called out below and in each table.
- The unkernel kernel bundle (MIT AND GPL-2.0-only) is **not used**: no lockfile here depends on it and no guest images are built in this tree (Linux/Apple/OpenBSD guests are not implemented).

## Flagged

${flagged.length ? flagged.map((f) => `- ${f}`).join("\n") : "None."}

${sections.join("\n\n")}
`;
writeFileSync(output, doc);
console.log(`wrote ${relative(root, output)}: ${cargo.length} crates, ${sections.length - 1} npm lockfiles, ${flagged.length} flagged`);
