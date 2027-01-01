//! Project configuration: `forge.config.json` plus the build target/mode enums.
//!
//! The config file is plain JSON on purpose: reading it never executes user code.

use std::{
    collections::{BTreeMap, BTreeSet},
    fmt,
    path::{Component, Path, PathBuf},
    str::FromStr,
};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};

pub const CONFIG_FILE: &str = "forge.config.json";

/// What a build produces.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Target {
    /// SSR app served by `forge start`.
    Server,
    /// Prerendered multi-file site for any static host.
    Static,
    /// One self-contained `index.html`.
    SingleHtml,
    /// Planned. Selecting it is an error until it exists.
    WasmHost,
}

impl Target {
    pub fn as_str(self) -> &'static str {
        match self {
            Target::Server => "server",
            Target::Static => "static",
            Target::SingleHtml => "single-html",
            Target::WasmHost => "wasm-host",
        }
    }
}

impl fmt::Display for Target {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl FromStr for Target {
    type Err = anyhow::Error;
    fn from_str(s: &str) -> Result<Self> {
        Ok(match s {
            "server" => Target::Server,
            "static" => Target::Static,
            "single-html" | "single" | "html" => Target::SingleHtml,
            "wasm-host" => Target::WasmHost,
            other => bail!("unknown target `{other}` (expected server, static, single-html)"),
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Dev,
    Prod,
}

impl Mode {
    pub fn is_dev(self) -> bool {
        self == Mode::Dev
    }
    pub fn node_env(self) -> &'static str {
        if self.is_dev() { "development" } else { "production" }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Config {
    pub app_dir: String,
    pub public_dir: String,
    /// Build cache + server artifacts.
    pub out_dir: String,
    /// Output of `static` and `single-html` targets.
    pub dist_dir: String,
    /// Default document title when a page exports no `meta.title`.
    pub title: String,
    pub lang: String,
    pub server: ServerConfig,
    pub security: SecurityConfig,
    pub build: BuildConfig,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            app_dir: "app".into(),
            public_dir: "public".into(),
            out_dir: ".forge".into(),
            dist_dir: "dist".into(),
            title: "Forge App".into(),
            lang: "en".into(),
            server: ServerConfig::default(),
            security: SecurityConfig::default(),
            build: BuildConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ServerConfig {
    pub host: String,
    pub port: u16,
    /// JS worker threads. 0 = one per core (max 8).
    pub workers: usize,
    /// Environment variables server code may read via `ctx.env`. Nothing else is visible.
    pub env: Vec<String>,
    /// Hosts server-side `fetch()` may reach (`api.example.com`, `*.example.com`, or `*`).
    /// Empty = no outbound network.
    pub allow_fetch: Vec<String>,
    /// Per-worker JS heap cap.
    pub memory_limit_mb: usize,
    /// Wall-clock budget for a request before the client gets a 504.
    pub timeout_ms: u64,
    /// Longest uninterrupted synchronous JS run before the worker is recycled.
    pub cpu_ms: u64,
    pub max_body_bytes: usize,
    pub page_cache_entries: usize,
    /// One line per request on stdout (always on in `forge dev`).
    pub access_log: bool,
    /// Cancel the timers, macrotasks and fetches a request started once its response ends.
    #[serde(skip_serializing_if = "is_true")]
    pub request_scope: bool,
    /// Host op families server code may use. Unset: all of them.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub capabilities: Option<Vec<Capability>>,
    /// QuickJS stack limit per worker; deeper recursion throws a JS error.
    #[serde(skip_serializing_if = "is_default_stack")]
    pub stack_limit_kb: usize,
    /// Fake services for `forge dev` and `forge test`; refused in production.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub provide: Option<Provide>,
}

pub const DEFAULT_STACK_LIMIT_KB: usize = 8192;

fn is_true(v: &bool) -> bool {
    *v
}

fn is_default_stack(v: &usize) -> bool {
    *v == DEFAULT_STACK_LIMIT_KB
}

/// A family of host ops (`server.capabilities`).
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Capability {
    Fetch,
    Cache,
    Realtime,
    Env,
    Random,
    Timers,
}

impl Capability {
    pub const ALL: [Capability; 6] = [
        Capability::Fetch,
        Capability::Cache,
        Capability::Realtime,
        Capability::Env,
        Capability::Random,
        Capability::Timers,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Capability::Fetch => "fetch",
            Capability::Cache => "cache",
            Capability::Realtime => "realtime",
            Capability::Env => "env",
            Capability::Random => "random",
            Capability::Timers => "timers",
        }
    }
}

/// `server.provide`: canned responses in place of real services (dev and tests only).
#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(default, deny_unknown_fields)]
pub struct Provide {
    /// URL prefix -> fixture file (relative to the project) or an injected fault.
    pub fetch: BTreeMap<String, Provided>,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Provided {
    Fixture(String),
    Fault(Fault),
}

/// `{ "status": 503 }` answers with that status; `{ "error": "reset" }` fails the fetch.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub struct Fault {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<FaultError>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum FaultError {
    Reset,
}

impl Default for ServerConfig {
    fn default() -> Self {
        Self {
            host: "127.0.0.1".into(),
            port: 3000,
            workers: 0,
            env: Vec::new(),
            allow_fetch: Vec::new(),
            memory_limit_mb: 256,
            timeout_ms: 15_000,
            cpu_ms: 2_000,
            max_body_bytes: 1 << 20,
            page_cache_entries: 1024,
            access_log: false,
            request_scope: true,
            capabilities: None,
            stack_limit_kb: DEFAULT_STACK_LIMIT_KB,
            provide: None,
        }
    }
}

impl ServerConfig {
    /// The runtime settings that a type cannot express.
    pub fn check(&self) -> Result<()> {
        if !(64..=65_536).contains(&self.stack_limit_kb) {
            bail!("server.stackLimitKb must be between 64 and 65536 (got {})", self.stack_limit_kb);
        }
        for (prefix, entry) in self.provide.iter().flat_map(|p| &p.fetch) {
            if !(prefix.starts_with("http://") || prefix.starts_with("https://")) {
                bail!("server.provide.fetch key {prefix:?} must be an http:// or https:// URL prefix");
            }
            match entry {
                Provided::Fixture(path) => {
                    let p = Path::new(path);
                    let inside = !path.is_empty()
                        && !p.is_absolute()
                        && p.components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir));
                    if !inside {
                        bail!("server.provide.fetch {prefix:?}: fixture {path:?} must be a file inside the project");
                    }
                }
                Provided::Fault(Fault { status: Some(s), error: None }) if (100..=599).contains(s) => {}
                Provided::Fault(Fault { status: None, error: Some(_) }) => {}
                Provided::Fault(_) => bail!(
                    "server.provide.fetch {prefix:?}: a fault is {{ \"status\": 100-599 }} or {{ \"error\": \"reset\" }}"
                ),
            }
        }
        Ok(())
    }

    pub fn worker_count(&self) -> usize {
        match self.workers {
            0 => std::thread::available_parallelism().map_or(1, |n| n.get()).min(8),
            n => n,
        }
    }
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct SecurityConfig {
    /// Allow `eval` / `new Function` in app source. Off by default.
    pub allow_eval: bool,
    /// `false` disables the Content-Security-Policy header, a string replaces it.
    pub csp: Option<Csp>,
    /// Extra origins appended to the default CSP's `connect-src`.
    pub connect_src: Vec<String>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(untagged)]
pub enum Csp {
    Enabled(bool),
    Custom(String),
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct BuildConfig {
    /// Defaults to true in production builds. `{ compress, mangle, keepNames, removeWhitespace }`
    /// picks Rolldown's minifier passes.
    pub minify: Option<Minify>,
    /// `true` (map files), `"inline"`, `"hidden"` (map files, no `sourceMappingURL`) or `false`.
    /// Defaults to true in dev builds of the server target.
    pub sourcemap: Option<Sourcemap>,
    /// single-html: ship the script deflated and inflate it in the browser.
    /// `"auto"` (default) does so when it makes the file meaningfully smaller.
    pub compress: Compress,
    /// Extra compile-time replacements, e.g. `{"__VERSION__": "\"1.2.3\""}`.
    pub define: BTreeMap<String, String>,
    /// Rust libraries compiled before bundling and imported as `forge:wasm/<name>`.
    pub wasm: Vec<WasmConfig>,
    /// single-html: fail the build on any runtime URL and pin the script with a CSP `<meta>`.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub offline: bool,
    /// URL prefixes an offline build may still reference, e.g. `"https://api.example.com/"`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub offline_allow: Vec<String>,
    /// single-html: size limits for the output file.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub budget: Option<Budget>,
    /// Rolldown `legalComments`: keep `/*! … */` and `@license` comments (`"inline"`) or drop them.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub legal_comments: Option<LegalComments>,
    /// Text placed verbatim before / after each client chunk (after minification).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub banner: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub footer: Option<String>,
    /// Server target only: imports left to the runtime instead of bundled (exact specifiers).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub external: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resolve: Option<ResolveConfig>,
    /// Rolldown advanced chunking groups: modules whose id matches `test` go to chunk `name`.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub chunks: Vec<ChunkGroup>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub treeshake: Option<Treeshake>,
    /// Split dynamic imports into chunks. Unset: always for server and static; single-html
    /// splits when app code lazy-loads a module with `import()`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub code_splitting: Option<bool>,
}

/// `build.minify`: a boolean, or which minifier passes run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum Minify {
    Bool(bool),
    Options(MinifyOptions),
}

impl Minify {
    /// Is insignificant whitespace removed? (Stylesheets follow this; the other passes are JS only.)
    pub fn whitespace(self) -> bool {
        match self {
            Minify::Bool(on) => on,
            Minify::Options(o) => o.remove_whitespace,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct MinifyOptions {
    pub compress: bool,
    pub mangle: bool,
    /// Keep function and class names (`fn.name`) through compression and mangling.
    pub keep_names: bool,
    pub remove_whitespace: bool,
}

impl Default for MinifyOptions {
    fn default() -> Self {
        Self { compress: true, mangle: true, keep_names: false, remove_whitespace: true }
    }
}

/// `build.sourcemap`: `true`, `false`, `"inline"` or `"hidden"`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Sourcemap {
    Off,
    File,
    Inline,
    Hidden,
}

impl Serialize for Sourcemap {
    fn serialize<S: serde::Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        match self {
            Sourcemap::Off => s.serialize_bool(false),
            Sourcemap::File => s.serialize_bool(true),
            Sourcemap::Inline => s.serialize_str("inline"),
            Sourcemap::Hidden => s.serialize_str("hidden"),
        }
    }
}

impl<'de> Deserialize<'de> for Sourcemap {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        match BoolOrString::deserialize(d)? {
            BoolOrString::Bool(true) => Ok(Sourcemap::File),
            BoolOrString::Bool(false) => Ok(Sourcemap::Off),
            BoolOrString::Str(s) if s == "inline" => Ok(Sourcemap::Inline),
            BoolOrString::Str(s) if s == "hidden" => Ok(Sourcemap::Hidden),
            BoolOrString::Str(s) => {
                Err(serde::de::Error::custom(format!("expected true, false, \"inline\" or \"hidden\", found {s:?}")))
            }
        }
    }
}

/// A boolean, or an object read as `T` (so its errors name the bad field).
fn bool_or_object<'de, D: serde::Deserializer<'de>, T: serde::de::DeserializeOwned>(
    d: D,
    what: &str,
) -> std::result::Result<std::result::Result<bool, T>, D::Error> {
    match serde_json::Value::deserialize(d)? {
        serde_json::Value::Bool(b) => Ok(Ok(b)),
        v @ serde_json::Value::Object(_) => {
            serde_json::from_value(v).map(Err).map_err(|e| serde::de::Error::custom(format!("{what}: {e}")))
        }
        other => Err(serde::de::Error::custom(format!("{what}: expected true, false or an object, found {other}"))),
    }
}

impl<'de> Deserialize<'de> for Minify {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        Ok(bool_or_object(d, "minify")?.map_or_else(Minify::Options, Minify::Bool))
    }
}

impl<'de> Deserialize<'de> for Treeshake {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        Ok(bool_or_object(d, "treeshake")?.map_or_else(Treeshake::Options, Treeshake::Bool))
    }
}

#[derive(Deserialize)]
#[serde(untagged)]
enum BoolOrString {
    Bool(bool),
    Str(String),
}

/// `build.legalComments`, as Rolldown 1.6.0 supports it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LegalComments {
    None,
    Inline,
}

impl<'de> Deserialize<'de> for LegalComments {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        match String::deserialize(d)?.as_str() {
            "none" => Ok(LegalComments::None),
            "inline" => Ok(LegalComments::Inline),
            "eof" => Err(serde::de::Error::custom(
                "legalComments \"eof\" is not supported by Rolldown 1.6.0; use \"none\" or \"inline\"",
            )),
            other => Err(serde::de::Error::custom(format!("expected \"none\" or \"inline\", found {other:?}"))),
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct ResolveConfig {
    /// Extra package.json `exports` conditions (added to `default`, `import` and the platform's).
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub conditions: Vec<String>,
    /// package.json fields tried in order, replacing the platform default.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub main_fields: Option<Vec<String>>,
    /// Import specifier → package specifier or project-relative path (`./…`).
    #[serde(skip_serializing_if = "BTreeMap::is_empty")]
    pub alias: BTreeMap<String, String>,
}

#[derive(Debug, Clone, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ChunkGroup {
    pub name: String,
    /// A regular expression matched against module ids (absolute paths).
    pub test: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub priority: Option<u32>,
}

/// `build.treeshake`: a boolean, or `{ "moduleSideEffects": false }`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(untagged)]
pub enum Treeshake {
    Bool(bool),
    Options(TreeshakeOptions),
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct TreeshakeOptions {
    /// `false`: a module whose exports are unused is dropped even if it has side effects.
    pub module_side_effects: bool,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase", deny_unknown_fields)]
pub struct Budget {
    pub max_bytes: Option<u64>,
    pub max_gzip_bytes: Option<u64>,
    /// JavaScript decoded before the app starts: the entry chunk and what it statically imports.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_entry_bytes: Option<u64>,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct WasmConfig {
    /// Lowercase import alias, e.g. `mesh` in `forge:wasm/mesh`.
    pub name: String,
    /// A package's Cargo.toml, relative to the Next.RS project root.
    pub manifest_path: String,
    #[serde(default)]
    pub features: Vec<String>,
    #[serde(default = "enabled")]
    pub default_features: bool,
}

fn enabled() -> bool {
    true
}

impl Config {
    /// Directories are relative paths inside the project. Build outputs are deleted and
    /// rewritten on every build, so they may not be the project itself or overlap sources.
    pub fn check_dirs(&self) -> Result<()> {
        let rel = |name: &str, v: &str| -> Result<PathBuf> {
            let p = Path::new(v);
            let inside =
                !p.is_absolute() && p.components().all(|c| matches!(c, Component::Normal(_) | Component::CurDir));
            let norm: PathBuf = p.components().filter(|c| matches!(c, Component::Normal(_))).collect();
            if !inside || norm.as_os_str().is_empty() {
                bail!(
                    "`{name}` must be a folder inside the project, like \"{}\" (got {v:?})",
                    name.trim_end_matches("Dir")
                );
            }
            Ok(norm)
        };
        let sources = [("appDir", rel("appDir", &self.app_dir)?), ("publicDir", rel("publicDir", &self.public_dir)?)];
        let outputs = [("outDir", rel("outDir", &self.out_dir)?), ("distDir", rel("distDir", &self.dist_dir)?)];
        let overlap = |a: &Path, b: &Path| a.starts_with(b) || b.starts_with(a);
        for (out_name, out) in &outputs {
            for (src_name, src) in &sources {
                if overlap(out, src) {
                    bail!(
                        "`{out_name}` ({}) overlaps `{src_name}` ({}): build output is deleted and rewritten",
                        out.display(),
                        src.display()
                    );
                }
            }
        }
        if overlap(&outputs[0].1, &outputs[1].1) {
            bail!("`outDir` and `distDir` must not overlap");
        }
        let mut names = BTreeSet::new();
        for wasm in &self.build.wasm {
            let name = &wasm.name;
            if name.is_empty()
                || name.len() > 64
                || !name.as_bytes()[0].is_ascii_lowercase()
                || !name.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'-'))
            {
                bail!("build.wasm name {name:?} must match [a-z][a-z0-9_-]* and contain at most 64 characters");
            }
            if !names.insert(name) {
                bail!("duplicate build.wasm name {name:?}");
            }
            let manifest = rel("build.wasm.manifestPath", &wasm.manifest_path)?;
            if wasm.manifest_path.contains('\\') || manifest.file_name().is_none_or(|f| f != "Cargo.toml") {
                bail!(
                    "build.wasm `{name}` manifestPath must name a Cargo.toml inside the project (use forward slashes)"
                );
            }
            if outputs.iter().any(|(_, out)| manifest.starts_with(out)) {
                bail!(
                    "build.wasm `{name}` manifestPath must not be inside outDir or distDir: build outputs are rewritten"
                );
            }
            for feature in &wasm.features {
                if feature.is_empty()
                    || feature.starts_with('-')
                    || !feature
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'/' | b'?' | b'+'))
                {
                    bail!(
                        "build.wasm `{name}` has invalid Cargo feature {feature:?}; specify one feature per array entry"
                    );
                }
            }
        }
        self.build.check()
    }
}

