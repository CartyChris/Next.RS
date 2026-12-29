//! In-process Rolldown. One [`ForgePlugin`] per build handles everything Forge owns:
//! `forge:*` virtual modules, the import policy, CSS collection, asset imports, and
//! the security scan (run in Rolldown's parallel transform phase, app code only).

use std::{
    borrow::Cow,
    collections::{BTreeMap, HashMap},
    path::{Path, PathBuf},
    sync::{Arc, Mutex},
};

use anyhow::{Result, anyhow, bail};
use base64::Engine as _;
use rolldown::{
    AddonOutputOption, Bundler, BundlerOptions, CodeSplittingMode, InnerOptions, InputItem, IsExternal,
    ManualCodeSplittingOptions, MatchGroup, MatchGroupName, MatchGroupTest, ModuleSideEffects, ModuleType,
    OutputFormat, Platform, RawCompressOptions, RawMangleOptions, RawMinifyOptions, RawMinifyOptionsDetailed,
    ResolveOptions, SourceMapType, TreeshakeOptions, TsConfig,
    plugin::{
        HookLoadArgs, HookLoadOutput, HookLoadReturn, HookResolveIdArgs, HookResolveIdOutput, HookResolveIdReturn,
        HookTransformArgs, HookTransformOutput, HookTransformReturn, HookUsage, Plugin, PluginContext,
        PluginContextResolveOptions, SharedLoadPluginContext, SharedTransformPluginContext,
    },
};
use rolldown_common::{Output, side_effects::HookSideEffects};

use super::analyze::{
    FOLD_PATH_CASE, Policy, Violation, analyze, find_asset_urls, is_internal_specifier, path_is_under,
};
use crate::config::{ChunkGroup, LegalComments, Minify, ResolveConfig, Sourcemap, Treeshake};

pub const STATIC_PREFIX: &str = "/_forge/static/";

/// Imported as a URL (or a data URL in single-file builds).
pub const ASSET_EXTS: &[(&str, &str)] = &[
    ("png", "image/png"),
    ("jpg", "image/jpeg"),
    ("jpeg", "image/jpeg"),
    ("gif", "image/gif"),
    ("webp", "image/webp"),
    ("avif", "image/avif"),
    ("svg", "image/svg+xml"),
    ("ico", "image/x-icon"),
    ("bmp", "image/bmp"),
    ("mp3", "audio/mpeg"),
    ("ogg", "audio/ogg"),
    ("wav", "audio/wav"),
    ("m4a", "audio/mp4"),
    ("mp4", "video/mp4"),
    ("webm", "video/webm"),
    ("woff", "font/woff"),
    ("woff2", "font/woff2"),
    ("ttf", "font/ttf"),
    ("otf", "font/otf"),
    ("glb", "model/gltf-binary"),
    ("gltf", "model/gltf+json"),
    ("bin", "application/octet-stream"),
    ("hdr", "image/vnd.radiance"),
    ("exr", "image/x-exr"),
    ("ktx2", "image/ktx2"),
    ("wasm", "application/wasm"),
    ("onnx", "application/octet-stream"),
    ("gguf", "application/octet-stream"),
    ("safetensors", "application/octet-stream"),
];

/// Imported as a string: shaders, prompts, data.
pub const TEXT_EXTS: &[&str] = &["glsl", "vert", "frag", "wgsl", "txt", "md", "csv", "prompt"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    /// Runs in the embedded engine.
    Server,
    /// Runs in the browser.
    Client,
}

#[derive(Debug, Clone)]
pub struct BundleSpec {
    pub root: PathBuf,
    pub inputs: Vec<(String, PathBuf)>,
    pub side: Side,
    pub minify: Minify,
    pub sourcemap: Sourcemap,
    /// Split dynamic imports into chunks. Off = one file.
    pub split: bool,
    /// Asset imports become data URLs instead of files.
    pub inline_assets: bool,
    pub define: Vec<(String, String)>,
    /// `forge:*` specifier → absolute file.
    pub aliases: Vec<(String, PathBuf)>,
    /// Scan app modules with this policy (do it in one build only).
    pub scan: Option<Policy>,
    /// Modules under this directory are Forge's own and are never scanned.
    pub generated_dir: PathBuf,
    /// Policy for worker scripts found in this build (they are scanned in their own build).
    pub policy: Policy,
    /// Nesting level of worker builds (workers that start workers).
    pub depth: u8,
    /// Emit a classic script (IIFE) instead of an ES module.
    pub classic: bool,
    /// The `build.*` Rolldown options from forge.config.json.
    pub rolldown: Arc<RolldownOptions>,
}

