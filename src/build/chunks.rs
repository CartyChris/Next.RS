//! Lazy chunks inside one HTML file. Every import of one chunk by another is rewritten so the
//! single-file loader can turn chunks into `blob:` modules on first use: a static import's
//! specifier becomes the placeholder `"forge-chunk:<file>"` (swapped for the dependency's blob
//! URL before the importer's own URL is made), and `import("./x.js")` becomes
//! `__forgeImport("<file>")`, which decodes the chunk on its first call.

use std::collections::{BTreeMap, HashMap};

use anyhow::{Result, bail};
use oxc::{
    allocator::Allocator,
    ast::ast::*,
    ast_visit::{Visit, walk},
    parser::Parser,
    span::SourceType,
};
use serde::Serialize;

use super::bundle::Bundle;

/// Static chunk imports read `"forge-chunk:<file>"` until the loader substitutes a blob URL.
pub const PLACEHOLDER: &str = "forge-chunk:";
/// The loader's lazy-import function, called as `__forgeImport("<file>")`.
pub const IMPORT_FN: &str = "__forgeImport";

/// When a chunk is decoded: at start-up (the entry and what it statically imports) or on demand.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ChunkKind {
    Entry,
    /// Statically imported by the entry (directly or not): decoded before the app starts.
    Initial,
    /// Reached only through `import()`: decoded on first use.
    Lazy,
}

impl ChunkKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ChunkKind::Entry => "entry",
            ChunkKind::Initial => "initial",
            ChunkKind::Lazy => "lazy",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "entry" => Some(ChunkKind::Entry),
            "initial" => Some(ChunkKind::Initial),
            "lazy" => Some(ChunkKind::Lazy),
            _ => None,
        }
    }
}

#[derive(Debug, Clone)]
pub struct LinkedChunk {
    /// The chunk's output file name (`client.<hash>.js`, `chunks/<name>.<hash>.js`).
    pub name: String,
    /// Code with chunk imports rewritten.
    pub code: String,
    /// Chunks it imports statically, in first-use order.
    pub deps: Vec<String>,
    pub kind: ChunkKind,
}

/// One import of a chunk in a chunk's code.
struct Site {
    /// Byte range to replace.
    start: usize,
    end: usize,
    target: String,
    dynamic: bool,
}

/// Rewrite the chunks of `bundle` (whose entry chunk is named `entry`) for the loader: entry
/// first, then the chunks it needs at start-up, then lazy chunks by name.
pub fn link(bundle: &Bundle, entry: &str) -> Result<Vec<LinkedChunk>> {
    let entry = bundle.entry(entry).ok_or_else(|| anyhow::anyhow!("client bundle has no entry chunk"))?;
    let files: HashMap<&str, usize> = bundle.chunks.iter().enumerate().map(|(i, c)| (c.file.as_str(), i)).collect();
    let mut linked = Vec::with_capacity(bundle.chunks.len());
    for chunk in &bundle.chunks {
        if chunk.code.contains(PLACEHOLDER) {
            bail!(
                "single-html: chunk {} contains the text \"{PLACEHOLDER}\", which the lazy-chunk loader reserves",
                chunk.file
            );
        }
        let sites = import_sites(&chunk.file, &chunk.code, &files)?;
        let mut code = chunk.code.clone();
        let mut deps: Vec<String> = Vec::new();
        for site in sites.iter().rev() {
            let with = if site.dynamic {
                format!("{IMPORT_FN}({})", serde_json::to_string(&site.target)?)
            } else {
                serde_json::to_string(&format!("{PLACEHOLDER}{}", site.target))?
            };
            code.replace_range(site.start..site.end, &with);
        }
        for site in sites.iter().filter(|s| !s.dynamic) {
            if !deps.contains(&site.target) {
                deps.push(site.target.clone());
            }
        }
        // Rolldown's own record of the chunk's imports must match what was rewritten.
        for import in chunk.imports.iter().filter(|i| files.contains_key(i.as_str())) {
            if !deps.contains(import) {
                bail!("single-html: chunk {} imports {import}, but no import statement for it was found", chunk.file);
            }
        }
        linked.push(LinkedChunk { name: chunk.file.clone(), code, deps, kind: ChunkKind::Lazy });
    }
    check_acyclic(&linked)?;

    // The entry's static closure loads before the app starts.
    let index: HashMap<String, usize> = linked.iter().enumerate().map(|(i, c)| (c.name.clone(), i)).collect();
    let mut order = vec![index[&entry.file]];
    let mut i = 0;
    while i < order.len() {
        for dep in linked[order[i]].deps.clone() {
            let d = index[&dep];
            if !order.contains(&d) {
                order.push(d);
            }
        }
        i += 1;
    }
    for (n, &at) in order.iter().enumerate() {
        linked[at].kind = if n == 0 { ChunkKind::Entry } else { ChunkKind::Initial };
    }
    let mut lazy: Vec<usize> = (0..linked.len()).filter(|i| !order.contains(i)).collect();
    lazy.sort_by(|&a, &b| linked[a].name.cmp(&linked[b].name));
    order.extend(lazy);
    let mut slots: Vec<Option<LinkedChunk>> = linked.into_iter().map(Some).collect();
    Ok(order.into_iter().map(|i| slots[i].take().expect("each chunk once")).collect())
}

