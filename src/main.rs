// The async command tree (main -> run -> build -> Rolldown, behind catch_unwind) is deeper than
// rustc's default query depth when built without incremental compilation (release, CI).
#![recursion_limit = "256"]

use std::{net::SocketAddr, path::PathBuf};

use anyhow::{Context, Result};
use clap::{Parser, Subcommand};
use nextrs::{
    build::{self, manifest::RouteEntry},
    config::{Mode, Project, Target},
    routes::RouteKind,
    scaffold,
    server::{self, App, Server},
};

#[cfg(feature = "mimalloc")]
#[global_allocator]
static GLOBAL: mimalloc::MiMalloc = mimalloc::MiMalloc;

#[derive(Parser)]
#[command(
    name = "forge",
    version,
    about = "Next.RS: Rust-native React framework (SSR server, static site, or one HTML file)"
)]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand)]
enum Command {
    /// Create a new project.
    New {
        dir: PathBuf,
        /// Project template. Use pocket for a single-file JSON catalog, or native for a desktop app.
        #[arg(long, short, default_value = "react", value_parser = clap::builder::PossibleValuesParser::new(scaffold::TEMPLATES.iter().map(|entry| entry.0)))]
        template: String,
    },
    /// Development server with rebuild-on-save and live reload.
    Dev {
        #[arg(default_value = ".")]
        root: PathBuf,
        #[arg(long, short)]
        port: Option<u16>,
        #[arg(long)]
        host: Option<String>,
        /// Also serve phones and tablets on this network: listens on every interface and prints
        /// the address as a QR code. Anyone on the network can open it.
        #[arg(long, conflicts_with = "host")]
        lan: bool,
        /// server (SSR, default) | single-html (serve the real single file, rebuilt on save)
        #[arg(long, short, default_value = "server")]
        target: Target,
    },
    /// Production build.
    Build {
        #[arg(default_value = ".")]
        root: PathBuf,
        /// server | static | single-html
        #[arg(long, short, default_value = "server")]
        target: Target,
        /// Development build (no minification, sourcemaps).
        #[arg(long)]
        dev: bool,
        /// single-html: fail on any runtime URL not in build.offlineAllow, and add a strict CSP.
        #[arg(long)]
        offline: bool,
    },
    /// Report what a single HTML file contains: section sizes, inlined payloads and duplicates,
    /// workers, WASM, runtime URLs, and whether it runs fully offline.
    Inspect {
        file: PathBuf,
        /// Print JSON instead of a table.
        #[arg(long)]
        json: bool,
        /// URL prefix to class as `allowed` instead of `runtime` (repeatable). For
        /// `<project>/dist/index.html`, the project's `build.offlineAllow` is applied too.
        #[arg(long = "allow", value_name = "PREFIX")]
        allow: Vec<String>,
    },
    /// Serve a `server` build from .forge/.
    Start {
        #[arg(default_value = ".")]
        root: PathBuf,
        #[arg(long, short)]
        port: Option<u16>,
        #[arg(long)]
        host: Option<String>,
        /// Also serve phones and tablets on this network: listens on every interface and prints
        /// the address as a QR code. Anyone on the network can open it.
        #[arg(long, conflicts_with = "host")]
        lan: bool,
    },
    /// Validate routes, compile configured Rust/WASM and scan both bundles without deployable output.
    Check {
        #[arg(default_value = ".")]
        root: PathBuf,
    },
    /// Run a TypeScript or JavaScript file in the embedded engine (the same sandbox as server
    /// code: `fetch` reaches only `server.allowFetch` hosts). A default-exported function is
    /// called and its result printed.
    Run {
        file: PathBuf,
        /// Project directory, for forge.config.json and node_modules (default: the file's folder).
        #[arg(long)]
        root: Option<PathBuf>,
    },
    /// Run `*.test.*` and `*.spec.*` files with the built-in `forge:test` API.
    Test {
        /// `[dir] [filter]`: the project directory (default: the current one), then text
        /// that a test file's path must contain. `forge test loader` filters in the
        /// current project.
        #[arg(num_args = 0..=2)]
        args: Vec<String>,
    },
    /// Model Context Protocol server for coding agents: built-in docs, forge:ui lookup,
    /// and tools to create, check, build and pack projects. Speaks stdio by default.
    Mcp {
        /// Serve Streamable HTTP on this port (POST /mcp) instead of stdio, for clients
        /// that connect over the network such as n8n's MCP Client node.
        #[arg(long)]
        http: Option<u16>,
        /// Interface for --http.
        #[arg(long, default_value = "127.0.0.1")]
        host: String,
    },
    /// Search the documentation built into this binary, or print one document.
    Docs {
        /// Words to search for. Without a query, lists the documents.
        query: Vec<String>,
        /// Read one built-in document. Run `forge docs` for the list.
        #[arg(long)]
        read: Option<String>,
        /// Show only the document's headings.
        #[arg(long, requires = "read", conflicts_with = "section")]
        outline: bool,
        /// Print one heading and its text.
        #[arg(long, requires = "read")]
        section: Option<String>,
    },
    /// Find a `forge:ui` look (theme preset) from a description, or list them all.
    Themes {
        /// Words describing the look: "frosted glass", "dense admin", "retro console".
        query: Vec<String>,
    },
    /// One offline HTML file from an HTML page or a component file (`App.tsx`): CDN scripts
    /// and imports come from npm (verified), everything else is downloaded, and all of it is
    /// inlined and compressed.
    #[cfg(feature = "pack")]
    Pack {
        /// An `.html` page, or a `.jsx` / `.tsx` / `.js` / `.ts` component or script.
        input: PathBuf,
        /// Output file (default: `<name>.packed.html` for pages, `<name>.html` for components).
        #[arg(long, short)]
        output: Option<PathBuf>,
        /// Components: page title (default: from the file name).
        #[arg(long)]
        title: Option<String>,
        /// Components: add Tailwind's browser build (default: when the markup uses Tailwind classes).
        #[arg(long, conflicts_with = "no_tailwind")]
        tailwind: bool,
        /// Components: never add Tailwind.
        #[arg(long)]
        no_tailwind: bool,
        /// auto | on | off: compress large scripts and styles.
        #[arg(long, default_value = "auto")]
        compress: String,
        /// Keep bundled module code unminified.
        #[arg(long)]
        no_minify: bool,
        /// Use only the package and download caches.
        #[arg(long)]
        offline: bool,
        /// npm registry (default: $FORGE_NPM_REGISTRY, $npm_config_registry, or registry.npmjs.org).
        #[arg(long)]
        registry: Option<String>,
        /// Allow fetching from localhost and private networks (off by default: a packed page
        /// must not embed internal services or cloud metadata).
        #[arg(long)]
        allow_private_network: bool,
        /// Repack on every change and serve the result with live reload.
        #[arg(long, short)]
        watch: bool,
        /// Port for --watch (default 3000).
        #[arg(long, short)]
        port: Option<u16>,
        /// With --watch: also serve phones and tablets on this network: listens on every interface and prints
        /// the address as a QR code. Anyone on the network can open it.
        #[arg(long, requires = "watch")]
        lan: bool,
    },
    /// What this machine needs per feature (node, wasm target, Playwright, Tauri...), each with
    /// the exact fix; inside a project, also checks forge.config.json against --target. Exits 0.
    Doctor {
        #[arg(long)]
        json: bool,
        /// Check one feature only.
        #[arg(long, value_parser = clap::builder::PossibleValuesParser::new(nextrs::doctor::FEATURES))]
        feature: Option<String>,
        /// Target to check the current project's config against.
        #[arg(long, short, default_value = "server")]
        target: Target,
    },
    /// Opt-in tooling for proving the remaining_budget contract with Anthropic Rattle (unaudited
    /// research software). Proofs need an isolated x86-64 Linux runner; see `forge docs --read rattle`.
    Rattle {
        #[command(subcommand)]
        command: RattleCommand,
    },
    /// Opt-in Linux guest (unkernel, aarch64) for a project's page: check the machine, list what
    /// can boot, and lock the embedded BusyBox base. Never downloads a kernel or an image.
    Linux {
        #[command(subcommand)]
        command: LinuxCommand,
    },
}