/// Rolldown options passed through from `build.*`. Defaults leave Rolldown's own defaults.
#[derive(Debug, Clone, Default)]
pub struct RolldownOptions {
    pub legal_comments: Option<LegalComments>,
    /// Entry builds only (not nested worker builds).
    pub banner: Option<String>,
    pub footer: Option<String>,
    pub external: Vec<String>,
    /// Alias targets already absolute when they were project-relative paths.
    pub resolve: Option<ResolveConfig>,
    pub chunks: Vec<ChunkGroup>,
    pub treeshake: Option<Treeshake>,
}

impl BundleSpec {
    /// Rolldown's options for this build.
    fn options(&self) -> Result<BundlerOptions> {
        let r = &self.rolldown;
        let (minify, keep_names) = match self.minify {
            Minify::Bool(on) => (RawMinifyOptions::Bool(on), None),
            Minify::Options(o) => (
                RawMinifyOptions::Object(Box::new(RawMinifyOptionsDetailed {
                    mangle: o.mangle.then(RawMangleOptions::default),
                    mangle_properties: None,
                    compress: o.compress.then(RawCompressOptions::default),
                    remove_whitespace: o.remove_whitespace,
                    ascii_only: false,
                    legal_comments: None,
                })),
                o.keep_names.then_some(true),
            ),
        };
        let code_splitting = if self.split && !r.chunks.is_empty() {
            let mut groups = Vec::with_capacity(r.chunks.len());
            for g in &r.chunks {
                let test = rolldown_utils::js_regex::HybridRegex::new(&g.test)
                    .map_err(|e| anyhow!("build.chunks `{}`: invalid test regex: {e}", g.name))?;
                groups.push(MatchGroup {
                    name: MatchGroupName::Static(g.name.clone()),
                    test: Some(MatchGroupTest::Regex(test)),
                    priority: g.priority,
                    ..Default::default()
                });
            }
            CodeSplittingMode::Advanced(ManualCodeSplittingOptions { groups: Some(groups), ..Default::default() })
        } else {
            CodeSplittingMode::Bool(self.split)
        };
        let resolve = r.resolve.as_ref().map(|c| ResolveOptions {
            condition_names: (!c.conditions.is_empty()).then(|| c.conditions.clone()),
            main_fields: c.main_fields.clone(),
            alias: (!c.alias.is_empty())
                .then(|| c.alias.iter().map(|(from, to)| (from.clone(), vec![Some(to.clone())])).collect()),
            ..Default::default()
        });
        let top = self.depth == 0;
        Ok(BundlerOptions {
            input: Some(
                self.inputs
                    .iter()
                    .map(|(name, path)| InputItem {
                        name: Some(name.clone()),
                        import: path.to_string_lossy().into_owned(),
                    })
                    .collect(),
            ),
            cwd: Some(self.root.clone()),
            platform: Some(Platform::Browser),
            format: Some(if self.classic { OutputFormat::Iife } else { OutputFormat::Esm }),
            entry_filenames: Some(
                if self.side == Side::Server { "[name].js".to_string() } else { "[name].[hash].js".to_string() }.into(),
            ),
            chunk_filenames: Some("chunks/[name].[hash].js".to_string().into()),
            minify: Some(minify),
            keep_names,
            sourcemap: match self.sourcemap {
                Sourcemap::Off => None,
                Sourcemap::File => Some(SourceMapType::File),
                Sourcemap::Inline => Some(SourceMapType::Inline),
                Sourcemap::Hidden => Some(SourceMapType::Hidden),
            },
            define: Some(self.define.iter().cloned().collect()),
            tsconfig: Some(TsConfig::Auto(true)),
            code_splitting: Some(code_splitting),
            // Rolldown (1.3.2, still 1.6.0) can move its runtime helpers into a shared chunk that then
            // runs before chunks that come first in source order (tests/babylon_split.rs).
            // Strict order keeps source order; on-demand wrapping wraps only the modules that need it.
            strict_execution_order: self.split.then_some(true),
            experimental: self
                .split
                .then(|| rolldown_common::ExperimentalOptions { on_demand_wrapping: Some(true), ..Default::default() }),
            legal_comments: r.legal_comments.map(|l| match l {
                LegalComments::None => rolldown::LegalComments::None,
                LegalComments::Inline => rolldown::LegalComments::Inline,
            }),
            post_banner: r.banner.clone().filter(|_| top).map(|b| AddonOutputOption::String(Some(b))),
            post_footer: r.footer.clone().filter(|_| top).map(|f| AddonOutputOption::String(Some(f))),
            external: (!r.external.is_empty()).then(|| IsExternal::from(r.external.clone())),
            resolve,
            treeshake: match r.treeshake {
                None => TreeshakeOptions::default(),
                Some(Treeshake::Bool(on)) => TreeshakeOptions::Boolean(on),
                Some(Treeshake::Options(o)) => TreeshakeOptions::Option(InnerOptions {
                    module_side_effects: ModuleSideEffects::Boolean(o.module_side_effects),
                    ..Default::default()
                }),
            },
            ..Default::default()
        })
    }
}