impl Config {
    /// `build.resolve.alias` targets may not point into build outputs (outDir holds Forge's
    /// generated runtime): they are rewritten on every build and are Forge's own.
    fn check_alias_targets(&self, root: &Path) -> Result<()> {
        use crate::build::analyze::{FOLD_PATH_CASE, path_is_under};
        let Some(resolve) = &self.build.resolve else { return Ok(()) };
        let normal = |p: &Path| -> PathBuf {
            let mut out = PathBuf::new();
            for c in p.components() {
                match c {
                    Component::ParentDir => {
                        out.pop();
                    }
                    Component::CurDir => {}
                    c => out.push(c),
                }
            }
            out
        };
        let outputs = [("outDir", normal(&root.join(&self.out_dir))), ("distDir", normal(&root.join(&self.dist_dir)))];
        for (from, to) in &resolve.alias {
            let lexical = normal(&root.join(to));
            // Through links too: the resolver follows them.
            let real = std::fs::canonicalize(&lexical).ok();
            for (name, dir) in &outputs {
                let real_dir = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.clone());
                if path_is_under(&lexical, dir, FOLD_PATH_CASE)
                    || real.as_deref().is_some_and(|r| path_is_under(r, &real_dir, FOLD_PATH_CASE))
                {
                    bail!(
                        "build.resolve.alias `{from}` points into {name} ({to}): build outputs and Forge's generated files cannot be aliased"
                    );
                }
            }
        }
        Ok(())
    }

    /// `build.banner` and `build.footer` become part of the client code, so the security policy
    /// applies to them as to app modules. Each is checked alone, or as one wrapper when it only
    /// parses together with the other.
    fn check_addons(&self) -> Result<()> {
        use crate::build::analyze::{Policy, analyze};
        let policy = Policy { allow_eval: self.security.allow_eval };
        let parts: Vec<(&str, &str)> = [("build.banner", &self.build.banner), ("build.footer", &self.build.footer)]
            .into_iter()
            .filter_map(|(n, t)| t.as_deref().map(|t| (n, t)))
            .collect();
        let alone: Vec<_> = parts.iter().map(|(n, t)| analyze(&format!("{n}.js"), t, policy)).collect();
        let analyses = if alone.iter().all(|a| a.is_ok()) {
            alone.into_iter().collect::<Result<Vec<_>>>()?
        } else {
            let joined = parts.iter().map(|(_, t)| *t).collect::<Vec<_>>().join("\n;\n");
            let joined = analyze("build.banner+footer.js", &joined, policy)
                .map_err(|e| anyhow::anyhow!("build.banner/build.footer is not valid JavaScript: {e}"))?;
            vec![joined]
        };
        let violations: Vec<String> = analyses.iter().flat_map(|a| &a.violations).map(|v| format!("  {v}")).collect();
        if !violations.is_empty() {
            bail!("security policy violations:\n{}", violations.join("\n"));
        }
        Ok(())
    }
}