#[derive(Subcommand)]
enum LinuxCommand {
    /// Node with standard JSPI (24.20+) for Node boots, unkernel in node_modules, the lock, and
    /// the browsers upstream names. Always exits 0.
    Doctor {
        #[arg(default_value = ".")]
        root: PathBuf,
        #[arg(long)]
        json: bool,
        /// The node binary to check (default: `node` on PATH).
        #[arg(long)]
        node: Option<PathBuf>,
    },
    /// Distros: family, arch, size, sha256, whether present here, licence and modes
    /// (embedded / local-image).
    List {
        #[arg(default_value = ".")]
        root: PathBuf,
        #[arg(long)]
        json: bool,
    },
    /// Write linux.lock.json for the base system in node_modules/unkernel (idempotent).
    Add {
        /// busybox (alpine and debian need a local image picked in the page)
        distro: String,
        #[arg(default_value = ".")]
        root: PathBuf,
        /// Embed the kernel bundle in the single HTML.
        #[arg(long)]
        embed: bool,
    },
}

fn linux(command: LinuxCommand) -> Result<()> {
    use nextrs::linux;
    match command {
        LinuxCommand::Doctor { root, json, node } => {
            let report = linux::doctor(&root, node.as_deref());
            if json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else {
                print!("{}", report.human());
            }
        }
        LinuxCommand::List { root, json } => {
            let list = linux::list(&root)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&list)?);
            } else {
                print!("{}", list.human());
            }
        }
        LinuxCommand::Add { distro, root, embed } => match linux::add(&root, &distro, embed)? {
            linux::Added::Wrote(path, text) => println!("{text}  wrote   {}", path.display()),
            linux::Added::Unchanged(path, text) => println!("{text}  unchanged {}", path.display()),
        },
    }
    Ok(())
}