#[derive(Debug, Clone)]
pub struct Chunk {
    pub name: String,
    pub file: String,
    pub code: String,
    pub map: Option<String>,
    pub is_entry: bool,
    /// The module this chunk was created for (entry or dynamic-import target).
    pub facade: Option<String>,
    /// Chunks this one imports statically / with `import()` (file names).
    pub imports: Vec<String>,
    pub dynamic_imports: Vec<String>,
    pub modules: Vec<(String, usize)>,
}

#[derive(Debug, Default)]
pub struct Bundle {
    pub chunks: Vec<Chunk>,
    /// Every imported stylesheet, in import order.
    pub css: String,
    /// Extra output files (`assets/…`): `(relative path, bytes)`.
    pub files: Vec<(String, Vec<u8>)>,
    pub warnings: Vec<String>,
    /// `import("…")` in app modules (not packages, not Forge's own): `(importer id, specifier)`.
    pub app_dynamic_imports: Vec<(String, String)>,
}

impl Bundle {
    pub fn entry(&self, name: &str) -> Option<&Chunk> {
        self.chunks.iter().find(|c| c.is_entry && c.name == name)
    }

    /// `chunk` plus everything it statically imports, transitively (file names, deduplicated).
    pub fn static_closure(&self, chunk: &Chunk) -> Vec<String> {
        let by_file: HashMap<&str, &Chunk> = self.chunks.iter().map(|c| (c.file.as_str(), c)).collect();
        let mut out = vec![chunk.file.clone()];
        let mut i = 0;
        while i < out.len() {
            if let Some(c) = by_file.get(out[i].as_str()) {
                for import in &c.imports {
                    if !out.contains(import) {
                        out.push(import.clone());
                    }
                }
            }
            i += 1;
        }
        out
    }
}