impl BuildConfig {
    /// Target-independent checks of the Rolldown options.
    fn check(&self) -> Result<()> {
        if let Some(resolve) = &self.resolve {
            for (from, to) in &resolve.alias {
                if from.is_empty() || to.is_empty() {
                    bail!("build.resolve.alias entries need a non-empty specifier and target (got {from:?} → {to:?})");
                }
                if from.starts_with("forge:") {
                    bail!("build.resolve.alias cannot override `{from}`: forge:* modules are provided by Forge");
                }
            }
            if resolve.conditions.iter().chain(resolve.main_fields.iter().flatten()).any(|c| c.trim().is_empty()) {
                bail!("build.resolve conditions and mainFields must be non-empty strings");
            }
        }
        let mut names = BTreeSet::new();
        for group in &self.chunks {
            let name = &group.name;
            if name.is_empty() || !name.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-')) {
                bail!("build.chunks name {name:?} must match [A-Za-z0-9_-]+ (it becomes a file name)");
            }
            if !names.insert(name) {
                bail!("duplicate build.chunks name {name:?}");
            }
            rolldown_utils::js_regex::HybridRegex::new(&group.test)
                .map_err(|e| anyhow::anyhow!("build.chunks `{name}`: invalid test regex {:?}: {e}", group.test))?;
        }
        if self.external.iter().any(|e| e.trim().is_empty()) {
            bail!("build.external entries must be non-empty import specifiers");
        }
        if let Some(e) =
            self.external.iter().find(|e| e.starts_with("forge:") || crate::build::analyze::is_internal_specifier(e))
        {
            bail!("build.external cannot name `{e}`: forge:* modules and Forge's internal files are always bundled");
        }
        Ok(())
    }

    /// Options that only some targets can honour.
    pub fn check_target(&self, target: Target) -> Result<()> {
        if !self.external.is_empty() && target != Target::Server {
            bail!(
                "build.external is for the server target only: a {target} build runs in a browser, which cannot load bare imports"
            );
        }
        if target == Target::SingleHtml {
            if matches!(self.sourcemap, Some(Sourcemap::File | Sourcemap::Hidden)) {
                bail!(
                    "build.sourcemap {} cannot be used with single-html: the output is one file, so map files would be lost; use \"inline\" or false",
                    if self.sourcemap == Some(Sourcemap::File) { "true" } else { "\"hidden\"" }
                );
            }
            for (name, text) in [("banner", &self.banner), ("footer", &self.footer)] {
                if text.as_deref().is_some_and(|t| t.to_ascii_lowercase().contains("</script")) {
                    bail!(
                        "build.{name} contains \"</script\", which would end the inline script of a single-html build"
                    );
                }
            }
        }
        Ok(())
    }
}

