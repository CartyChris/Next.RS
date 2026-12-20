// Test helper: compiles one app TS module with typescript's transpileModule into test/.out/
// (next to node_modules, so its bare imports such as "effect" resolve) and imports it.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import ts from "typescript";

export async function importTs(rel) {
  const src = new URL(`../${rel}`, import.meta.url);
  const { outputText } = ts.transpileModule(readFileSync(src, "utf8"), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: rel,
  });
  const outDir = new URL("./.out/", import.meta.url);
  mkdirSync(outDir, { recursive: true });
  const out = new URL(`${rel.replace(/[\/.]/g, "_")}.mjs`, outDir);
  writeFileSync(out, outputText);
  return import(out.href);
}
