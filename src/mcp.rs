//! `forge mcp`: a Model Context Protocol server over stdio, so coding agents can read the
//! documentation that matches this binary and inspect, check, build and pack projects.
//!
//! The protocol is JSON-RPC 2.0, one message per line. Everything here is local: the docs
//! are embedded in the binary and the tools run the same code as the CLI commands.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, anyhow, bail};
use serde_json::{Value, json};

use crate::{
    build::{self, generated::UI_DTS},
    config::{Mode, Project, Target},
    scaffold,
};

/// Protocol revisions this server speaks, newest first.
const PROTOCOL_VERSIONS: &[&str] = &["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

/// Documentation shipped inside the binary: `(name, summary, markdown)`.
pub const DOCS: &[(&str, &str, &str)] = &[
    (
        "native",
        "Package a desktop app with a React view and local Rust/SQLite backend",
        include_str!("../docs/NATIVE.md"),
    ),
    (
        "workflows",
        "Short, testable tasks for web apps, offline catalogs, native apps and 3D assets",
        include_str!("../docs/WORKFLOWS.md"),
    ),
    ("agents", "Start here: commands, conventions and pitfalls for agents", include_str!("../docs/AGENT_GUIDE.md")),
    (
        "guide",
        "Framework guide: routing, pages, layouts, loaders, API routes, sockets, targets, modules, configuration",
        include_str!("../docs/GUIDE.md"),
    ),
    ("ui", "forge:ui component reference, theming and patterns", include_str!("../docs/FORGE_UI.md")),
    ("design", "Design rules: how to build interfaces that look professional", include_str!("../docs/DESIGN.md")),
    ("architecture", "How the build, runtime and server work", include_str!("../docs/ARCHITECTURE.md")),
    (
        "models",
        "Rust/WASM and Three.js renderers, Python/OBJ meshes, offline models and mobile controls",
        include_str!("../docs/MODELS.md"),
    ),
    (
        "game",
        "Games that build to one offline HTML file: the Beacon Course template and its testable structure",
        include_str!("../docs/GAME.md"),
    ),
    (
        "rattle",
        "Opt-in Rattle tooling for the remaining_budget contract: doctor, init, check, report (no proof has run here)",
        include_str!("../docs/RATTLE.md"),
    ),
    (
        "linux",
        "Opt-in Linux guest (unkernel, aarch64 BusyBox) in one offline HTML file: forge linux doctor, list, add",
        include_str!("../docs/LINUX.md"),
    ),
];

pub fn document(requested: &str) -> Result<(&'static str, &'static str, &'static str)> {
    DOCS.iter().copied().find(|(name, _, _)| *name == requested).ok_or_else(|| {
        anyhow!(
            "Unknown doc \"{requested}\". Available: {}",
            DOCS.iter().map(|doc| doc.0).collect::<Vec<_>>().join(", ")
        )
    })
}

/// Prefer an exact heading, falling back to the existing partial-match behavior.
pub fn find_section<'a>(sections: &'a [Section], wanted: &str, doc: &str) -> Result<&'a Section> {
    let heading = wanted.trim().to_lowercase();
    sections
        .iter()
        .find(|s| s.heading.to_lowercase() == heading)
        .or_else(|| sections.iter().find(|s| !heading.is_empty() && s.heading.to_lowercase().contains(&heading)))
        .with_context(|| format!("No section \"{wanted}\" in {doc}. Read the document outline for available headings."))
}

/// One heading and the text under it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Section {
    pub doc: &'static str,
    /// Heading trail, e.g. `Build targets › Self-saving single files`.
    pub heading: String,
    pub body: String,
}

/// Split markdown at `##` and `###` headings (ignoring fenced code).
pub fn sections(doc: &'static str, markdown: &str) -> Vec<Section> {
    let mut out: Vec<Section> = Vec::new();
    let mut h2 = String::new();
    let mut current = Section { doc, heading: "Overview".into(), body: String::new() };
    let mut fenced = false;
    for line in markdown.lines() {
        if line.trim_start().starts_with("```") {
            fenced = !fenced;
        }
        let heading = (!fenced)
            .then(|| line.strip_prefix("## ").map(|h| (2, h)).or(line.strip_prefix("### ").map(|h| (3, h))))
            .flatten();
        match heading {
            Some((level, text)) => {
                if !current.body.trim().is_empty() {
                    out.push(current.clone());
                }
                let text = text.trim().to_string();
                let heading = if level == 2 || h2.is_empty() { text.clone() } else { format!("{h2} › {text}") };
                if level == 2 {
                    h2 = text;
                }
                current = Section { doc, heading, body: String::new() };
            }
            None => {
                current.body.push_str(line);
                current.body.push('\n');
            }
        }
    }
    if !current.body.trim().is_empty() {
        out.push(current);
    }
    out
}

fn all_sections(only: Option<&str>) -> Vec<Section> {
    DOCS.iter()
        .filter(|(name, _, _)| only.is_none_or(|o| o == *name))
        .flat_map(|(name, _, md)| sections(name, md))
        .collect()
}

/// Rank sections for a query: words in the heading count most, then occurrences in the text.
pub fn search(query: &str, only: Option<&str>) -> Vec<(usize, Section)> {
    let words: Vec<String> = query
        .to_lowercase()
        .split(|c: char| !(c.is_alphanumeric() || c == ':' || c == '_' || c == '-' || c == '.'))
        .filter(|w| w.len() > 1)
        .map(String::from)
        .collect();
    let mut ranked: Vec<(usize, Section)> = all_sections(only)
        .into_iter()
        .filter_map(|s| {
            let (heading, body) = (s.heading.to_lowercase(), s.body.to_lowercase());
            let mut score = 0;
            let mut matched = 0;
            for w in &words {
                let hits = body.matches(w.as_str()).count().min(6) + if heading.contains(w.as_str()) { 8 } else { 0 };
                if hits > 0 {
                    matched += 1;
                }
                score += hits;
            }
            // Sections matching every word come before partial matches.
            (matched > 0).then(|| (score + if matched == words.len() { 100 } else { 0 }, s))
        })
        .collect();
    ranked.sort_by_key(|r| std::cmp::Reverse(r.0));
    ranked
}