/// A module worker's code (one ES module, `import()`s inlined) as a classic worker script, since
/// Chromium and WebKit refuse module workers from `blob:` URLs on `file://` pages (CI run on
/// 1b08b0b). The module body runs in an async function: top-level `await` keeps its meaning,
/// `importScripts` throws as in a module worker, and a rejection is reported as an uncaught error.
/// Export lists are dropped; anything else a classic script cannot hold (`import`, `import.meta`)
/// is an error.
pub fn classic_host(code: &str) -> Result<String> {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, code, SourceType::mjs()).parse();
    if parsed.fatal_error || parsed.diagnostics.has_errors() {
        let why = parsed.diagnostics.errors().next().map(|e| e.message.to_string()).unwrap_or_default();
        bail!("cannot parse the worker's module: {why}");
    }
    let mut body = code.to_string();
    for stmt in parsed.program.body.iter().rev() {
        if let Statement::ExportNamedDeclaration(decl) = stmt {
            body.replace_range(decl.span.start as usize..decl.span.end as usize, "");
        }
    }
    let script = format!(
        "(async()=>{{\"use strict\";globalThis.importScripts=()=>{{throw new TypeError(\"Module scripts don't support importScripts().\")}};\n{body}\n}})().catch((e)=>setTimeout(()=>{{throw e}}));"
    );
    let parsed = Parser::new(&allocator, &script, SourceType::script()).parse();
    if parsed.fatal_error || parsed.diagnostics.has_errors() {
        let why = parsed.diagnostics.errors().next().map(|e| e.message.to_string()).unwrap_or_default();
        bail!(
            "needs a module worker, which Chromium and WebKit refuse from blob: on file:// pages, and its code cannot run as a classic worker: {why}"
        );
    }
    Ok(script)
}

/// Every static or literal dynamic import in `code` (chunk `file`) that names another chunk.
fn import_sites(file: &str, code: &str, files: &HashMap<&str, usize>) -> Result<Vec<Site>> {
    let allocator = Allocator::default();
    let parsed = Parser::new(&allocator, code, SourceType::mjs()).parse();
    if parsed.fatal_error || parsed.diagnostics.has_errors() {
        let why = parsed.diagnostics.errors().next().map(|e| e.message.to_string()).unwrap_or_default();
        bail!("single-html: cannot parse output chunk {file}: {why}");
    }
    struct Finder<'f> {
        dir: &'f str,
        files: &'f HashMap<&'f str, usize>,
        sites: Vec<Site>,
        error: Option<String>,
    }
    impl Finder<'_> {
        fn target(&self, spec: Option<&str>) -> Option<String> {
            let spec = spec?;
            if !(spec.starts_with("./") || spec.starts_with("../")) {
                return None;
            }
            let joined = normalize(&format!("{}{spec}", self.dir))?;
            self.files.contains_key(joined.as_str()).then_some(joined)
        }
        fn source(&mut self, s: &StringLiteral<'_>) {
            if let Some(target) = self.target(s.value.as_str()) {
                self.sites.push(Site {
                    start: s.span.start as usize,
                    end: s.span.end as usize,
                    target,
                    dynamic: false,
                });
            }
        }
    }
    impl<'a> Visit<'a> for Finder<'_> {
        fn visit_import_declaration(&mut self, it: &ImportDeclaration<'a>) {
            self.source(&it.source);
        }
        fn visit_export_from_declaration(&mut self, it: &ExportFromDeclaration<'a>) {
            self.source(&it.source);
        }
        fn visit_export_all_declaration(&mut self, it: &ExportAllDeclaration<'a>) {
            self.source(&it.source);
        }
        fn visit_import_expression(&mut self, it: &ImportExpression<'a>) {
            // The minifier writes plain strings as templates: import(`./chunks/x.js`).
            let spec = match it.source.without_parentheses() {
                Expression::StringLiteral(s) => s.value.as_str(),
                Expression::TemplateLiteral(t) if t.expressions.is_empty() && t.quasis.len() == 1 => {
                    t.quasis[0].value.cooked.as_ref().and_then(|c| c.as_str())
                }
                _ => None,
            };
            {
                if let Some(target) = self.target(spec) {
                    if it.options.is_some() || it.phase.is_some() {
                        self.error = Some(format!("import() of chunk {target} with options cannot be lazy-loaded"));
                    }
                    let (start, end) = (it.span.start as usize, it.span.end as usize);
                    self.sites.push(Site { start, end, target, dynamic: true });
                    return;
                }
            }
            walk::walk_import_expression(self, it);
        }
    }
    let dir = file.rfind('/').map_or("./".to_string(), |i| format!("./{}", &file[..=i]));
    let mut finder = Finder { dir: &dir, files, sites: Vec::new(), error: None };
    finder.visit_program(&parsed.program);
    if let Some(e) = finder.error {
        bail!("single-html: {file}: {e}");
    }
    finder.sites.sort_by_key(|s| s.start);
    Ok(finder.sites)
}