#[derive(Subcommand)]
enum RattleCommand {
    /// Check whether this host can run proofs (arch, AVX2, bazel, toolchain, memory). Always exits 0.
    Doctor {
        #[arg(long)]
        json: bool,
        /// Pinned Rattle toolchain (default: $RATTLE_TOOLCHAIN).
        #[arg(long)]
        toolchain: Option<PathBuf>,
    },
    /// Scaffold a separate Bazel module for remaining_budget. Never overwrites; executes nothing.
    Init {
        #[arg(default_value = ".")]
        dir: PathBuf,
        #[arg(long)]
        toolchain: Option<PathBuf>,
    },
    /// Run `bazel build //:remaining_budget` when doctor is satisfied; otherwise print NOT RUN
    /// and exit 3.
    Check {
        #[arg(default_value = ".")]
        dir: PathBuf,
        #[arg(long)]
        toolchain: Option<PathBuf>,
        /// Seconds before the build is killed.
        #[arg(long, default_value_t = 3600)]
        timeout: u64,
    },
    /// Validate proofs/verdict.json against the current inputs (stale/untrusted). Exits 0 only
    /// for an effective pass.
    Report {
        #[arg(default_value = ".")]
        dir: PathBuf,
        #[arg(long)]
        json: bool,
    },
}

fn rattle(command: RattleCommand) -> Result<i32> {
    use nextrs::rattle::{self, CheckOutcome, RunStatus};
    match command {
        RattleCommand::Doctor { json, toolchain } => {
            let doctor = rattle::doctor(toolchain.as_deref());
            if json {
                println!("{}", serde_json::to_string_pretty(&doctor)?);
            } else {
                print!("{}", doctor.human());
            }
            Ok(0)
        }
        RattleCommand::Init { dir, toolchain } => {
            let report = rattle::init(&dir, toolchain.as_deref())?;
            for p in &report.written {
                println!("  wrote   {}", p.display());
            }
            for p in &report.skipped {
                println!("  same    {}", p.display());
            }
            println!(
                "Templates are not checked against upstream rattle {}; edit them from the upstream guide, then run `forge rattle check {}` on a runner.",
                rattle::REV,
                dir.display()
            );
            Ok(0)
        }
        RattleCommand::Check { dir, toolchain, timeout } => {
            let doctor = rattle::doctor(toolchain.as_deref());
            let runner = rattle::Bazel {
                program: doctor.bazel.clone().unwrap_or_else(|| "bazel".into()),
                toolchain: doctor.toolchain.clone().unwrap_or_default(),
                timeout: std::time::Duration::from_secs(timeout),
            };
            let outcome = rattle::check(&dir, &doctor, &runner)?;
            match &outcome {
                CheckOutcome::NotRun { reasons, commands } => {
                    println!("NOT RUN: {}", reasons.join("; "));
                    println!("Nothing was proved. Reproduce on an isolated x86-64 Linux runner with AVX2:");
                    for c in commands {
                        println!("  $ {c}");
                    }
                }
                CheckOutcome::Ran { status, log, report } => {
                    match status {
                        RunStatus::Success => {}
                        RunStatus::Failed(code) => println!("bazel build failed (exit {code:?})"),
                        RunStatus::TimedOut => println!("bazel build timed out after {timeout} s"),
                    }
                    println!("log: {}", log.display());
                    if let Some(r) = report {
                        print!("{}", r.human());
                    }
                }
            }
            Ok(outcome.exit_code())
        }
        RattleCommand::Report { dir, json } => {
            let report = rattle::report(&dir)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else {
                print!("{}", report.human());
            }
            Ok(if report.verdict == rattle::Verdict::Pass { 0 } else { 1 })
        }
    }
}