/// Public names exported by `forge:ui`, from its generated declarations.
pub fn ui_exports() -> Vec<String> {
    let mut names: Vec<String> = UI_DTS
        .lines()
        .filter_map(|l| l.trim().strip_prefix("export function "))
        .filter_map(|l| l.split(['(', '<']).next())
        .map(String::from)
        .collect();
    names.sort();
    names.dedup();
    names
}

/// The declarations for one `forge:ui` export and its props, followed by the library types
/// they mention (two levels deep), so unions such as `ButtonVariant` are spelled out.
pub fn ui_declaration(name: &str) -> Option<String> {
    let mut text = ui_declaration_of(name)?;
    let types: Vec<&str> = UI_DTS
        .lines()
        .filter_map(|l| l.trim().strip_prefix("export type ").or_else(|| l.trim().strip_prefix("export interface ")))
        .filter_map(|l| l.split(|c: char| !(c.is_alphanumeric() || c == '_')).next())
        .collect();
    let mut seen = vec![name.to_string(), format!("{name}Props")];
    for _ in 0..2 {
        let mentioned: Vec<&str> = types
            .iter()
            .copied()
            .filter(|t| !seen.iter().any(|s| s == t))
            .filter(|t| text.split(|c: char| !(c.is_alphanumeric() || c == '_')).any(|word| word == *t))
            .collect();
        for t in mentioned {
            seen.push(t.to_string());
            if let Some(decl) = ui_declaration_of(t) {
                text.push_str("\n\n");
                text.push_str(&decl);
            }
        }
    }
    Some(text)
}

fn ui_declaration_of(name: &str) -> Option<String> {
    let lines: Vec<&str> = UI_DTS.lines().collect();
    let starts = [
        format!("export function {name}("),
        format!("export function {name}<"),
        format!("export interface {name}Props"),
        format!("export type {name}Props"),
        format!("export interface {name} "),
        format!("export type {name} "),
    ];
    let mut out = Vec::new();
    let mut i = 0;
    while i < lines.len() {
        let trimmed = lines[i].trim_start();
        if starts.iter().any(|s| trimmed.starts_with(s.as_str())) {
            // Include the doc comment directly above.
            let mut from = i;
            if from > 0 && lines[from - 1].trim() == "*/" {
                while from > 0 && !lines[from - 1].trim_start().starts_with("/**") {
                    from -= 1;
                }
                from = from.saturating_sub(1);
            } else if from > 0 && lines[from - 1].trim_start().starts_with("/**") {
                from -= 1;
            }
            let indent = lines[i].len() - trimmed.len();
            let mut to = i;
            let block = trimmed.ends_with('{');
            if block {
                while to + 1 < lines.len() && !(lines[to].starts_with(&format!("{}}}", " ".repeat(indent))) && to > i) {
                    to += 1;
                }
            } else {
                while to + 1 < lines.len() && !lines[to].trim_end().ends_with(';') {
                    to += 1;
                }
            }
            out.extend(lines[from..=to].iter().map(|l| l.get(4..).unwrap_or(l.trim_start()).to_string()));
            out.push(String::new());
            i = to;
        }
        i += 1;
    }
    (!out.is_empty()).then(|| out.join("\n").trim_end().to_string())
}

/// The theme catalog of `forge:ui`, read from the JSON block in its source.
pub fn ui_themes() -> Vec<Value> {
    let source = build::generated::UI_FILES.iter().find(|(name, _)| *name == "themes.ts").map_or("", |(_, s)| *s);
    let json = source
        .split("/* themes:start */")
        .nth(1)
        .and_then(|rest| rest.split("/* themes:end */").next())
        .unwrap_or("[]");
    serde_json::from_str(json).unwrap_or_default()
}

/// Themes whose name, keywords or description match the words of `query`, best first.
pub fn find_themes(query: &str) -> Vec<Value> {
    let words: Vec<String> =
        query.to_lowercase().split(|c: char| !c.is_alphanumeric()).filter(|w| w.len() > 1).map(String::from).collect();
    let mut scored: Vec<(usize, Value)> = ui_themes()
        .into_iter()
        .filter_map(|theme| {
            let tags = format!(
                "{} {} {}",
                theme["name"].as_str()?,
                theme["label"].as_str()?,
                theme["keywords"].as_array()?.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(" ")
            )
            .to_lowercase();
            let text = theme["description"].as_str()?.to_lowercase();
            let score: usize = words
                .iter()
                .map(|w| {
                    if tags.contains(w.as_str()) {
                        3
                    } else if text.contains(w.as_str()) {
                        1
                    } else {
                        0
                    }
                })
                .sum();
            (score > 0).then_some((score, theme))
        })
        .collect();
    scored.sort_by_key(|r| std::cmp::Reverse(r.0));
    scored.into_iter().map(|(_, t)| t).collect()
}

/// The answer to "which look fits this description": matching presets (or all of them)
/// with their settings, followed by how to customize one.
pub fn themes_text(query: Option<&str>) -> (String, Vec<Value>) {
    let found = match query {
        Some(q) => find_themes(q),
        None => ui_themes(),
    };
    let mut text = String::new();
    if found.is_empty() {
        text.push_str("No preset matches those words. Build the look from Theme props instead (below), or omit `query` to list every preset.\n\n");
    }
    for theme in &found {
        text.push_str(&format!(
            "## {} — `<Theme preset=\"{}\">`\n{}\nKeywords: {}\nSettings: `{}`\n\n",
            theme["label"].as_str().unwrap_or_default(),
            theme["name"].as_str().unwrap_or_default(),
            theme["description"].as_str().unwrap_or_default(),
            theme["keywords"]
                .as_array()
                .map(|k| k.iter().filter_map(Value::as_str).collect::<Vec<_>>().join(", "))
                .unwrap_or_default(),
            theme["settings"]
        ));
    }
    text.push_str(
        "Customize any preset by passing props next to it; they win over the preset:\n\
         - `accent`: ember, violet, cobalt, verdigris, gold, rose, steel, any CSS color (\"#0a7f5a\"), or a hue 0-360\n\
         - `radius`: none, sm, md, lg, full    `density`: compact, comfortable, spacious\n\
         - `surface`: solid or glass    `theme`: system, light, dark\n\
         - `tokens`: { font, \"font-display\", surface, text, radius, … } for single values\n\
         Example: `<Theme preset=\"liquid-glass\" accent=\"#ff5a36\" radius=\"full\">`",
    );
    (text, found)
}