pub async fn bundle(spec: BundleSpec) -> Result<Bundle> {
    let state = Arc::new(Mutex::new(PluginState::default()));
    let plugin = ForgePlugin {
        spec: Arc::new(spec.clone()),
        aliases: spec.aliases.iter().map(|(k, v)| (k.clone(), v.to_string_lossy().into_owned())).collect(),
        side: spec.side,
        inline_assets: spec.inline_assets,
        scan: spec.scan,
        root: spec.root.to_string_lossy().into_owned(),
        // Canonical, as the resolver's module ids are.
        generated_dir: std::fs::canonicalize(&spec.generated_dir)
            .unwrap_or_else(|_| spec.generated_dir.clone())
            .to_string_lossy()
            .into_owned(),
        state: state.clone(),
    };

    let options = spec.options()?;

    let mut bundler = Bundler::with_plugins(options, vec![<ForgePlugin as Plugin>::new_shared(plugin)])
        .map_err(|e| anyhow!("{e}"))?;
    let result = catch_bundler_panic(bundler.generate()).await?;
    let _ = bundler.close().await;
    let mut state = std::mem::take(&mut *state.lock().unwrap());

    if !state.violations.is_empty() {
        state.violations.sort_by(|a, b| (&a.file, a.line, a.column).cmp(&(&b.file, b.line, b.column)));
        let list: Vec<String> = state.violations.iter().map(|v| format!("  {v}")).collect();
        bail!("security policy violations:\n{}", list.join("\n"));
    }
    let output = result.map_err(|e| {
        anyhow!("{}", e.iter().map(|d| clean_diagnostic(&d.to_string())).collect::<Vec<_>>().join("\n"))
    })?;

    // An unresolved import would become an external import that fails at runtime: fail now.
    let (unresolved, warnings): (Vec<String>, Vec<String>) =
        output.warnings.iter().map(|w| w.to_string()).partition(|w| w.starts_with("Could not resolve"));
    if !unresolved.is_empty() {
        let lines: Vec<String> = unresolved.iter().map(|w| format!("  {}{}", w.trim(), node_hint(w))).collect();
        bail!("unresolved imports (missing `npm install`?):\n{}", lines.join("\n"));
    }
    let mut out =
        Bundle { warnings, app_dynamic_imports: std::mem::take(&mut state.dynamic_imports), ..Default::default() };
    let mut maps: HashMap<String, String> = HashMap::new();
    for item in output.assets {
        match item {
            Output::Chunk(c) => {
                let file = c.filename.to_string();
                out.chunks.push(Chunk {
                    name: c.name.to_string(),
                    map: c.map.as_ref().map(|m| m.to_json_string()),
                    code: c.code.clone(),
                    is_entry: c.is_entry,
                    facade: c.facade_module_id.as_ref().map(|m| m.to_string()),
                    imports: c.imports.iter().map(|s| s.to_string()).collect(),
                    dynamic_imports: c.dynamic_imports.iter().map(|s| s.to_string()).collect(),
                    modules: c
                        .modules
                        .keys
                        .iter()
                        .zip(&c.modules.values)
                        .map(|(k, v)| (k.to_string(), v.rendered_byte_length()))
                        .collect(),
                    file,
                });
            }
            Output::Asset(a) => {
                let name = a.filename.to_string();
                if name.ends_with(".map") {
                    maps.insert(name, String::from_utf8_lossy(a.source.as_bytes()).into_owned());
                } else {
                    out.files.push((name, a.source.as_bytes().to_vec()));
                }
            }
        }
    }
    for chunk in &mut out.chunks {
        if let Some(map) = maps.remove(&format!("{}.map", chunk.file)) {
            chunk.map = Some(map);
        }
        if spec.sourcemap == Sourcemap::Inline {
            // Already in the code as a data: URL; no map file.
            chunk.map = None;
        }
    }

    // Stylesheets in the order their modules execute, entry chunk first.
    let mut seen = std::collections::HashSet::new();
    for chunk in &out.chunks {
        for (id, _) in &chunk.modules {
            if let Some(css) = state.css.get(id)
                && seen.insert(id.clone())
            {
                out.css.push_str(&format!("/* {} */\n{}\n", relative(&spec.root, id), css.trim_end()));
            }
        }
    }
    out.files.extend(std::mem::take(&mut state.assets));
    Ok(out)
}

/// A panic inside Rolldown (a bundler bug) becomes a build error instead of crashing forge.
async fn catch_bundler_panic<T>(generate: impl std::future::Future<Output = T>) -> Result<T> {
    use futures_util::FutureExt as _;
    std::panic::AssertUnwindSafe(generate).catch_unwind().await.map_err(|panic| {
        let message = panic
            .downcast_ref::<String>()
            .map(String::as_str)
            .or_else(|| panic.downcast_ref::<&str>().copied())
            .unwrap_or("no message");
        let mut short: String = message.chars().take(400).collect();
        if short.len() < message.len() {
            short.push('…');
        }
        anyhow!(
            "the bundler (Rolldown) crashed in its generate stage (code splitting and chunk linking): {short}\n  \
             This is a Rolldown bug, not an error in your code. Workaround: set \"build\": {{ \"codeSplitting\": false }} \
             in forge.config.json to bundle without lazy chunks."
        )
    })
}

const NODE_BUILTINS: &[&str] = &[
    "assert",
    "async_hooks",
    "buffer",
    "child_process",
    "cluster",
    "crypto",
    "dgram",
    "dns",
    "events",
    "fs",
    "fs/promises",
    "http",
    "http2",
    "https",
    "inspector",
    "module",
    "net",
    "os",
    "path",
    "perf_hooks",
    "process",
    "querystring",
    "readline",
    "stream",
    "string_decoder",
    "timers",
    "tls",
    "tty",
    "url",
    "util",
    "v8",
    "vm",
    "worker_threads",
    "zlib",
];

fn node_hint(warning: &str) -> &'static str {
    let spec = warning.split('\'').nth(1).unwrap_or_default();
    let name = spec.strip_prefix("node:").unwrap_or(spec);
    if spec.starts_with("node:") || NODE_BUILTINS.contains(&name) {
        " (a Node.js built-in: Forge runs server code in an embedded engine with web APIs such as fetch, not Node)"
    } else {
        ""
    }
}