fn addr(project: &Project, host: Option<String>, port: Option<u16>) -> Result<SocketAddr> {
    let host = host.unwrap_or_else(|| project.config.server.host.clone());
    let port = port.or_else(|| std::env::var("PORT").ok()?.parse().ok()).unwrap_or(project.config.server.port);
    format!("{host}:{port}")
        .parse()
        .or_else(|_| format!("[{host}]:{port}").parse())
        .with_context(|| format!("invalid address {host}:{port}"))
}

/// `--lan` is `--host 0.0.0.0` plus the QR code.
fn every_interface(lan: bool) -> Option<String> {
    lan.then(|| "0.0.0.0".to_string())
}

fn print_routes(routes: &[RouteEntry], not_found: Option<&RouteEntry>) {
    for r in routes.iter().chain(not_found) {
        let pattern = if r.pattern.is_empty() { "(not found)" } else { &r.pattern };
        let mut tags = Vec::new();
        match r.kind {
            RouteKind::Api => tags.push("api".to_string()),
            RouteKind::Page => {
                tags.push(r.render.map(|k| k.as_str()).unwrap_or("react").to_string());
                tags.push(if r.ssr { "ssr" } else { "client-only" }.into());
                if r.loader {
                    tags.push("loader".into());
                }
                if let Some(s) = r.revalidate {
                    tags.push(format!("revalidate {s}s"));
                }
            }
        }
        println!("  {pattern:<32} {:<28} {}", tags.join(" · "), r.file);
    }
}

fn human(bytes: u64) -> String {
    match bytes {
        b if b >= 1 << 20 => format!("{:.1} MB", b as f64 / 1048576.0),
        b if b >= 1 << 10 => format!("{:.1} kB", b as f64 / 1024.0),
        b => format!("{b} B"),
    }
}

#[tokio::main]
async fn main() {
    if let Err(e) = run(Cli::parse()).await {
        eprintln!("error: {e:#}");
        std::process::exit(1);
    }
}