// ---- tools ----

fn tools() -> Value {
    let root = json!({ "type": "string", "description": "Project directory (contains app/). Default: the server's working directory.", "default": "." });
    let read_only =
        json!({ "readOnlyHint": true, "destructiveHint": false, "idempotentHint": true, "openWorldHint": false });
    // Configured Rust crates may download locked dependencies and execute Cargo build scripts.
    let writes =
        json!({ "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true });
    json!([
        {
            "name": "forge_docs_search",
            "title": "Search the Next.RS docs",
            "description": "Search the documentation built into this forge binary (framework guide, forge:ui reference, design rules, agent notes, architecture) and return the best-matching sections as markdown. Use this before writing code for a feature you have not used yet, e.g. query \"loader redirect\", \"websocket room\", \"single-html\", \"Table sortable\".",
            "inputSchema": { "type": "object", "properties": {
                "query": { "type": "string", "description": "Words to look for, e.g. \"api route streaming\"" },
                "doc": { "type": "string", "enum": DOCS.iter().map(|d| d.0).collect::<Vec<_>>(), "description": "Limit the search to one document" },
                "limit": { "type": "integer", "minimum": 1, "maximum": 10, "default": 3, "description": "Sections to return" },
                "offset": { "type": "integer", "minimum": 0, "default": 0, "description": "Skip this many results (for the next page)" }
            }, "required": ["query"] },
            "annotations": read_only
        },
        {
            "name": "forge_docs_read",
            "title": "Read a Next.RS doc",
            "description": "Read one built-in document. Omit section for its outline or pass a heading for just that task. Start with workflows for offline catalogs, web apps, native desktops and procedural assets. The doc enum lists every available document.",
            "inputSchema": { "type": "object", "properties": {
                "doc": { "type": "string", "enum": DOCS.iter().map(|d| d.0).collect::<Vec<_>>() },
                "section": { "type": "string", "description": "A heading from the outline, e.g. \"Loaders\" (case-insensitive, partial match allowed)" }
            }, "required": ["doc"] },
            "annotations": read_only
        },
        {
            "name": "forge_ui_component",
            "title": "Look up a forge:ui component",
            "description": "Without `name`: list every export of the built-in forge:ui component library. With `name` (e.g. \"Table\", \"Theme\", \"useHotkey\"): return its TypeScript declaration and props with their doc comments, exactly as this binary ships them.",
            "inputSchema": { "type": "object", "properties": {
                "name": { "type": "string", "description": "An export of forge:ui, e.g. \"Button\"" }
            } },
            "annotations": read_only
        },
        {
            "name": "forge_ui_themes",
            "title": "Find a forge:ui theme",
            "description": "The catalog of named looks for forge:ui (`<Theme preset=\"…\">`): forge, liquid-glass, graphite, paper, clinic, midnight, terminal, arcade, rust-glass. Pass `query` with the words the user used (\"frosted Apple-style glass\", \"dense admin\", \"playful game menu\") to get the best matches, each with its settings and how to customize it further.",
            "inputSchema": { "type": "object", "properties": {
                "query": { "type": "string", "description": "A look described in plain words. Omit to list every theme." }
            } },
            "annotations": read_only
        },
        {
            "name": "forge_templates",
            "title": "List project templates",
            "description": "List the templates `forge_new` can create, with what each one demonstrates.",
            "inputSchema": { "type": "object", "properties": {} },
            "annotations": read_only
        },
        {
            "name": "forge_new",
            "title": "Create a project",
            "description": "Create a Next.RS project in an empty or missing directory. Run the returned nextCommands in that directory. Pick pocket for a no-install catalog, starter for server-backed React, native for desktop with Rust/SQLite, course for a single-file 3D game, ai-harness for an offline ONNX AI harness, or a models template for Rust/WASM assets.",
            "inputSchema": { "type": "object", "properties": {
                "dir": { "type": "string", "description": "Directory to create, e.g. \"my-app\"" },
                "template": { "type": "string", "enum": scaffold::TEMPLATES.iter().map(|t| t.0).collect::<Vec<_>>(), "default": "starter" }
            }, "required": ["dir"] },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": false, "openWorldHint": false }
        },
        {
            "name": "forge_routes",
            "title": "List a project's routes",
            "description": "Scan a project's app/ directory and return its route table: URL pattern, kind (page or api), source file, renderer, and whether it has a loader, server rendering, a socket, or a not-found page. Fast; does not bundle.",
            "inputSchema": { "type": "object", "properties": { "root": root } },
            "annotations": read_only
        },
        {
            "name": "forge_check",
            "title": "Check a project",
            "description": "Validate routes, compile configured build.wasm crates with Cargo, bundle/scan server and client code, and write .forge/types without deployable output. Cargo build scripts run with normal host permissions. Returns errors with file:line:column, or the route table and warnings.",
            "inputSchema": { "type": "object", "properties": { "root": root } },
            "annotations": writes
        },
        {
            "name": "forge_build",
            "title": "Build a project",
            "description": "Build a project for one target: `server` (SSR app for `forge start`), `static` (prerendered site in dist/), or `single-html` (one offline dist/index.html). Configured build.wasm crates run through Cargo with normal host permissions and are embedded or emitted as assets. Returns output paths, sizes, warnings or build errors.",
            "inputSchema": { "type": "object", "properties": {
                "root": root,
                "target": { "type": "string", "enum": ["server", "static", "single-html"], "default": "server" }
            } },
            "annotations": writes
        },
        {
            "name": "forge_test",
            "title": "Run a project's tests",
            "description": "Run the project's *.test.* and *.spec.* files (written with `import { test, expect } from \"forge:test\"`) in the embedded engine and return each test's result. Configured Rust/WASM inputs compile with Cargo first; browser WASM execution itself needs browser or Node tests. Use forge:test for loaders, API handlers and plain logic.",
            "inputSchema": { "type": "object", "properties": {
                "root": root,
                "filter": { "type": "string", "description": "Only files whose path contains this text" }
            } },
            "annotations": writes
        },
        {
            "name": "forge_pack",
            "title": "Pack a page or component into one HTML file",
            "description": "Turn an .html page (CDN scripts, import maps, text/babel) or a single .jsx/.tsx/.js/.ts component into one offline HTML file. Imports install from npm; forge:ui is available. Needs network access the first time a package is used. Returns the output path and size.",
            "inputSchema": { "type": "object", "properties": {
                "input": { "type": "string", "description": "Path to the page or component file" },
                "output": { "type": "string", "description": "Output file. Default: next to the input" }
            }, "required": ["input"] },
            "annotations": { "readOnlyHint": false, "destructiveHint": false, "idempotentHint": true, "openWorldHint": true }
        },
        {
            "name": "forge_rattle_report",
            "title": "Read a Rattle verdict",
            "description": "Validate a Rattle module's proofs/verdict.json (made by `forge rattle init`) and return the report: the effective verdict (untrusted if axioms or --unproved/.dev options, stale if src/, specs/ or proofs/ changed), reasons and the imported claim. Read-only: runs nothing and proves nothing.",
            "inputSchema": { "type": "object", "properties": {
                "dir": { "type": "string", "description": "Module directory (contains MODULE.bazel)", "default": "." }
            } },
            "annotations": read_only
        },
        {
            "name": "forge_linux_list",
            "title": "List Linux guests",
            "description": "List the Linux guests a project can boot with unkernel: family, arch, bytes, sha256, whether present on this machine, licence and mode (embedded = the BusyBox base inside node_modules/unkernel; local-image = Alpine/Debian from a file the user picks). Read-only: reads local files, downloads nothing.",
            "inputSchema": { "type": "object", "properties": {
                "root": { "type": "string", "description": "Project directory (contains node_modules/unkernel)", "default": "." }
            } },
            "annotations": read_only
        }
    ])
}

fn text_result(text: String, structured: Option<Value>) -> Value {
    let mut result = json!({ "content": [{ "type": "text", "text": text }] });
    if let Some(s) = structured {
        result["structuredContent"] = s;
    }
    result
}

fn arg_str<'a>(args: &'a Value, key: &str) -> Option<&'a str> {
    args.get(key).and_then(Value::as_str).filter(|s| !s.is_empty())
}