/// Rolldown reports plugin errors as internal bugs with a debug dump; keep only our message.
fn clean_diagnostic(msg: &str) -> String {
    let msg = msg.split("\n\nStack backtrace:").next().unwrap_or(msg);
    match msg.strip_prefix("Something went wrong inside rolldown, please report this problem at https://github.com/rolldown/rolldown/issues.") {
        Some(rest) => match rest.find("Caused by:") {
            Some(i) => rest[i + 10..].lines().map(str::trim).filter(|l| !l.is_empty()).collect::<Vec<_>>().join("\n"),
            None => rest.trim().to_string(),
        },
        None => msg.trim().to_string(),
    }
}

fn relative(root: &Path, id: &str) -> String {
    Path::new(id).strip_prefix(root).map(|p| p.to_string_lossy().replace('\\', "/")).unwrap_or_else(|_| id.to_string())
}

pub fn content_hash(bytes: &[u8]) -> String {
    let hash = blake3::hash(bytes);
    hash.to_hex()[..10].to_string()
}

#[derive(Debug, Default)]
struct PluginState {
    css: HashMap<String, String>,
    /// `new URL(...)` replacements already computed, by target file and whether a module worker starts it.
    urls: HashMap<(PathBuf, bool), String>,
    assets: BTreeMap<String, Vec<u8>>,
    violations: Vec<Violation>,
    dynamic_imports: Vec<(String, String)>,
}

#[derive(Debug)]
struct ForgePlugin {
    spec: Arc<BundleSpec>,
    aliases: HashMap<String, String>,
    side: Side,
    inline_assets: bool,
    scan: Option<Policy>,
    root: String,
    generated_dir: String,
    state: Arc<Mutex<PluginState>>,
}

impl ForgePlugin {
    /// Public URL of an asset (or a data URL when inlining). Client builds record the file.
    fn asset_url(&self, path: &Path, bytes: Vec<u8>) -> String {
        let ext = extension(&path.to_string_lossy()).to_ascii_lowercase();
        if self.inline_assets {
            let mime = ASSET_EXTS.iter().find(|(e, _)| *e == ext).map_or("application/octet-stream", |(_, m)| m);
            return format!("data:{mime};base64,{}", base64::engine::general_purpose::STANDARD.encode(&bytes));
        }
        let name = format!("assets/{}.{}.{ext}", safe_stem(path), content_hash(&bytes));
        let url = format!("{STATIC_PREFIX}{name}");
        // Recorded on both sides: a loader or API route may be the only importer.
        self.state.lock().unwrap().assets.insert(name, bytes);
        url
    }