async fn run(cli: Cli) -> Result<()> {
    match cli.command {
        Command::Linux { command } => linux(command)?,
        Command::Rattle { command } => {
            let code = rattle(command)?;
            if code != 0 {
                std::process::exit(code);
            }
        }
        Command::Doctor { json, feature, target } => {
            let report = nextrs::doctor::run(&std::env::current_dir()?, feature.as_deref(), target);
            if json {
                println!("{}", serde_json::to_string_pretty(&report)?);
            } else {
                print!("{}", report.human());
            }
        }
        Command::New { dir, template } => {
            scaffold::create(&dir, &template)?;
            println!("Created {} ({template}). Run in the new directory:\n", dir.display());
            for command in scaffold::next_commands(&template) {
                println!("  {command}");
            }
        }
        Command::Dev { root, port, host, lan, target } => {
            let host = every_interface(lan).or(host);
            let project = Project::load(&root, Target::Server, Mode::Dev)?;
            match target {
                Target::SingleHtml => {
                    server::single::run_project(project.root.clone(), addr(&project, host, port)?, lan).await?
                }
                Target::Server => server::dev::run(project.root.clone(), addr(&project, host, port)?, lan).await?,
                other => anyhow::bail!("forge dev serves the server or single-html target, not {}", other.as_str()),
            }
        }
        Command::Build { root, target, dev, offline } => {
            let mut project = Project::load(&root, target, if dev { Mode::Dev } else { Mode::Prod })?;
            if offline {
                if target != Target::SingleHtml {
                    anyhow::bail!("--offline needs --target single-html");
                }
                project.config.build.offline = true;
            }
            let result = build::build(&project).await?;
            for w in &result.warnings {
                eprintln!("warn: {w}");
            }
            println!("Routes:");
            print_routes(&result.manifest.routes, result.manifest.not_found.as_ref());
            let s = &result.stats;
            println!(
                "\nClient JS {} ({} gzip) · CSS {} · assets {}",
                human(s.client_bytes as u64),
                human(s.client_gzip as u64),
                human(s.css_bytes as u64),
                human(s.asset_bytes as u64)
            );
            if !result.artifacts.is_empty() {
                let total: u64 = result.artifacts.iter().map(|(_, n)| n).sum();
                if target == Target::SingleHtml {
                    println!("→ {} ({})", result.artifacts[0].0.display(), human(total));
                } else {
                    println!(
                        "→ {} files, {} in {}",
                        result.artifacts.len(),
                        human(total),
                        project.dist_dir().display()
                    );
                }
            } else {
                println!("→ {}", project.out_dir().display());
            }
            if let Some(report) = &result.report {
                let path = project.out_dir().join("build-report.json");
                let runtime = report.inspection.runtime_urls();
                println!(
                    "Report: {} · {} · {} runtime URL{}",
                    path.strip_prefix(&project.root).unwrap_or(&path).display(),
                    report.inspection.classification,
                    runtime,
                    if runtime == 1 { "" } else { "s" }
                );
            }
            println!("Built in {} ms", result.elapsed.as_millis());
        }
        Command::Inspect { file, json, mut allow } => {
            let html = std::fs::read_to_string(&file).with_context(|| format!("reading {}", file.display()))?;
            if let Some((config, prefixes)) = build::inspect::project_offline_allow(&file)? {
                // stderr, so `--json` output stays parseable.
                eprintln!("Using build.offlineAllow from {} ({} prefixes)", config.display(), prefixes.len());
                allow.extend(prefixes);
            }
            let inspection = build::inspect::inspect_html_with(&html, &allow)?;
            if json {
                println!("{}", serde_json::to_string_pretty(&inspection)?);
            } else {
                println!("{}", inspection.human());
            }
        }
        Command::Start { root, port, host, lan } => {
            let host = every_interface(lan).or(host);
            let project = Project::load(&root, Target::Server, Mode::Prod)?;
            let addr = addr(&project, host, port)?;
            let app = App::load(project).await?;
            let workers = app.pool.len();
            let server = Server::new(false);
            server.set_app(app);
            println!("{} ({workers} JS workers)", server::lan::banner("forge start", addr, lan));
            server.serve(addr).await?;
        }
        #[cfg(feature = "pack")]
        Command::Pack {
            input,
            output,
            title,
            tailwind,
            no_tailwind,
            compress,
            no_minify,
            offline,
            registry,
            allow_private_network,
            watch,
            port,
            lan,
        } => {
            let compress = match compress.as_str() {
                "auto" => nextrs::config::Compress::Auto,
                "on" | "true" => nextrs::config::Compress::On,
                "off" | "false" => nextrs::config::Compress::Off,
                other => anyhow::bail!("--compress takes auto, on or off (got `{other}`)"),
            };
            let tailwind = if tailwind {
                Some(true)
            } else if no_tailwind {
                Some(false)
            } else {
                None
            };
            let mut options = nextrs::pack::Options {
                compress,
                minify: !no_minify,
                offline,
                tailwind,
                title,
                allow_private_network,
                ..Default::default()
            };
            if let Some(r) = registry {
                options.registry = r;
            }
            if watch {
                let port = port.or_else(|| std::env::var("PORT").ok()?.parse().ok()).unwrap_or(3000);
                let ip = if lan { [0, 0, 0, 0] } else { [127, 0, 0, 1] };
                return nextrs::pack::watch(input, output, options, SocketAddr::from((ip, port)), lan).await;
            }
            let started = std::time::Instant::now();
            let s = nextrs::pack::run(&input, output.as_deref(), options).await?;
            for (what, from) in &s.sources {
                println!("  {from:<12} {what}");
            }
            for p in &s.packages {
                println!("  installed    {p}");
            }
            for n in &s.notes {
                println!("  note: {n}");
            }
            for w in &s.warnings {
                eprintln!("warn: {w}");
            }
            println!(
                "→ {} ({}, from a {} page) in {} ms",
                s.output.display(),
                human(s.bytes as u64),
                human(s.input_bytes as u64),
                started.elapsed().as_millis()
            );
        }
        Command::Run { file, root } => {
            let dir = root.unwrap_or_else(|| {
                file.parent().filter(|p| !p.as_os_str().is_empty()).map_or_else(|| ".".into(), PathBuf::from)
            });
            let project = Project::load(&dir, Target::Server, Mode::Prod)?;
            if let Some(output) = build::script::run(&project, &file).await? {
                println!("{output}");
            }
        }
        Command::Test { args } => {
            // A first argument that is not a directory is the filter.
            let (root, filter) = match args.as_slice() {
                [] => (PathBuf::from("."), None),
                [one] if std::path::Path::new(one).is_dir() => (PathBuf::from(one), None),
                [one] => (PathBuf::from("."), Some(one.clone())),
                [dir, filter, ..] => (PathBuf::from(dir), Some(filter.clone())),
            };
            let project = Project::load(&root, Target::Server, Mode::Prod)?;
            let files = build::script::find_tests(&project.root, filter.as_deref());
            if files.is_empty() {
                anyhow::bail!(
                    "no test files found: name them *.test.ts (or .tsx, .js, .jsx) and import {{ test, expect }} from \"forge:test\""
                );
            }
            let started = std::time::Instant::now();
            let results = build::script::test(&project, &files).await?;
            let mut file = "";
            let (mut passed, mut failed, mut skipped) = (0, 0, 0);
            for r in &results {
                if r.file != file {
                    file = &r.file;
                    println!("\n{file}");
                }
                if r.skipped {
                    skipped += 1;
                    println!("  - {} (skipped)", r.name);
                } else if r.ok {
                    passed += 1;
                    println!("  \x1b[32m✓\x1b[0m {} \x1b[2m{:.0} ms\x1b[0m", r.name, r.ms);
                } else {
                    failed += 1;
                    println!("  \x1b[31m✗\x1b[0m {}\n      {}", r.name, r.error);
                    for line in r.stack.lines().skip(1) {
                        println!("      {}", line.trim());
                    }
                }
            }
            let skip = if skipped > 0 { format!(", {skipped} skipped") } else { String::new() };
            println!("\n{passed} passed, {failed} failed{skip} in {} ms", started.elapsed().as_millis());
            if failed > 0 {
                std::process::exit(1);
            }
        }
        Command::Mcp { http, host } => match http {
            Some(port) => nextrs::mcp::serve_http(&host, port).await?,
            None => nextrs::mcp::serve_stdio().await?,
        },
        Command::Docs { query, read, outline, section } => {
            if let Some(name) = read {
                let (name, _, md) = nextrs::mcp::document(&name)?;
                if let Some(heading) = section {
                    let sections = nextrs::mcp::sections(name, md);
                    let found = nextrs::mcp::find_section(&sections, &heading, name)?;
                    println!("## {}\n\n{}", found.heading, found.body.trim());
                } else if outline {
                    for section in nextrs::mcp::sections(name, md) {
                        println!("- {}", section.heading);
                    }
                } else {
                    println!("{md}");
                }
            } else if query.is_empty() {
                for (name, about, _) in nextrs::mcp::DOCS {
                    println!("{name:<13} {about}");
                }
                println!("\nforge docs <words>      search\nforge docs --read ui    print one document");
            } else {
                let ranked = nextrs::mcp::search(&query.join(" "), None);
                if ranked.is_empty() {
                    println!("No section matches. Try fewer or different words.");
                }
                for (_, section) in ranked.iter().take(3) {
                    println!("## {} › {}\n\n{}\n", section.doc, section.heading, section.body.trim());
                }
            }
        }
        Command::Themes { query } => {
            let query = query.join(" ");
            let (text, _) = nextrs::mcp::themes_text((!query.is_empty()).then_some(query.as_str()));
            println!("{text}");
        }
        Command::Check { root } => {
            let project = Project::load(&root, Target::Server, Mode::Prod)?;
            let (plan, warnings) = build::check(&project).await?;
            for w in &warnings {
                if build::analyze::is_capability_summary(w) {
                    println!("{w}");
                } else {
                    eprintln!("warn: {w}");
                }
            }
            println!("Routes:");
            print_routes(&plan.routes, plan.not_found.as_ref());
            println!("\n✓ routes valid, security scan clean");
        }
    }
    Ok(())
}