fn project(args: &Value, target: Target, mode: Mode) -> Result<Project> {
    let root = PathBuf::from(arg_str(args, "root").unwrap_or("."));
    Project::load(&root, target, mode).with_context(|| {
        format!(
            "`{}` is not a Next.RS project. Pass `root` (the folder that contains app/), or create one with forge_new.",
            root.display()
        )
    })
}

fn routes_json(plan: &build::Plan) -> Value {
    json!({ "routes": plan.routes, "notFound": plan.not_found })
}

async fn call_tool(name: &str, args: &Value) -> Result<Value> {
    match name {
        "forge_docs_search" => {
            let query = arg_str(args, "query").context("`query` is required, e.g. {\"query\": \"loader redirect\"}")?;
            let limit = args.get("limit").and_then(Value::as_u64).unwrap_or(3).clamp(1, 10) as usize;
            let offset = args.get("offset").and_then(Value::as_u64).unwrap_or(0) as usize;
            let ranked = search(query, arg_str(args, "doc"));
            if ranked.is_empty() {
                bail!(
                    "No section matches \"{query}\". Try fewer or different words, or read an outline with forge_docs_read."
                );
            }
            let total = ranked.len();
            let page: Vec<&(usize, Section)> = ranked.iter().skip(offset).take(limit).collect();
            let mut text = String::new();
            for (_, s) in &page {
                text.push_str(&format!("## {} › {}\n\n{}\n\n", s.doc, s.heading, s.body.trim()));
            }
            let more = total > offset + page.len();
            if more {
                text.push_str(&format!(
                    "_{} more matching sections: call again with offset {}._\n",
                    total - offset - page.len(),
                    offset + page.len()
                ));
            }
            let found: Vec<Value> = page.iter().map(|(_, s)| json!({ "doc": s.doc, "section": s.heading })).collect();
            Ok(text_result(text, Some(json!({ "total": total, "offset": offset, "hasMore": more, "sections": found }))))
        }
        "forge_docs_read" => {
            let doc = arg_str(args, "doc").context("`doc` is required, e.g. workflows")?;
            let (name, summary, md) = document(doc)?;
            let all = sections(name, md);
            match arg_str(args, "section") {
                None => {
                    let outline: Vec<&str> = all.iter().map(|s| s.heading.as_str()).collect();
                    let text = format!(
                        "# {name}\n\n{summary}\n\nSections (pass one as `section`):\n{}",
                        outline.iter().map(|h| format!("- {h}\n")).collect::<String>()
                    );
                    Ok(text_result(text, Some(json!({ "doc": name, "sections": outline }))))
                }
                Some(wanted) => {
                    let found = find_section(&all, wanted, name)?;
                    Ok(text_result(format!("## {}\n\n{}", found.heading, found.body.trim()), None))
                }
            }
        }
        "forge_ui_component" => match arg_str(args, "name") {
            None => {
                let names = ui_exports();
                let (components, functions): (Vec<&String>, Vec<&String>) =
                    names.iter().partition(|n| n.chars().next().is_some_and(char::is_uppercase));
                let join = |v: &[&String]| v.iter().map(|s| s.as_str()).collect::<Vec<_>>().join(", ");
                let text = format!(
                    "forge:ui exports\n\nComponents: {}\n\nHooks and functions: {}\n\nCall again with `name` for props. Usage: `import {{ Button }} from \"forge:ui\"`.",
                    join(&components),
                    join(&functions)
                );
                Ok(text_result(text, Some(json!({ "components": components, "functions": functions }))))
            }
            Some(name) => {
                let decl = ui_declaration(name).ok_or_else(|| {
                    let lower = name.to_lowercase();
                    let close: Vec<String> = ui_exports()
                        .into_iter()
                        .filter(|n| {
                            let candidate = n.to_lowercase();
                            candidate.contains(&lower)
                                || lower.contains(&candidate)
                                || edit_distance(&candidate, &lower) <= 2
                        })
                        .collect();
                    let hint = if close.is_empty() {
                        "Call without `name` to list all exports.".to_string()
                    } else {
                        format!("Did you mean: {}?", close.join(", "))
                    };
                    anyhow!("forge:ui has no export \"{name}\". {hint}")
                })?;
                Ok(text_result(format!("```ts\n// import {{ {name} }} from \"forge:ui\"\n{decl}\n```"), None))
            }
        },
        "forge_ui_themes" => {
            let (text, found) = themes_text(arg_str(args, "query"));
            Ok(text_result(text, Some(json!({ "themes": found }))))
        }
        "forge_templates" => {
            let list: Vec<Value> = scaffold::TEMPLATES
                .iter()
                .map(|(name, about, _)| json!({ "name": name, "description": about }))
                .collect();
            let text = scaffold::TEMPLATES.iter().map(|(n, a, _)| format!("- {n}: {a}\n")).collect::<String>();
            Ok(text_result(text, Some(json!({ "templates": list }))))
        }
        "forge_new" => {
            let dir = arg_str(args, "dir").context("`dir` is required, e.g. {\"dir\": \"my-app\"}")?;
            let template = arg_str(args, "template").unwrap_or("starter");
            scaffold::create(Path::new(dir), template)?;
            let files: Vec<String> = scaffold::TEMPLATES
                .iter()
                .filter(|t| t.0 == template)
                .flat_map(|t| t.2.iter().map(|f| f.0))
                .chain(
                    scaffold::BINARY_FILES
                        .iter()
                        .filter(|(name, _)| *name == template)
                        .flat_map(|(_, bins)| bins.iter().map(|b| b.0)),
                )
                .map(String::from)
                .collect();
            let commands = scaffold::next_commands(template);
            let text = format!("Created {dir} from the {template} template. Run in {dir}:\n{}", commands.join("\n"));
            Ok(text_result(
                text,
                Some(json!({ "dir": dir, "template": template, "files": files, "nextCommands": commands })),
            ))
        }
        "forge_routes" => {
            let project = project(args, Target::Server, Mode::Prod)?;
            let plan = build::plan(&project)?;
            let value = routes_json(&plan);
            Ok(text_result(serde_json::to_string_pretty(&value)?, Some(value)))
        }
        "forge_check" => {
            let project = project(args, Target::Server, Mode::Prod)?;
            let (plan, warnings) = build::check(&project).await?;
            let mut value = routes_json(&plan);
            value["ok"] = json!(true);
            value["warnings"] = json!(warnings);
            Ok(text_result(serde_json::to_string_pretty(&value)?, Some(value)))
        }
        "forge_build" => {
            let target: Target = arg_str(args, "target").unwrap_or("server").parse().map_err(|e| anyhow!("{e}"))?;
            let project = project(args, target, Mode::Prod)?;
            let result = build::build(&project).await?;
            let out = if result.artifacts.is_empty() { project.out_dir() } else { project.dist_dir() };
            let value = json!({
                "ok": true,
                "target": target.as_str(),
                "output": out,
                "files": result.artifacts.iter().map(|(p, n)| json!({ "path": p, "bytes": n })).collect::<Vec<_>>(),
                "clientJsBytes": result.stats.client_bytes,
                "clientJsGzipBytes": result.stats.client_gzip,
                "cssBytes": result.stats.css_bytes,
                "routes": result.manifest.routes.len(),
                "warnings": result.warnings,
                "ms": result.elapsed.as_millis() as u64,
            });
            Ok(text_result(serde_json::to_string_pretty(&value)?, Some(value)))
        }
        "forge_test" => {
            let project = project(args, Target::Server, Mode::Prod)?;
            let files = build::script::find_tests(&project.root, arg_str(args, "filter"));
            if files.is_empty() {
                bail!(
                    "No test files found. Name them *.test.ts (or .tsx, .js, .jsx) and import {{ test, expect }} from \"forge:test\"."
                );
            }
            let results = build::script::test(&project, &files).await?;
            let failed: Vec<&build::script::TestResult> = results.iter().filter(|r| !r.ok && !r.skipped).collect();
            let passed = results.iter().filter(|r| r.ok).count();
            let mut text = format!("{passed} passed, {} failed\n", failed.len());
            for r in &failed {
                text.push_str(&format!("✗ {} › {}\n  {}\n", r.file, r.name, r.error));
            }
            let value = json!({
                "ok": failed.is_empty(),
                "passed": passed,
                "failed": failed.len(),
                "tests": results.iter().map(|r| json!({ "file": r.file, "name": r.name, "ok": r.ok, "skipped": r.skipped, "error": r.error })).collect::<Vec<_>>(),
            });
            Ok(text_result(text, Some(value)))
        }
        "forge_pack" => pack(args).await,
        "forge_rattle_report" => {
            let report = crate::rattle::report(Path::new(arg_str(args, "dir").unwrap_or(".")))?;
            Ok(text_result(report.human(), Some(serde_json::to_value(&report)?)))
        }
        "forge_linux_list" => {
            let list = crate::linux::list(Path::new(arg_str(args, "root").unwrap_or(".")))?;
            Ok(text_result(list.human(), Some(serde_json::to_value(&list)?)))
        }
        other => bail!("Unknown tool \"{other}\". Call tools/list for the available tools."),
    }
}

