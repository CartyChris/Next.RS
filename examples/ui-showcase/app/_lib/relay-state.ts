// Relay's portable document (saved inside the single HTML file) and the gallery catalog
// the command palette searches. Type-only imports, so `node --test` can load this file.
import type { AccentPreset, Density, Radius } from "forge:ui";

export type ColorTheme = "system" | "light" | "dark";

/** The gallery's theme playground: a look (preset) and the settings overridden on top of it. */
export interface Playground {
  look: string;
  accent: AccentPreset | "";
  custom: string;
  radius: Radius | "";
  density: Density | "";
}

export interface RelayDoc {
  scheme: ColorTheme;
  playground: Playground;
}

export const accents: readonly AccentPreset[] = ["ember", "violet", "cobalt", "verdigris", "gold", "rose", "steel"];
const radii: readonly Radius[] = ["none", "sm", "md", "lg", "full"];
const densities: readonly Density[] = ["compact", "comfortable", "spacious"];
const schemes: readonly ColorTheme[] = ["system", "light", "dark"];

export const DEFAULT_PLAYGROUND: Playground = { look: "forge", accent: "", custom: "", radius: "", density: "" };
export const DEFAULT_DOC: RelayDoc = { scheme: "system", playground: DEFAULT_PLAYGROUND };

const pick = <T extends string>(options: readonly T[], value: unknown, fallback: T): T =>
  options.find((option) => option === value) ?? fallback;
const record = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {};

/** The document from a file or a draft: anything unknown falls back to the default. */
export function parseRelayDoc(value: unknown, looks: readonly string[]): RelayDoc {
  const doc = record(value);
  const p = record(doc.playground);
  return {
    scheme: pick(schemes, doc.scheme, DEFAULT_DOC.scheme),
    playground: {
      look: pick(looks, p.look, DEFAULT_PLAYGROUND.look),
      accent: pick<AccentPreset | "">(accents, p.accent, ""),
      custom: typeof p.custom === "string" ? p.custom.slice(0, 64) : "",
      radius: pick<Radius | "">(radii, p.radius, ""),
      density: pick<Density | "">(densities, p.density, ""),
    },
  };
}

const attr = (name: string, value: string) =>
  /^[^"&{}<>\\]*$/.test(value) ? ` ${name}="${value}"` : ` ${name}={${JSON.stringify(value)}}`;

/** The playground as `<Theme>` JSX, with only the props that differ from the preset. */
export function themeJsx(p: Playground): string {
  const accent = p.custom.trim() || p.accent;
  return `<Theme${attr("preset", p.look)}${accent ? attr("accent", accent) : ""}${p.radius ? attr("radius", p.radius) : ""}${
    p.density ? attr("density", p.density) : ""}>{children}</Theme>`;
}

// ---- Gallery catalog: one entry per section and component, for search and deep links ----

export interface Section {
  id: string;
  title: string;
}

export const sections: readonly Section[] = [
  { id: "theme", title: "Theme" },
  { id: "actions", title: "Actions" },
  { id: "fields", title: "Fields" },
  { id: "status", title: "Status and data" },
  { id: "disclosure", title: "Disclosure and media" },
  { id: "hud", title: "Game HUD" },
  { id: "glass", title: "Glass interactions" },
];

export interface CatalogEntry {
  id: string;
  name: string;
  section: string;
  /** Use cases, so people can search for what they want to build. */
  keywords: string;
}

export const catalog: readonly CatalogEntry[] = [
  { id: "theme-component", name: "Theme", section: "theme", keywords: "look preset brand accent colors dark mode glass" },
  { id: "select", name: "Select", section: "theme", keywords: "dropdown choose option picker" },
  { id: "text-input", name: "TextInput", section: "theme", keywords: "form field text entry input" },
  { id: "segmented-control", name: "SegmentedControl", section: "theme", keywords: "toggle switch between options tabs" },
  { id: "button", name: "Button", section: "actions", keywords: "submit click primary call to action cta" },
  { id: "button-group", name: "ButtonGroup", section: "actions", keywords: "toolbar zoom joined segmented buttons" },
  { id: "action-fan", name: "ActionFan", section: "actions", keywords: "expanding fab plus quick actions speed dial" },
  { id: "tooltip", name: "Tooltip", section: "actions", keywords: "hint hover label explain icon" },
  { id: "menu", name: "Menu", section: "actions", keywords: "dropdown overflow more options context" },
  { id: "popover", name: "Popover", section: "actions", keywords: "filters floating panel overlay" },
  { id: "drawer", name: "Drawer", section: "actions", keywords: "side panel sheet details slide over" },
  { id: "switch", name: "Switch", section: "fields", keywords: "toggle on off setting preference" },
  { id: "slider", name: "Slider", section: "fields", keywords: "range volume value adjust" },
  { id: "radio-group", name: "RadioGroup", section: "fields", keywords: "single choice options form" },
  { id: "stat", name: "Stat", section: "status", keywords: "metric kpi dashboard number trend" },
  { id: "avatar", name: "Avatar", section: "status", keywords: "user profile picture initials" },
  { id: "spinner", name: "Spinner", section: "status", keywords: "loading busy waiting" },
  { id: "progress", name: "Progress", section: "status", keywords: "loading upload percent bar" },
  { id: "skeleton", name: "Skeleton", section: "status", keywords: "loading placeholder shimmer" },
  { id: "search-input", name: "SearchInput", section: "status", keywords: "filter find query search box" },
  { id: "table", name: "Table", section: "status", keywords: "data grid rows sort list" },
  { id: "pagination", name: "Pagination", section: "status", keywords: "pages next previous paging" },
  { id: "empty-state", name: "EmptyState", section: "status", keywords: "nothing here zero results blank" },
  { id: "alert", name: "Alert", section: "status", keywords: "warning error message banner notice" },
  { id: "badge", name: "Badge", section: "status", keywords: "status tag label pill" },
  { id: "accordion", name: "Accordion", section: "disclosure", keywords: "faq collapse expand details" },
  { id: "image", name: "Image", section: "disclosure", keywords: "picture photo media responsive" },
  { id: "hud-overlay", name: "Hud", section: "hud", keywords: "game overlay score heads up display" },
  { id: "bar", name: "Bar", section: "hud", keywords: "game health meter energy" },
  { id: "tabs", name: "Tabs", section: "glass", keywords: "tab views panels switch lens drag" },
  { id: "material-preview", name: "MaterialPreview", section: "glass", keywords: "glass blur frosted tinted translucent material" },
  { id: "hud-settings", name: "HudSlot", section: "glass", keywords: "game settings overlay pause menu canvas" },
];

/** The section a deep link (`?c=<id>`, a section or a component) points at. */
export function sectionFor(id: string | null): string | undefined {
  if (!id) return undefined;
  return sections.find((section) => section.id === id)?.id ?? catalog.find((entry) => entry.id === id)?.section;
}