/// `build.compress`: `true`, `false` or `"auto"`.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub enum Compress {
    #[default]
    Auto,
    On,
    Off,
}

impl Serialize for Compress {
    fn serialize<S: serde::Serializer>(&self, s: S) -> std::result::Result<S::Ok, S::Error> {
        match self {
            Compress::Auto => s.serialize_str("auto"),
            Compress::On => s.serialize_bool(true),
            Compress::Off => s.serialize_bool(false),
        }
    }
}

impl<'de> Deserialize<'de> for Compress {
    fn deserialize<D: serde::Deserializer<'de>>(d: D) -> std::result::Result<Self, D::Error> {
        #[derive(Deserialize)]
        #[serde(untagged)]
        enum Raw {
            Bool(bool),
            Str(String),
        }
        match Raw::deserialize(d)? {
            Raw::Bool(true) => Ok(Compress::On),
            Raw::Bool(false) => Ok(Compress::Off),
            Raw::Str(s) if s == "auto" => Ok(Compress::Auto),
            Raw::Str(s) => Err(serde::de::Error::custom(format!("expected true, false or \"auto\", found {s:?}"))),
        }
    }
}

/// A resolved project: root directory + config + the knobs a single build needs.
#[derive(Debug, Clone)]
pub struct Project {
    pub root: PathBuf,
    pub config: Config,
    pub target: Target,
    pub mode: Mode,
}