#[cfg(feature = "pack")]
async fn pack(args: &Value) -> Result<Value> {
    let input =
        arg_str(args, "input").context("`input` is required: the path of an .html, .jsx, .tsx, .js or .ts file")?;
    let output = arg_str(args, "output").map(PathBuf::from);
    let summary = crate::pack::run(Path::new(input), output.as_deref(), crate::pack::Options::default()).await?;
    let value = json!({
        "ok": true,
        "output": summary.output,
        "bytes": summary.bytes,
        "packages": summary.packages,
        "notes": summary.notes,
        "warnings": summary.warnings,
    });
    Ok(text_result(serde_json::to_string_pretty(&value)?, Some(value)))
}

#[cfg(not(feature = "pack"))]
async fn pack(_: &Value) -> Result<Value> {
    bail!("This forge binary was built without the `pack` feature.")
}

/// Levenshtein distance, for "did you mean" suggestions.
fn edit_distance(a: &str, b: &str) -> usize {
    let (a, b): (Vec<char>, Vec<char>) = (a.chars().collect(), b.chars().collect());
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.iter().enumerate() {
        let mut previous = row[0];
        row[0] = i + 1;
        for (j, cb) in b.iter().enumerate() {
            let current = row[j + 1];
            row[j + 1] = (previous + usize::from(ca != cb)).min(row[j] + 1).min(current + 1);
            previous = current;
        }
    }
    row[b.len()]
}