    /// The replacement for `new URL("./target", import.meta.url)`: scripts become separately
    /// bundled worker files, anything else an asset; single-file builds inline both.
    /// `module_worker`: the URL is the first argument of `new Worker(…, { type: "module" })`.
    async fn url_expression(&self, target: &Path, importer: &str, module_worker: bool) -> anyhow::Result<String> {
        let from = relative(Path::new(&self.root), importer);
        let target =
            target.canonicalize().map_err(|_| anyhow!("{from}: `new URL()` target {} not found", target.display()))?;
        if self.in_generated(&target.to_string_lossy()) && !self.in_generated(importer) {
            bail!(
                "{from}: `new URL()` target {} is one of Forge's generated files, which cannot be imported from app code",
                relative(Path::new(&self.root), &target.to_string_lossy())
            );
        }
        let key = (target.clone(), module_worker);
        if let Some(done) = self.state.lock().unwrap().urls.get(&key) {
            return Ok(done.clone());
        }
        let ext = extension(&target.to_string_lossy()).to_ascii_lowercase();
        let script = matches!(ext.as_str(), "js" | "jsx" | "ts" | "tsx" | "mjs" | "mts");
        let expr = if !script {
            let url = self.asset_url(&target, std::fs::read(&target)?);
            if self.inline_assets {
                format!("new URL({})", serde_json::to_string(&url)?)
            } else {
                format!("new URL({}, import.meta.url)", serde_json::to_string(&url)?)
            }
        } else if self.side == Side::Server {
            // Workers never run on the server; keep module evaluation from failing.
            format!(
                "new URL({}, import.meta.url)",
                serde_json::to_string(&format!("{STATIC_PREFIX}workers/{}.js", safe_stem(&target)))?
            )
        } else {
            if self.spec.depth >= 4 {
                bail!("{from}: workers nested more than 4 levels deep");
            }
            let stem = safe_stem(&target);
            let nested = BundleSpec {
                inputs: vec![(stem.clone(), target.clone())],
                split: false,
                scan: Some(self.spec.policy),
                depth: self.spec.depth + 1,
                // file:// pages have an opaque origin: only classic workers start from Blob URLs.
                classic: self.inline_assets,
                ..(*self.spec).clone()
            };
            let name = relative(Path::new(&self.root), &target.to_string_lossy());
            let built = Box::pin(bundle(nested.clone())).await;
            // Single file: a `{ type: "module" }` worker whose code needs a module (top-level await,
            // or an `import()` of its own code) is a module worker; every other worker stays classic.
            let module = self.inline_assets
                && module_worker
                && match &built {
                    Ok(b) => b.app_dynamic_imports.iter().any(|(_, s)| s.starts_with("./") || s.starts_with("../")),
                    Err(e) => e.to_string().contains("top-level await"),
                };
            if module {
                let built = Box::pin(bundle(BundleSpec { split: true, classic: false, ..nested }))
                    .await
                    .map_err(|e| anyhow!("worker {name}: {e}"))?;
                let linked = super::chunks::link(&built, &stem).map_err(|e| anyhow!("worker {name}: {e}"))?;
                let table = super::chunks::worker_table(&linked)?;
                self.state.lock().unwrap().assets.extend(built.files);
                let expr = format!(
                    "new URL(globalThis.__forgeModuleWorkerUrl({}, {table}))",
                    serde_json::to_string(&linked[0].name)?
                );
                self.state.lock().unwrap().urls.insert(key, expr.clone());
                return Ok(expr);
            }
            let built = built.map_err(|e| anyhow!("worker {name}: {e}"))?;
            let code = built.entry(&stem).map(|c| c.code.clone()).unwrap_or_default();
            let mut state = self.state.lock().unwrap();
            state.assets.extend(built.files);
            if self.inline_assets {
                format!("new URL(globalThis.__forgeWorkerUrl({}))", serde_json::to_string(&code)?)
            } else {
                let name = format!("workers/{stem}.{}.js", content_hash(code.as_bytes()));
                state.assets.insert(name.clone(), code.into_bytes());
                format!("new URL({}, import.meta.url)", serde_json::to_string(&format!("{STATIC_PREFIX}{name}"))?)
            }
        };
        self.state.lock().unwrap().urls.insert(key, expr.clone());
        Ok(expr)
    }

    fn is_app_module(&self, id: &str) -> bool {
        id.starts_with(&self.root) && !id.contains("/node_modules/") && !self.in_generated(id)
    }

    /// Whether a module id is one of Forge's generated files: by its real path, and ignoring
    /// letter case where the file system does.
    fn in_generated(&self, id: &str) -> bool {
        let dir = Path::new(&self.generated_dir);
        let path = Path::new(id);
        if path_is_under(path, dir, FOLD_PATH_CASE) {
            return true;
        }
        path.is_absolute() && std::fs::canonicalize(path).is_ok_and(|real| path_is_under(&real, dir, FOLD_PATH_CASE))
    }
}

fn extension(id: &str) -> &str {
    Path::new(id).extension().and_then(|e| e.to_str()).unwrap_or("")
}