impl Project {
    pub fn load(root: impl AsRef<Path>, target: Target, mode: Mode) -> Result<Self> {
        let root = root.as_ref();
        let root = root.canonicalize().with_context(|| format!("project root `{}` not found", root.display()))?;
        let path = root.join(CONFIG_FILE);
        let config = match std::fs::read_to_string(&path) {
            Ok(text) => serde_json::from_str(&text).with_context(|| format!("invalid {}", path.display()))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Config::default(),
            Err(e) => return Err(e).with_context(|| format!("reading {}", path.display())),
        };
        config.check_dirs().with_context(|| format!("invalid {}", path.display()))?;
        config.build.check_target(target).with_context(|| format!("invalid {}", path.display()))?;
        config.check_alias_targets(&root).with_context(|| format!("invalid {}", path.display()))?;
        config.check_addons().with_context(|| format!("invalid {}", path.display()))?;
        config.server.check().with_context(|| format!("invalid {}", path.display()))?;
        Ok(Self { root, config, target, mode })
    }

    pub fn app_dir(&self) -> PathBuf {
        self.root.join(&self.config.app_dir)
    }
    pub fn public_dir(&self) -> PathBuf {
        self.root.join(&self.config.public_dir)
    }
    pub fn out_dir(&self) -> PathBuf {
        self.root.join(&self.config.out_dir)
    }
    pub fn dist_dir(&self) -> PathBuf {
        self.root.join(&self.config.dist_dir)
    }
    pub fn generated_dir(&self) -> PathBuf {
        self.out_dir().join("generated")
    }
    /// The variables listed in `server.env`, from the process environment or else `.env`.
    pub fn server_env(&self) -> std::collections::HashMap<String, String> {
        let file = std::fs::read_to_string(self.root.join(".env")).map(|t| parse_dotenv(&t)).unwrap_or_default();
        self.config
            .server
            .env
            .iter()
            .filter_map(|k| std::env::var(k).ok().or_else(|| file.get(k).cloned()).map(|v| (k.clone(), v)))
            .collect()
    }