// ---- prompts ----

const PROMPTS: &[(&str, &str, &str)] = &[
    (
        "forge_build_catalog",
        "Customize an offline catalog by editing one JSON file",
        "Make this offline catalog: {idea}\nCall forge_new with template pocket. Read app/catalog.json and change only its title and records. Use catalog.schema.json for structured output when available. Check the title and categories against the request. Run forge_test. If a field fails validation, repair that field and test again. Call forge_build with target single-html. Open the result offline and verify search and filtering.",
    ),
    (
        "forge_build_app",
        "Plan and build an application with Next.RS and forge:ui",
        "Build this with Next.RS: {idea}\n\nWork in this order:\n1. Read the `agents` doc (forge_docs_read) and the design rules (`design`).\n2. Create the project with forge_new (template `starter` unless another fits better) and run `npm install`.\n3. Look up each forge:ui component you use with forge_ui_component, and each framework feature with forge_docs_search.\n4. Put data in loader.ts files, mutations in app/api routes, and UI in pages built from forge:ui components.\n5. After each change run forge_check, then `npx tsc -p .`. Fix every error before continuing.\n6. Finish with forge_build for the target the user wants and go through the checklist at the end of the design rules.",
    ),
    (
        "forge_build_game",
        "Plan and build a game with Next.RS",
        "Build this game with Next.RS: {idea}\n\nWork in this order:\n1. Read the `agents` and `models` docs, then search for the required forge:game APIs and single-html behavior.\n2. Start from `course` for a single-file 3D course game, `three` for a Three.js game, `models` for the Three.js model editor, `models-rust` for an independent Rust/WebGL2 renderer, `models-mixed` for both, or `vanilla` for 2D canvas. The model editors accept procedural Rust meshes, JSON or triangulated OBJ via the Python converter. Models require Cargo and the wasm32-unknown-unknown target; use npm ci for locked example dependencies.\n3. Use a fixed-step loop, input, independent joystick/actionButton controls, gamepad and adaptiveQuality. Dispose controls and renderer resources on unmount.\n4. For Rust geometry, configure build.wasm and import forge:wasm/<name> with forge:mesh. Keep existing GLSL/EffectComposer games on WebGL; use createRenderer fallback for compatible materials.\n5. Put game UI in forge:ui HUD slots and dialogs; save progress with forge:store.\n6. Run forge_check and type checks, build single-html, and verify real offline rendering and touch behavior in Chromium and WebKit. Report physical-device and hardware-WebGPU checks separately.",
    ),
];

// ---- JSON-RPC ----

fn ok(id: &Value, result: Value) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "result": result })
}

fn err(id: &Value, code: i64, message: impl Into<String>) -> Value {
    json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message.into() } })
}

/// Answer one JSON-RPC message. Notifications (no `id`) get no reply.
pub async fn handle(message: &Value) -> Option<Value> {
    let method = message.get("method").and_then(Value::as_str)?;
    let id = message.get("id").cloned()?;
    let params = message.get("params").cloned().unwrap_or_else(|| json!({}));
    Some(match method {
        "initialize" => {
            let asked = params.get("protocolVersion").and_then(Value::as_str).unwrap_or_default();
            let version = PROTOCOL_VERSIONS.iter().find(|v| **v == asked).unwrap_or(&PROTOCOL_VERSIONS[0]);
            ok(
                &id,
                json!({
                    "protocolVersion": version,
                    "capabilities": { "tools": {}, "resources": {}, "prompts": {} },
                    "serverInfo": { "name": "forge", "title": "Next.RS (Forge)", "version": env!("CARGO_PKG_VERSION") },
                    "instructions": "Tools for building apps and games with Next.RS. Read the `agents` doc first (forge_docs_read), search the docs before using a feature (forge_docs_search), look up forge:ui components (forge_ui_component), and run forge_check after every change."
                }),
            )
        }
        "ping" => ok(&id, json!({})),
        "tools/list" => ok(&id, json!({ "tools": tools() })),
        "tools/call" => {
            let Some(name) = params.get("name").and_then(Value::as_str) else {
                return Some(err(&id, -32602, "tools/call needs params.name"));
            };
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            match call_tool(name, &args).await {
                Ok(result) => ok(&id, result),
                // Tool failures are results the model can read and act on, not protocol errors.
                Err(e) => {
                    ok(&id, json!({ "content": [{ "type": "text", "text": format!("{e:#}") }], "isError": true }))
                }
            }
        }
        "resources/list" => {
            let mut list: Vec<Value> = DOCS
                .iter()
                .map(|(name, about, _)| json!({ "uri": format!("forge://docs/{name}"), "name": name, "description": about, "mimeType": "text/markdown" }))
                .collect();
            list.push(json!({ "uri": "forge://ui/types", "name": "forge-ui.d.ts", "description": "TypeScript declarations of forge:ui", "mimeType": "text/plain" }));
            ok(&id, json!({ "resources": list }))
        }
        "resources/read" => {
            let uri = params.get("uri").and_then(Value::as_str).unwrap_or_default();
            let found = match uri {
                "forge://ui/types" => Some(("text/plain", UI_DTS)),
                _ => uri
                    .strip_prefix("forge://docs/")
                    .and_then(|n| DOCS.iter().find(|d| d.0 == n))
                    .map(|d| ("text/markdown", d.2)),
            };
            match found {
                Some((mime, text)) => ok(&id, json!({ "contents": [{ "uri": uri, "mimeType": mime, "text": text }] })),
                None => err(&id, -32002, format!("Unknown resource {uri}")),
            }
        }
        "prompts/list" => {
            let list: Vec<Value> = PROMPTS
                .iter()
                .map(|(name, about, _)| json!({ "name": name, "description": about, "arguments": [{ "name": "idea", "description": "What to build", "required": true }] }))
                .collect();
            ok(&id, json!({ "prompts": list }))
        }
        "prompts/get" => {
            let name = params.get("name").and_then(Value::as_str).unwrap_or_default();
            let idea = params.pointer("/arguments/idea").and_then(Value::as_str).unwrap_or("(describe the project)");
            match PROMPTS.iter().find(|p| p.0 == name) {
                Some((_, about, template)) => ok(
                    &id,
                    json!({
                        "description": about,
                        "messages": [{ "role": "user", "content": { "type": "text", "text": template.replace("{idea}", idea) } }]
                    }),
                ),
                None => err(&id, -32602, format!("Unknown prompt {name}")),
            }
        }
        _ => err(&id, -32601, format!("Method not found: {method}")),
    })
}