impl Plugin for ForgePlugin {
    fn name(&self) -> Cow<'static, str> {
        "forge".into()
    }

    fn register_hook_usage(&self) -> HookUsage {
        HookUsage::ResolveId | HookUsage::Load | HookUsage::Transform
    }

    async fn resolve_id(&self, ctx: &PluginContext, args: &HookResolveIdArgs<'_>) -> HookResolveIdReturn {
        let spec = args.specifier;
        if let Some(path) = self.aliases.get(spec) {
            return Ok(Some(HookResolveIdOutput::from_id(path.as_str())));
        }
        // Forge's own entries and runtime may reach internals; nothing else may.
        let Some(importer) = args.importer.filter(|i| !self.in_generated(i)) else { return Ok(None) };
        let from = relative(Path::new(&self.root), importer);
        if spec.starts_with("forge:") {
            let mut known: Vec<&str> = self.aliases.keys().map(String::as_str).collect();
            known.sort_unstable();
            if is_internal_specifier(spec) {
                bail!("`{spec}` (imported by {from}) is internal to Forge");
            }
            bail!("unknown module `{spec}` (imported by {from}); available: {}", known.join(", "));
        }
        if is_internal_specifier(spec) {
            bail!("`{spec}` (imported by {from}) is internal to Forge");
        }
        if ["http:", "https:", "data:", "blob:"].iter().any(|p| spec.starts_with(p)) {
            bail!("remote import `{spec}` (in {from}) is denied: install the package so it is bundled");
        }
        if spec.starts_with("node:") && self.side == Side::Client {
            bail!("`{spec}` (in {from}) is a Node.js built-in and does not exist in the browser");
        }
        // The policy follows where an import resolves, not how it is spelled (`./`, `//`, links,
        // aliases, tsconfig paths, another outDir). Rolldown then resolves it again as usual.
        let options = PluginContextResolveOptions { import_kind: args.kind, ..Default::default() };
        if let Ok(resolved) = ctx.resolve(spec, Some(importer), Some(options)).await?
            && !resolved.external.is_external()
            && self.in_generated(resolved.id.as_str())
        {
            bail!(
                "`{spec}` (imported by {from}) is {}, one of Forge's generated files, which cannot be imported from app code; use the forge:* modules",
                relative(Path::new(&self.root), resolved.id.as_str())
            );
        }
        Ok(None)
    }

    async fn load(&self, _ctx: SharedLoadPluginContext, args: &HookLoadArgs<'_>) -> HookLoadReturn {
        let id = args.id;
        let ext = extension(id).to_ascii_lowercase();
        if ext == "css" {
            if self.side == Side::Client {
                let css = std::fs::read_to_string(id)?;
                self.state.lock().unwrap().css.insert(id.to_string(), css);
            }
            // Kept as a side-effect module so its position in the module order survives tree-shaking.
            return Ok(Some(HookLoadOutput {
                code: "".into(),
                module_type: Some(ModuleType::Js),
                side_effects: Some(HookSideEffects::NoTreeshake),
                ..Default::default()
            }));
        }
        if TEXT_EXTS.contains(&ext.as_str()) {
            let text = std::fs::read_to_string(id)?;
            let code = format!("export default {};", serde_json::to_string(&text)?);
            return Ok(Some(HookLoadOutput {
                code: code.into(),
                module_type: Some(ModuleType::Js),
                ..Default::default()
            }));
        }
        if ASSET_EXTS.iter().any(|(e, _)| *e == ext) {
            let url = self.asset_url(Path::new(id), std::fs::read(id)?);
            let code = format!("export default {};", serde_json::to_string(&url)?);
            return Ok(Some(HookLoadOutput {
                code: code.into(),
                module_type: Some(ModuleType::Js),
                ..Default::default()
            }));
        }
        Ok(None)
    }

    async fn transform(&self, _ctx: SharedTransformPluginContext, args: &HookTransformArgs<'_>) -> HookTransformReturn {
        if !matches!(extension(args.id), "js" | "jsx" | "ts" | "tsx" | "mjs" | "mts" | "cjs" | "cts") {
            return Ok(None);
        }
        if let Some(policy) = self.scan.filter(|_| self.is_app_module(args.id)) {
            let file = relative(Path::new(&self.root), args.id);
            let analysis = analyze(&file, args.code, policy)?;
            let mut state = self.state.lock().unwrap();
            state.dynamic_imports.extend(analysis.dynamic_imports.into_iter().map(|s| (args.id.to_string(), s)));
            state.violations.extend(analysis.violations);
        }
        if !(args.code.contains("import.meta.url") && args.code.contains("URL")) {
            return Ok(None);
        }
        // Syntax errors are left for Rolldown to report.
        let Ok(found) = find_asset_urls(args.id, args.code) else { return Ok(None) };
        if found.is_empty() {
            return Ok(None);
        }
        let mut code = args.code.to_string();
        let dir = Path::new(args.id).parent().unwrap_or(Path::new("/"));
        let (mut inline_worker, mut module_worker) = (false, false);
        for url in found.iter().rev() {
            let replacement = self.url_expression(&dir.join(&url.specifier), args.id, url.module_worker).await?;
            inline_worker |= replacement.starts_with("new URL(globalThis.__forgeWorkerUrl(");
            module_worker |= replacement.starts_with("new URL(globalThis.__forgeModuleWorkerUrl(");
            code.replace_range(url.start..url.end, &replacement);
        }
        if module_worker {
            code.insert_str(0, &format!("globalThis.__forgeModuleWorkerUrl ??= ({MODULE_WORKER_HELPER})();\n"));
        }
        if inline_worker {
            // Installed before any statement of the module runs, so even the first `new Worker`
            // (whose callee is resolved before its arguments) sees the patched constructor.
            code.insert_str(
                0,
                &format!("globalThis.__forgeWorkerUrl ??= ({INLINE_WORKER_HELPER})(globalThis.Worker);\n"),
            );
        }
        Ok(Some(HookTransformOutput { code: Some(code), ..Default::default() }))
    }
}