/// `./a/./b/../c.js` → `a/c.js`; `None` when it climbs above the output root.
fn normalize(path: &str) -> Option<String> {
    let mut parts: Vec<&str> = Vec::new();
    for part in path.split('/') {
        match part {
            "" | "." => {}
            ".." => {
                parts.pop()?;
            }
            p => parts.push(p),
        }
    }
    Some(parts.join("/"))
}

/// Blob URLs exist only once their text is final, so static imports must not form a cycle.
fn check_acyclic(chunks: &[LinkedChunk]) -> Result<()> {
    let deps: BTreeMap<&str, &[String]> = chunks.iter().map(|c| (c.name.as_str(), c.deps.as_slice())).collect();
    // 0 = unvisited, 1 = on the current path, 2 = done.
    let mut state: HashMap<&str, u8> = HashMap::new();
    fn visit<'a>(
        n: &'a str,
        deps: &BTreeMap<&'a str, &'a [String]>,
        state: &mut HashMap<&'a str, u8>,
        path: &mut Vec<&'a str>,
    ) -> Option<Vec<String>> {
        match state.get(n) {
            Some(2) => return None,
            Some(1) => {
                let from = path.iter().position(|p| *p == n).unwrap_or(0);
                let mut cycle: Vec<String> = path[from..].iter().map(|s| s.to_string()).collect();
                cycle.push(n.to_string());
                return Some(cycle);
            }
            _ => {}
        }
        state.insert(n, 1);
        path.push(n);
        for d in deps.get(n).copied().unwrap_or_default() {
            if let Some(c) = visit(d.as_str(), deps, state, path) {
                return Some(c);
            }
        }
        path.pop();
        state.insert(n, 2);
        None
    }
    for name in deps.keys() {
        if let Some(cycle) = visit(name, &deps, &mut state, &mut Vec::new()) {
            bail!(
                "single-html: chunks import each other in a cycle ({}). One file loads chunks as blob: modules, which needs an acyclic chunk graph: change build.chunks, or move the shared code into a module both import",
                cycle.join(" → ")
            );
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::build::bundle::Chunk;

    fn chunk(file: &str, code: &str, imports: &[&str], entry: bool) -> Chunk {
        Chunk {
            name: file.split('/').next_back().unwrap().split('.').next().unwrap().to_string(),
            file: file.to_string(),
            code: code.to_string(),
            map: None,
            is_entry: entry,
            facade: None,
            imports: imports.iter().map(|s| s.to_string()).collect(),
            dynamic_imports: Vec::new(),
            modules: Vec::new(),
        }
    }

    #[test]
    fn rewrites_static_and_dynamic_chunk_imports() {
        let bundle = Bundle {
            chunks: vec![
                chunk(
                    "chunks/heavy.b.js",
                    "import{a as t}from\"../client.a.js\";import{s}from\"./shared.c.js\";export const run=()=>t+s;",
                    &["client.a.js", "chunks/shared.c.js"],
                    false,
                ),
                chunk(
                    "client.a.js",
                    "export const a=1;const b=document.body;b.onclick=async()=>(await import(\"./chunks/heavy.b.js\")).run();import(\"./other.js\");import(x);import(`./chunks/leaf.d.js`);import(`./chunks/${x}.js`);",
                    &[],
                    true,
                ),
                chunk(
                    "chunks/shared.c.js",
                    "export const s=2;export*from\"./leaf.d.js\";",
                    &["chunks/leaf.d.js"],
                    false,
                ),
                chunk("chunks/leaf.d.js", "export const l=3;", &[], false),
            ],
            ..Default::default()
        };
        let linked = link(&bundle, "client").unwrap();
        let names: Vec<(&str, ChunkKind)> = linked.iter().map(|c| (c.name.as_str(), c.kind)).collect();
        assert_eq!(
            names,
            [
                ("client.a.js", ChunkKind::Entry),
                ("chunks/heavy.b.js", ChunkKind::Lazy),
                ("chunks/leaf.d.js", ChunkKind::Lazy),
                ("chunks/shared.c.js", ChunkKind::Lazy),
            ]
        );
        assert_eq!(
            linked[0].code,
            "export const a=1;const b=document.body;b.onclick=async()=>(await __forgeImport(\"chunks/heavy.b.js\")).run();import(\"./other.js\");import(x);__forgeImport(\"chunks/leaf.d.js\");import(`./chunks/${x}.js`);"
        );
        assert!(linked[0].deps.is_empty());
        assert_eq!(
            linked[1].code,
            "import{a as t}from\"forge-chunk:client.a.js\";import{s}from\"forge-chunk:chunks/shared.c.js\";export const run=()=>t+s;"
        );
        assert_eq!(linked[1].deps, ["client.a.js", "chunks/shared.c.js"]);
        assert_eq!(linked[3].code, "export const s=2;export*from\"forge-chunk:chunks/leaf.d.js\";");
    }

    #[test]
    fn entry_static_imports_are_initial() {
        let bundle = Bundle {
            chunks: vec![
                chunk("client.a.js", "import{v}from\"./chunks/vendor.b.js\";v();", &["chunks/vendor.b.js"], true),
                chunk("chunks/vendor.b.js", "export const v=()=>1;", &[], false),
            ],
            ..Default::default()
        };
        let linked = link(&bundle, "client").unwrap();
        assert_eq!(linked[1].kind, ChunkKind::Initial);
        assert_eq!(linked[0].deps, ["chunks/vendor.b.js"]);
    }

    #[test]
    fn a_static_import_cycle_is_a_readable_error() {
        let bundle = Bundle {
            chunks: vec![
                chunk("client.a.js", "import(\"./chunks/x.b.js\");", &[], true),
                chunk("chunks/x.b.js", "import{y}from\"./y.c.js\";export const x=1;", &["chunks/y.c.js"], false),
                chunk("chunks/y.c.js", "import{x}from\"./x.b.js\";export const y=2;", &["chunks/x.b.js"], false),
            ],
            ..Default::default()
        };
        let err = link(&bundle, "client").unwrap_err().to_string();
        assert!(err.contains("cycle (chunks/x.b.js → chunks/y.c.js → chunks/x.b.js)"), "{err}");
    }

    #[test]
    fn a_missed_import_or_reserved_text_fails_the_build() {
        let missed = Bundle {
            chunks: vec![
                chunk("client.a.js", "const u=\"./chunks/x.b.js\";", &["chunks/x.b.js"], true),
                chunk("chunks/x.b.js", "export const x=1;", &[], false),
            ],
            ..Default::default()
        };
        assert!(link(&missed, "client").unwrap_err().to_string().contains("no import statement"));
        let reserved = Bundle {
            chunks: vec![chunk("client.a.js", "const u=\"forge-chunk:x\";", &[], true)],
            ..Default::default()
        };
        assert!(link(&reserved, "client").unwrap_err().to_string().contains("reserves"));
    }

    #[test]
    fn classic_host_wraps_a_module_body_in_an_async_function() {
        let script =
            classic_host("const a=await Promise.resolve(1);self.onmessage=()=>postMessage(a);export{a,a as b};")
                .unwrap();
        assert_eq!(
            script,
            "(async()=>{\"use strict\";globalThis.importScripts=()=>{throw new TypeError(\"Module scripts don't support importScripts().\")};\nconst a=await Promise.resolve(1);self.onmessage=()=>postMessage(a);\n})().catch((e)=>setTimeout(()=>{throw e}));"
        );
        for module_only in ["import \"./x.js\";", "const u=import.meta.url;", "export * from \"./x.js\";"] {
            let err = classic_host(module_only).unwrap_err().to_string();
            assert!(err.contains("cannot run as a classic worker"), "{module_only}: {err}");
        }
    }

    #[test]
    fn paths_normalize_inside_the_output_root() {
        assert_eq!(normalize("./chunks/../client.js").as_deref(), Some("client.js"));
        assert_eq!(normalize("./chunks/./a/../b.js").as_deref(), Some("chunks/b.js"));
        assert_eq!(normalize("./../x.js"), None);
    }
}