/// Serve MCP on stdin/stdout until stdin closes. Nothing but protocol messages goes to stdout.
pub async fn serve_stdio() -> Result<()> {
    let handle = tokio::runtime::Handle::current();
    tokio::task::spawn_blocking(move || -> Result<()> {
        use std::io::{BufRead, Write};
        let stdin = std::io::stdin();
        let mut stdout = std::io::stdout();
        for line in stdin.lock().lines() {
            let line = line?;
            if line.trim().is_empty() {
                continue;
            }
            let reply = match serde_json::from_str::<Value>(&line) {
                Ok(message) => handle.block_on(self::handle(&message)),
                Err(e) => Some(err(&Value::Null, -32700, format!("Parse error: {e}"))),
            };
            if let Some(reply) = reply {
                writeln!(stdout, "{reply}")?;
                stdout.flush()?;
            }
        }
        Ok(())
    })
    .await?
}

/// The host name in an `Origin` (`scheme://host:port`) or `Host` (`host:port`) header value,
/// without scheme, port or IPv6 brackets. `None` for values with no host, such as `null`.
fn header_host(value: &str) -> Option<&str> {
    let authority = value.split_once("://").map_or(value, |(_, rest)| rest);
    let authority = authority.split(['/', '?', '#']).next()?;
    let authority = authority.rsplit_once('@').map_or(authority, |(_, host)| host);
    let host = if let Some(rest) = authority.strip_prefix('[') {
        rest.split_once(']')?.0
    } else {
        match authority.rsplit_once(':') {
            Some((host, port)) if port.bytes().all(|b| b.is_ascii_digit()) => host,
            _ => authority,
        }
    };
    (!host.is_empty()).then_some(host)
}