    /// The minifier setting for client code: unset is on in production builds.
    pub fn minify(&self) -> Minify {
        self.config.build.minify.unwrap_or(Minify::Bool(!self.mode.is_dev()))
    }
    /// Client source maps. Unset: map files in dev builds of the server target.
    pub fn sourcemap(&self) -> Sourcemap {
        match self.config.build.sourcemap {
            Some(s) => s,
            None if self.mode.is_dev() && self.target == Target::Server => Sourcemap::File,
            None => Sourcemap::Off,
        }
    }
}

/// `KEY=value` lines; `#` comments, optional `export `, optional matching quotes.
pub fn parse_dotenv(text: &str) -> std::collections::HashMap<String, String> {
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            if line.is_empty() || line.starts_with('#') {
                return None;
            }
            let (k, v) = line.strip_prefix("export ").unwrap_or(line).split_once('=')?;
            let v = v.trim();
            let v = match (v.chars().next(), v.chars().last()) {
                (Some(q @ ('"' | '\'')), Some(e)) if q == e && v.len() >= 2 => &v[1..v.len() - 1],
                _ => v.split(" #").next().unwrap_or(v).trim(),
            };
            Some((k.trim().to_string(), v.to_string()))
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn defaults_and_partial_override() {
        let c: Config = serde_json::from_str(r#"{"server":{"port":8080,"allowFetch":["*"]}}"#).unwrap();
        assert_eq!(c.server.port, 8080);
        assert_eq!(c.server.host, "127.0.0.1");
        assert_eq!(c.app_dir, "app");
        assert!(!c.security.allow_eval);
    }

    #[test]
    fn unknown_keys_are_rejected() {
        assert!(serde_json::from_str::<Config>(r#"{"sever":{}}"#).is_err());
    }

    #[test]
    fn wasm_configuration_has_explicit_bounded_names_and_inputs() {
        let check = |wasm: serde_json::Value| -> Result<()> {
            let c: Config = serde_json::from_value(serde_json::json!({"build": {"wasm": wasm}}))?;
            c.check_dirs()
        };
        assert!(check(serde_json::json!([{"name":"mesh","manifestPath":"rust/mesh/Cargo.toml"}])).is_ok());
        assert!(check(serde_json::json!([{"name":"mesh-2","manifestPath":"Cargo.toml","features":["noise","dep/fast"],"defaultFeatures":false}])).is_ok());
        for name in ["", "../mesh", "mesh/other", "Mesh", "two words", "-flag"] {
            assert!(check(serde_json::json!([{"name":name,"manifestPath":"Cargo.toml"}])).is_err(), "{name:?}");
        }
        assert!(check(serde_json::json!([{"name":"x".repeat(65),"manifestPath":"Cargo.toml"}])).is_err());
        for path in [
            "",
            "../Cargo.toml",
            "/tmp/Cargo.toml",
            "rust/../Cargo.toml",
            "rust/mesh.toml",
            ".forge/Cargo.toml",
            "dist/crate/Cargo.toml",
            "rust\\Cargo.toml",
        ] {
            assert!(check(serde_json::json!([{"name":"mesh","manifestPath":path}])).is_err(), "{path:?}");
        }
        for feature in ["", "a,b", "a b", "--release", "x\n--offline"] {
            assert!(
                check(serde_json::json!([{"name":"mesh","manifestPath":"Cargo.toml","features":[feature]}])).is_err(),
                "{feature:?}"
            );
        }
        assert!(
            check(serde_json::json!([
                {"name":"mesh","manifestPath":"a/Cargo.toml"},
                {"name":"mesh","manifestPath":"b/Cargo.toml"}
            ]))
            .is_err()
        );
        assert!(check(serde_json::json!([{"name":"mesh","manifestPath":"Cargo.toml","manfiestPath":"typo"}])).is_err());
        assert!(check(serde_json::json!([{"name":"mesh"}])).is_err());
    }

    #[test]
    fn csp_accepts_bool_or_string() {
        let c: Config = serde_json::from_str(r#"{"security":{"csp":false}}"#).unwrap();
        assert!(matches!(c.security.csp, Some(Csp::Enabled(false))));
        let c: Config = serde_json::from_str(r#"{"security":{"csp":"default-src 'none'"}}"#).unwrap();
        assert!(matches!(c.security.csp, Some(Csp::Custom(_))));
    }

    #[test]
    fn directories_stay_inside_the_project() {
        let with = |field: &str, value: &str| {
            let c: Config =
                serde_json::from_str(&format!(r#"{{"{field}":{}}}"#, serde_json::to_string(value).unwrap())).unwrap();
            c.check_dirs()
        };
        assert!(Config::default().check_dirs().is_ok());
        assert!(with("distDir", "build/site").is_ok() && with("distDir", "./out").is_ok());
        for bad in ["/", "/tmp/x", "..", "../elsewhere", "dist/../..", ".", "", "app", "app/dist", ".forge/dist"] {
            assert!(with("distDir", bad).is_err(), "distDir {bad:?}");
        }
        assert!(
            with("outDir", "/var/lib").is_err()
                && with("outDir", "public").is_err()
                && with("appDir", "../src").is_err()
        );
        assert!(with("publicDir", ".").is_err(), "the whole project must not be public");
    }

    #[test]
    fn compress_accepts_bool_or_auto() {
        let parse = |j: &str| serde_json::from_str::<Config>(&format!(r#"{{"build":{{"compress":{j}}}}}"#));
        assert_eq!(Config::default().build.compress, Compress::Auto);
        assert_eq!(parse("true").unwrap().build.compress, Compress::On);
        assert_eq!(parse("false").unwrap().build.compress, Compress::Off);
        assert_eq!(parse(r#""auto""#).unwrap().build.compress, Compress::Auto);
        assert!(parse(r#""yes""#).unwrap_err().to_string().contains("expected true, false or \"auto\""));
    }

    #[test]
    fn rolldown_options_parse_validate_and_keep_the_default_serialization() {
        // The build id hashes the serialized config: unset options must not change it.
        assert_eq!(
            serde_json::to_string(&BuildConfig::default()).unwrap(),
            r#"{"minify":null,"sourcemap":null,"compress":"auto","define":{},"wasm":[]}"#
        );
        let parse = |j: &str| serde_json::from_str::<Config>(&format!(r#"{{"build":{j}}}"#));
        let b = parse(r#"{"minify":{"mangle":false},"sourcemap":"inline","legalComments":"none","treeshake":{"moduleSideEffects":false}}"#)
            .unwrap()
            .build;
        assert_eq!(b.minify, Some(Minify::Options(MinifyOptions { mangle: false, ..Default::default() })));
        assert_eq!(b.sourcemap, Some(Sourcemap::Inline));
        assert_eq!(b.legal_comments, Some(LegalComments::None));
        assert_eq!(b.treeshake, Some(Treeshake::Options(TreeshakeOptions { module_side_effects: false })));
        assert_eq!(parse(r#"{"minify":true,"sourcemap":false}"#).unwrap().build.sourcemap, Some(Sourcemap::Off));
        let json = serde_json::to_string(&parse(r#"{"sourcemap":"hidden","minify":false}"#).unwrap().build).unwrap();
        assert!(json.starts_with(r#"{"minify":false,"sourcemap":"hidden""#), "{json}");
        for bad in [
            r#"{"legalComments":"eof"}"#,
            r#"{"sourcemap":"file"}"#,
            r#"{"minify":{"mangel":true}}"#,
            r#"{"treeshake":"no"}"#,
            r#"{"chunks":[{"name":"v"}]}"#,
            r#"{"resolve":{"condition":["x"]}}"#,
        ] {
            assert!(parse(bad).is_err(), "{bad}");
        }
        let checked = |j: &str| parse(j).unwrap().check_dirs();
        assert!(checked(r#"{"resolve":{"alias":{"forge:ui":"x"}}}"#).is_err());
        assert!(checked(r#"{"chunks":[{"name":"v","test":"("}]}"#).is_err());
        assert!(checked(r#"{"chunks":[{"name":"v","test":"a"},{"name":"v","test":"b"}]}"#).is_err());
        assert!(
            checked(
                r#"{"chunks":[{"name":"vendor","test":"[\\/]node_modules[\\/]"}],"resolve":{"alias":{"@x":"./x"}}}"#
            )
            .is_ok()
        );
        let target = |j: &str, t: Target| parse(j).unwrap().build.check_target(t);
        assert!(target(r#"{"external":["x"]}"#, Target::Server).is_ok());
        assert!(target(r#"{"external":["x"]}"#, Target::Static).is_err());
        assert!(target(r#"{"sourcemap":true}"#, Target::SingleHtml).is_err());
        assert!(target(r#"{"sourcemap":"inline"}"#, Target::SingleHtml).is_ok());
        assert!(target(r#"{"footer":"</Script>"}"#, Target::SingleHtml).is_err());
        assert!(target(r#"{"footer":"</Script>"}"#, Target::Server).is_ok());
    }

    #[test]
    fn runtime_options_default_to_todays_behaviour_and_serialization() {
        let d = ServerConfig::default();
        assert!(d.request_scope && d.capabilities.is_none() && d.provide.is_none());
        assert_eq!(d.stack_limit_kb, 8192);
        // The build id hashes the serialized config: unset options must not change it.
        let json = serde_json::to_string(&d).unwrap();
        for key in ["requestScope", "capabilities", "stackLimitKb", "provide"] {
            assert!(!json.contains(key), "{key} in {json}");
        }
        let parse = |j: &str| serde_json::from_str::<Config>(&format!(r#"{{"server":{j}}}"#));
        let c = parse(
            r#"{"requestScope":false,"capabilities":["fetch","timers"],"stackLimitKb":512,
                "provide":{"fetch":{"https://a.test/":"f/a.json","https://b.test/":{"status":503},"https://c.test/":{"error":"reset"}}}}"#,
        )
        .unwrap();
        assert!(c.server.check().is_ok());
        assert_eq!(c.server.capabilities, Some(vec![Capability::Fetch, Capability::Timers]));
        let checked = |j: &str| parse(j).unwrap().server.check();
        for bad in [
            r#"{"stackLimitKb":32}"#,
            r#"{"stackLimitKb":100000}"#,
            r#"{"provide":{"fetch":{"a.test/":"f.json"}}}"#,
            r#"{"provide":{"fetch":{"https://a.test/":"/etc/passwd"}}}"#,
            r#"{"provide":{"fetch":{"https://a.test/":"../up.json"}}}"#,
            r#"{"provide":{"fetch":{"https://a.test/":{"status":700}}}}"#,
            r#"{"provide":{"fetch":{"https://a.test/":{"status":503,"error":"reset"}}}}"#,
            r#"{"provide":{"fetch":{"https://a.test/":{}}}}"#,
        ] {
            assert!(checked(bad).is_err(), "{bad}");
        }
        assert!(parse(r#"{"capabilities":["net"]}"#).is_err());
        assert!(parse(r#"{"provide":{"fetch":{"https://a.test/":{"error":"timeout"}}}}"#).is_err());
    }

    #[test]
    fn external_cannot_name_forge_internals() {
        let check = |j: &str| serde_json::from_str::<Config>(&format!(r#"{{"build":{j}}}"#)).unwrap().check_dirs();
        for bad in [
            r#"["forge:data"]"#,
            r#"["forge:internal/server"]"#,
            r#"["ext:forge_runtime"]"#,
            r#"["../.forge/generated/x.js"]"#,
        ] {
            let err = check(&format!(r#"{{"external":{bad}}}"#)).unwrap_err().to_string();
            assert!(err.contains("build.external"), "{bad}: {err}");
        }
        assert!(check(r#"{"external":["host-provided-module"]}"#).is_ok());
    }

    #[test]
    fn dotenv() {
        let env = parse_dotenv("# c\nA=1\nexport B=\"two words\"\nC='x' \nD=y # note\nbad line\n");
        assert_eq!(env["A"], "1");
        assert_eq!(env["B"], "two words");
        assert_eq!(env["C"], "x");
        assert_eq!(env["D"], "y");
        assert_eq!(env.len(), 4);
    }

    #[test]
    fn target_parsing() {
        assert_eq!("single-html".parse::<Target>().unwrap(), Target::SingleHtml);
        assert!("nope".parse::<Target>().is_err());
    }
}
