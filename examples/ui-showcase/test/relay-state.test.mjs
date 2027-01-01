import assert from "node:assert/strict";
import { test } from "node:test";

// Relay's document and catalog logic is plain TypeScript with type-only imports; Node strips the types.
const relay = await import("../app/_lib/relay-state.ts");
const { DEFAULT_DOC, DEFAULT_PLAYGROUND, parseRelayDoc, themeJsx, sections, catalog, sectionFor } = relay;
const looks = ["forge", "liquid-glass", "rust-glass", "arcade"];

test("parseRelayDoc accepts a saved document and repairs anything else", () => {
  const saved = { scheme: "dark", playground: { look: "rust-glass", accent: "cobalt", custom: "", radius: "lg", density: "compact" } };
  assert.deepEqual(parseRelayDoc(saved, looks), saved);
  assert.deepEqual(parseRelayDoc(undefined, looks), DEFAULT_DOC);
  assert.deepEqual(parseRelayDoc("nope", looks), DEFAULT_DOC);
  assert.deepEqual(parseRelayDoc({ scheme: "neon", playground: { look: "gone", accent: "plaid", radius: 3, density: "x", custom: 5 } }, looks),
    DEFAULT_DOC);
  assert.equal(parseRelayDoc({ playground: { custom: "x".repeat(500) } }, looks).playground.custom.length, 64);
});

test("themeJsx writes valid Theme JSX for the effective preset and overrides", () => {
  assert.equal(themeJsx(DEFAULT_PLAYGROUND), '<Theme preset="forge">{children}</Theme>');
  assert.equal(themeJsx({ look: "rust-glass", accent: "cobalt", custom: "", radius: "lg", density: "compact" }),
    '<Theme preset="rust-glass" accent="cobalt" radius="lg" density="compact">{children}</Theme>');
  assert.equal(themeJsx({ ...DEFAULT_PLAYGROUND, accent: "rose", custom: "#0a7f5a" }),
    '<Theme preset="forge" accent="#0a7f5a">{children}</Theme>', "the custom color wins over the preset accent, as on screen");
  assert.equal(themeJsx({ ...DEFAULT_PLAYGROUND, custom: 'oklch(0.6 0.2 30) "x"' }),
    '<Theme preset="forge" accent={"oklch(0.6 0.2 30) \\"x\\""}>{children}</Theme>', "quotes become a JS string expression");
  assert.equal(themeJsx({ ...DEFAULT_PLAYGROUND, custom: "  " }), '<Theme preset="forge">{children}</Theme>');
});

test("the catalog covers every section, with unique ids and searchable keywords", () => {
  const ids = [...sections.map((s) => s.id), ...catalog.map((c) => c.id)];
  assert.equal(new Set(ids).size, ids.length);
  for (const entry of catalog) {
    assert.ok(sections.some((s) => s.id === entry.section), entry.id);
    assert.ok(entry.keywords.split(" ").length >= 3, `${entry.id} needs use-case keywords`);
  }
  for (const section of sections) assert.ok(catalog.some((c) => c.section === section.id), `${section.id} has components`);
  assert.ok(catalog.some((c) => c.name === "ActionFan"));
});

test("sectionFor resolves deep links to a section", () => {
  assert.equal(sectionFor("table"), "status");
  assert.equal(sectionFor("fields"), "fields");
  assert.equal(sectionFor("nope"), undefined);
  assert.equal(sectionFor(null), undefined);
});