/// Exactly `localhost` or a loopback address. A prefix test would accept
/// `localhost.attacker.example`.
fn is_loopback_host(host: &str) -> bool {
    host.eq_ignore_ascii_case("localhost") || host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// Why a browser-borne request to the HTTP endpoint is refused, if it is.
///
/// A web page must not be able to drive these tools (some write files). Three checks close
/// the ways it could: the `Origin` must be a loopback origin; while the server listens on
/// loopback only, the `Host` must be loopback too, which defeats DNS rebinding; and the body
/// must be declared as JSON, which a page cannot send cross-origin without a preflight that
/// this server never approves.
fn refuse_http(
    origin: Option<&str>,
    host: Option<&str>,
    content_type: Option<&str>,
    loopback_only: bool,
) -> Option<(u16, &'static str)> {
    if origin.is_some_and(|o| !header_host(o).is_some_and(is_loopback_host)) {
        return Some((403, "cross-origin requests are not allowed"));
    }
    if loopback_only && host.is_some_and(|h| !header_host(h).is_some_and(is_loopback_host)) {
        return Some((403, "this server answers only to a loopback Host; use --host to serve other names"));
    }
    let json = content_type
        .and_then(|v| v.split(';').next())
        .is_some_and(|media| media.trim().eq_ignore_ascii_case("application/json"));
    if !json {
        return Some((415, "send the JSON-RPC message with Content-Type: application/json"));
    }
    None
}

/// Serve MCP over Streamable HTTP (stateless JSON): `POST /mcp` with one JSON-RPC message,
/// or a batch. Requests a web page could have made are refused (see [`refuse_http`]).
pub async fn serve_http(host: &str, port: u16) -> Result<()> {
    use axum::{
        Router,
        body::Bytes,
        http::{HeaderMap, StatusCode, Uri, header},
        response::IntoResponse,
        routing::post,
    };

    async fn endpoint(loopback_only: bool, uri: Uri, headers: HeaderMap, body: Bytes) -> axum::response::Response {
        let text = |name: &str| headers.get(name).and_then(|v| v.to_str().ok());
        // HTTP/2 carries the host in the request target instead of a Host header.
        let host = text("host").or_else(|| uri.authority().map(|a| a.as_str()));
        if let Some((status, why)) = refuse_http(text("origin"), host, text("content-type"), loopback_only) {
            return (StatusCode::from_u16(status).unwrap_or(StatusCode::FORBIDDEN), why).into_response();
        }
        let reply = match serde_json::from_slice::<Value>(&body) {
            Err(e) => Some(err(&Value::Null, -32700, format!("Parse error: {e}"))),
            Ok(Value::Array(batch)) => {
                let mut replies = Vec::new();
                for message in &batch {
                    replies.extend(handle(message).await);
                }
                (!replies.is_empty()).then_some(Value::Array(replies))
            }
            Ok(single) => handle(&single).await,
        };
        match reply {
            Some(reply) => ([(header::CONTENT_TYPE, "application/json")], reply.to_string()).into_response(),
            // Notifications and responses are acknowledged without a body.
            None => StatusCode::ACCEPTED.into_response(),
        }
    }

    let listener =
        tokio::net::TcpListener::bind((host, port)).await.with_context(|| format!("binding {host}:{port}"))?;
    let loopback_only = listener.local_addr()?.ip().is_loopback();
    let app = Router::new().route(
        "/mcp",
        post(move |uri: Uri, headers: HeaderMap, body: Bytes| endpoint(loopback_only, uri, headers, body))
            .get(|| async { StatusCode::METHOD_NOT_ALLOWED }),
    );
    eprintln!("forge mcp → http://{}/mcp", listener.local_addr()?);
    axum::serve(listener, app).await?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn http_requests_a_web_page_could_send_are_refused() {
        let json = Some("application/json; charset=utf-8");
        let status = |origin, host, kind, loopback| refuse_http(origin, host, kind, loopback).map(|r| r.0);
        // Ordinary clients: no Origin, a loopback Host, a JSON body.
        assert_eq!(status(None, Some("127.0.0.1:3333"), json, true), None);
        assert_eq!(status(None, Some("localhost:3333"), json, true), None);
        assert_eq!(status(None, Some("[::1]:3333"), json, true), None);
        assert_eq!(status(Some("http://localhost:5173"), Some("127.0.0.1:3333"), json, true), None);
        assert_eq!(status(Some("https://LOCALHOST"), Some("localhost"), json, true), None);
        // Origins that only look local.
        for origin in [
            "http://localhost.attacker.example",
            "http://127.0.0.1.attacker.example",
            "http://localhost@attacker.example",
            "http://attacker.example/?http://localhost",
            "https://evil.example",
            "null",
            "",
        ] {
            assert_eq!(status(Some(origin), Some("127.0.0.1:3333"), json, true), Some(403), "{origin}");
        }
        // DNS rebinding: the page's own origin, resolved to loopback, shows in Host.
        assert_eq!(status(None, Some("attacker.example:3333"), json, true), Some(403));
        assert_eq!(status(None, Some("localhost.attacker.example"), json, true), Some(403));
        // Serving other names is an explicit choice (--host); the Origin check still holds.
        assert_eq!(status(None, Some("tools.internal:3333"), json, false), None);
        assert_eq!(status(Some("https://evil.example"), Some("tools.internal:3333"), json, false), Some(403));
        // Bodies a page can post without a preflight.
        assert_eq!(status(None, Some("127.0.0.1"), Some("text/plain"), true), Some(415));
        assert_eq!(status(None, Some("127.0.0.1"), None, true), Some(415));
        assert_eq!(header_host("http://[::1]:8080/x"), Some("::1"));
        assert_eq!(header_host("example.com:80"), Some("example.com"));
    }

    #[test]
    fn sections_follow_headings_and_skip_code_fences() {
        let md = "intro\n\n## One\na\n```\n## not a heading\n```\n### Deep\nb\n## Two\nc\n";
        let s = sections("t", md);
        let headings: Vec<&str> = s.iter().map(|x| x.heading.as_str()).collect();
        assert_eq!(headings, ["Overview", "One", "One › Deep", "Two"]);
        assert!(s[1].body.contains("## not a heading"));
    }

    #[test]
    fn search_prefers_headings_and_full_matches() {
        let top = search("loaders redirect", Some("guide"));
        assert!(
            top[0].1.heading.contains("Loaders"),
            "{:?}",
            top.iter().take(3).map(|t| &t.1.heading).collect::<Vec<_>>()
        );
        assert!(search("zzzznotaword", None).is_empty());
        let ui = search("Table sortable", None);
        assert_eq!(ui[0].1.doc, "ui");
    }

    #[test]
    fn theme_catalog_is_readable_and_searchable() {
        let themes = ui_themes();
        assert!(themes.len() >= 8, "the JSON block in themes.ts must parse: {} themes", themes.len());
        for theme in &themes {
            assert!(
                theme["name"].is_string() && theme["description"].is_string() && theme["settings"].is_object(),
                "{theme}"
            );
            assert!(theme["keywords"].as_array().is_some_and(|k| k.len() >= 5), "{theme}");
        }
        let name = |q: &str| find_themes(q).first().map(|t| t["name"].as_str().unwrap().to_string());
        assert_eq!(name("frosted apple glass").as_deref(), Some("liquid-glass"));
        assert_eq!(name("dense admin panel").as_deref(), Some("graphite"));
        assert_eq!(name("hacker console").as_deref(), Some("terminal"));
        assert_eq!(name("a blog with serif type").as_deref(), Some("paper"));
        assert_eq!(name("game menu").as_deref(), Some("arcade"));
        assert!(find_themes("xyzzy").is_empty());
    }

    #[test]
    fn ui_lookup_returns_declarations() {
        let names = ui_exports();
        for expected in ["Button", "Theme", "Table", "CommandPalette", "useHotkey", "toast"] {
            assert!(names.iter().any(|n| n == expected), "{expected} missing from {names:?}");
        }
        let button = ui_declaration("Button").unwrap();
        assert!(
            button.contains("export function Button(") && button.contains("export interface ButtonProps"),
            "{button}"
        );
        assert!(button.contains("loading?: boolean"), "{button}");
        let table = ui_declaration("Table").unwrap();
        assert!(table.contains("export function Table<Row>") && table.contains("caption: string"), "{table}");
        assert!(ui_declaration("Nope").is_none());
    }
}