/// Single-file builds: turns worker source into a Blob URL, and lets `new Worker(url, { type: "module" })`
/// start those (classic, self-contained) bundles from `file://`, where module workers are refused.
/// Single-file module workers: `(entry, [[chunk, segments], …])` → a `blob:` URL for
/// `new Worker(url, { type: "module" })`. The page makes every blob (WebKit refuses blob URLs made
/// inside a worker of a `file://` page): each chunk's code with its static imports' blob URLs put
/// in (odd segments name the imported chunk), a boot module defining the worker's own
/// `__forgeImport` over those URLs, and a root module importing the boot module, then the entry.
/// Chunks are evaluated only when imported. Memoized per entry, so restarting a worker makes no new blobs.
const MODULE_WORKER_HELPER: &str = r#"() => { const R = new Map(), B = (s) => URL.createObjectURL(new Blob([s], { type: "text/javascript" })); return (e, t) => { let r = R.get(e); if (r === undefined) { const T = new Map(t), U = new Map(), u = (n) => { let x = U.get(n); if (x === undefined) { const s = T.get(n); if (!s) throw new Error("forge: missing worker chunk " + n); x = B(s.map((p, i) => (i % 2 ? JSON.stringify(u(p)) : p)).join("")); U.set(n, x); } return x; }; const m = JSON.stringify([...T.keys()].map((n) => [n, u(n)])); r = B("import" + JSON.stringify(B("globalThis.__forgeImport=(m=>n=>{const u=m.get(n);if(u===undefined)throw new Error(\"forge: missing chunk \"+n);return import(u)})(new Map(" + m + "));")) + ";import" + JSON.stringify(u(e)) + ";"); R.set(e, r); } return r; }; }"#;

const INLINE_WORKER_HELPER: &str = "(W) => { const urls = new Set(); if (W) globalThis.Worker = class extends W { constructor(u, o) { super(u, o && o.type === \"module\" && urls.has(String(u)) ? { ...o, type: \"classic\" } : o); } }; return (code) => { const u = URL.createObjectURL(new Blob([code], { type: \"text/javascript\" })); urls.add(u); return u; }; }";

fn safe_stem(path: &Path) -> String {
    let stem = path.file_stem().and_then(|s| s.to_str()).unwrap_or("asset");
    stem.chars().map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' }).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn plugin_errors_are_unwrapped() {
        let raw = "Something went wrong inside rolldown, please report this problem at https://github.com/rolldown/rolldown/issues.\nplugin `forge` threw an error\n\nCaused by:\n    remote import `https://x` (in app/page.tsx) is denied\n\nStack backtrace:\n   0: foo";
        assert_eq!(clean_diagnostic(raw), "remote import `https://x` (in app/page.tsx) is denied");
        assert_eq!(clean_diagnostic("  [UNRESOLVED_IMPORT] x  "), "[UNRESOLVED_IMPORT] x");
        assert!(node_hint("Could not resolve 'node:fs' in a.js").contains("Node.js built-in"));
        assert!(node_hint("Could not resolve 'fs/promises' in a.js").contains("Node.js built-in"));
        assert_eq!(node_hint("Could not resolve 'lodash' in a.js"), "");
    }

    #[tokio::test]
    async fn a_bundler_panic_is_a_build_error() {
        let err = catch_bundler_panic::<()>(async { panic!("the runtime host 7 changes the evaluation order") })
            .await
            .unwrap_err()
            .to_string();
        assert!(err.contains("generate stage"), "{err}");
        assert!(err.contains("the runtime host 7 changes the evaluation order"), "{err}");
        assert!(err.contains(r#""codeSplitting": false"#), "{err}");
        assert_eq!(catch_bundler_panic(async { 42 }).await.unwrap(), 42);
    }
}
