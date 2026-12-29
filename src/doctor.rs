//! `forge doctor`: what a first-time developer needs, per feature, before expensive work.
//! Every line is ok, missing or unsupported, with the exact command that fixes it. It only
//! runs `--version`-style probes and reads files; it never installs anything and exits 0.

use std::{
    path::{Path, PathBuf},
    process::{Command, Stdio},
};

use serde::Serialize;

use crate::{
    config::{CONFIG_FILE, Mode, Project, Target},
    rattle::Status,
};

pub const FEATURES: &[&str] =
    &["core", "wasm", "react", "three", "ai-harness", "python-lab", "course", "browser", "native", "rattle", "linux"];

const MSRV: (u64, u64) = (1, 98);
const NODE_MAJOR: u64 = 22;
const PLAYWRIGHT: &str = "1.62.1";

#[derive(Debug, Clone, Serialize)]
pub struct Check {
    pub feature: &'static str,
    pub id: &'static str,
    pub status: Status,
    /// Whether the feature cannot work without it (advisory otherwise).
    pub required: bool,
    pub detail: String,
    pub fix: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ProjectInfo {
    pub root: String,
    pub target: &'static str,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub schema_version: u32,
    pub tool: &'static str,
    pub version: &'static str,
    pub platform: String,
    pub project: Option<ProjectInfo>,
    pub checks: Vec<Check>,
}

impl Report {
    pub fn human(&self) -> String {
        let mut out = format!("forge {} doctor ({})\n", self.version, self.platform);
        if let Some(p) = &self.project {
            out.push_str(&format!("project {} (target {})\n", p.root, p.target));
        }
        let mut feature = "";
        for c in &self.checks {
            if c.feature != feature {
                feature = c.feature;
                out.push_str(&format!("\n{feature}\n"));
            }
            let status = match c.status {
                Status::Ok => "ok",
                Status::Missing => "missing",
                Status::Unsupported => "unsupported",
            };
            let advisory = if c.required { "" } else { " (advisory)" };
            out.push_str(&format!("  {:<24} {status:<12} {}{advisory}\n", c.id, c.detail));
            if let Some(fix) = &c.fix {
                out.push_str(&format!("  {:<24} fix: {fix}\n", ""));
            }
        }
        out
    }
}

fn ok(feature: &'static str, id: &'static str, required: bool, detail: impl Into<String>) -> Check {
    Check { feature, id, status: Status::Ok, required, detail: detail.into(), fix: None }
}

fn not_ok(
    feature: &'static str,
    id: &'static str,
    status: Status,
    required: bool,
    detail: impl Into<String>,
    fix: impl Into<String>,
) -> Check {
    Check { feature, id, status, required, detail: detail.into(), fix: Some(fix.into()) }
}

fn on_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    let exts: &[&str] = if cfg!(windows) { &[".exe", ".cmd", ""] } else { &[""] };
    std::env::split_paths(&path)
        .find_map(|dir| exts.iter().map(|e| dir.join(format!("{name}{e}"))).find(|p| p.is_file()))
}

/// First line of `program args`, when it runs and succeeds.
fn output(program: &Path, args: &[&str]) -> Option<String> {
    let out = Command::new(program).args(args).stdin(Stdio::null()).stderr(Stdio::null()).output().ok()?;
    out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
}

/// `(major, minor)` of the first `x.y` in `text`.
fn version_of(text: &str) -> Option<(u64, u64)> {
    text.split(|c: char| !(c.is_ascii_digit() || c == '.')).find_map(|word| {
        let mut parts = word.split('.');
        Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
    })
}

fn package_version(dir: &Path, package: &str) -> Option<String> {
    let text = std::fs::read_to_string(dir.join("node_modules").join(package).join("package.json")).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    json["version"].as_str().map(str::to_string)
}

fn node_checks(feature: &'static str, out: &mut Vec<Check>) {
    let fix = format!("install Node.js {NODE_MAJOR} or newer (https://nodejs.org), which includes npm");
    out.push(match on_path("node").and_then(|p| output(&p, &["--version"])) {
        Some(v) if version_of(&v).is_some_and(|(major, _)| major >= NODE_MAJOR) => ok(feature, "node", true, v),
        Some(v) => {
            not_ok(feature, "node", Status::Missing, true, format!("{v} is older than {NODE_MAJOR}"), fix.clone())
        }
        None => not_ok(feature, "node", Status::Missing, true, "node not on PATH", fix.clone()),
    });
    out.push(match on_path("npm").and_then(|p| output(&p, &["--version"])) {
        Some(v) => ok(feature, "npm", true, v),
        None => not_ok(feature, "npm", Status::Missing, true, "npm not on PATH", fix),
    });
}

/// `npm ci` state of the project in `cwd`, for each package the feature needs.
fn package_checks(feature: &'static str, cwd: &Path, packages: &[&'static str], fix: &str, out: &mut Vec<Check>) {
    for package in packages {
        out.push(match package_version(cwd, package) {
            Some(v) => ok(feature, package, true, format!("{package} {v} in node_modules")),
            None if cwd.join("package.json").is_file() => not_ok(
                feature,
                package,
                Status::Missing,
                true,
                format!("{package} not in {}", cwd.join("node_modules").display()),
                fix,
            ),
            None => not_ok(
                feature,
                package,
                Status::Missing,
                true,
                "no package.json here: run inside a project",
                match feature {
                    "python-lab" => "cd examples/python-lab in a Next.RS checkout, then npm ci".to_string(),
                    _ => format!("forge new <dir> -t {feature}, then npm ci in it"),
                },
            ),
        });
    }
}

fn from_source() -> bool {
    std::env::current_exe().ok().is_some_and(|exe| exe.components().any(|c| c.as_os_str() == "target"))
}

fn rustup_fix() -> &'static str {
    "install rustup (https://rustup.rs), then: rustup target add wasm32-unknown-unknown"
}

pub fn run(cwd: &Path, feature: Option<&str>, target: Target) -> Report {
    let wanted = |f: &str| feature.is_none_or(|w| w == f);
    let mut checks = Vec::new();
    let (os, arch) = (std::env::consts::OS, std::env::consts::ARCH);

    if wanted("core") {
        checks.push(ok("core", "forge", true, format!("forge {}", env!("CARGO_PKG_VERSION"))));
        if from_source() {
            let fix = format!("rustup toolchain install stable (needs rustc >= {}.{})", MSRV.0, MSRV.1);
            checks.push(match on_path("rustc").and_then(|p| output(&p, &["--version"])) {
                Some(v) if version_of(&v).is_some_and(|ver| ver >= MSRV) => ok("core", "rustc", true, v),
                Some(v) => not_ok(
                    "core",
                    "rustc",
                    Status::Missing,
                    true,
                    format!("{v} is older than {}.{}", MSRV.0, MSRV.1),
                    fix,
                ),
                None => not_ok("core", "rustc", Status::Missing, true, "rustc not on PATH", fix),
            });
        } else {
            checks.push(ok("core", "rustc", false, "prebuilt forge: rustc not needed"));
        }
    }
    if wanted("wasm") {
        let installed = on_path("rustup").and_then(|p| output(&p, &["target", "list", "--installed"]));
        checks.push(match installed {
            Some(list) if list.lines().any(|l| l.trim() == "wasm32-unknown-unknown") => {
                ok("wasm", "wasm32-unknown-unknown", true, "rustup target installed")
            }
            Some(_) => not_ok(
                "wasm",
                "wasm32-unknown-unknown",
                Status::Missing,
                true,
                "rustup target not installed",
                "rustup target add wasm32-unknown-unknown",
            ),
            None => not_ok("wasm", "wasm32-unknown-unknown", Status::Missing, true, "rustup not on PATH", rustup_fix()),
        });
    }
    for (feature, packages) in [("react", &["react", "react-dom"][..]), ("three", &["three"][..])] {
        if wanted(feature) {
            node_checks(feature, &mut checks);
            package_checks(feature, cwd, packages, "npm ci", &mut checks);
        }
    }
    if wanted("ai-harness") {
        node_checks("ai-harness", &mut checks);
        package_checks("ai-harness", cwd, &["onnxruntime-web"], "npm ci", &mut checks);
        checks.push(python_check("ai-harness"));
    }
    if wanted("python-lab") {
        node_checks("python-lab", &mut checks);
        package_checks(
            "python-lab",
            cwd,
            &["@micropython/micropython-webassembly-pyscript", "onnxruntime-web"],
            "npm ci",
            &mut checks,
        );
    }
    if wanted("course") {
        node_checks("course", &mut checks);
        package_checks("course", cwd, &["three"], "npm ci", &mut checks);
        for (id, package) in [("variant-babylon", "@babylonjs/core"), ("variant-rapier", "@dimforge/rapier3d-compat")] {
            let dir = cwd.join("variants").join(&id["variant-".len()..]);
            checks.push(if !dir.join("package.json").is_file() {
                not_ok(
                    "course",
                    id,
                    Status::Unsupported,
                    false,
                    "variants ship in the repo example only (examples/course/variants)",
                    "cd examples/course in a Next.RS checkout",
                )
            } else if let Some(v) = package_version(&dir, package) {
                ok("course", id, false, format!("{package} {v}"))
            } else {
                not_ok(
                    "course",
                    id,
                    Status::Missing,
                    false,
                    format!("{package} not installed"),
                    format!("npm ci --prefix {}", Path::new("variants").join(&id["variant-".len()..]).display()),
                )
            });
        }
    }
    if wanted("browser") {
        browser_checks(cwd, &mut checks);
    }
    if wanted("native") {
        let tauri = package_version(cwd, "@tauri-apps/cli")
            .map(|v| format!("@tauri-apps/cli {v} in node_modules"))
            .or_else(|| on_path("cargo").and_then(|p| output(&p, &["tauri", "--version"])).filter(|v| !v.is_empty()));
        checks.push(match tauri {
            Some(v) => ok("native", "tauri", true, v),
            None => not_ok(
                "native",
                "tauri",
                Status::Missing,
                true,
                "no @tauri-apps/cli in node_modules and no cargo tauri",
                "npm ci (native template), or: cargo install tauri-cli --version ^2 --locked",
            ),
        });
        checks.push(platform_native_check(os));
    }
    if wanted("rattle") {
        let doctor = crate::rattle::doctor(None);
        checks.push(if doctor.ready {
            ok("rattle", "runner", false, "forge rattle doctor: ready")
        } else {
            let unsupported = doctor.checks.iter().any(|c| c.required && c.status == Status::Unsupported);
            not_ok(
                "rattle",
                "runner",
                if unsupported { Status::Unsupported } else { Status::Missing },
                false,
                doctor.blockers().join("; "),
                "forge rattle doctor (per-item fixes; proofs need an isolated x86-64 Linux runner)",
            )
        });
    }
    if wanted("linux") {
        // The same probes as `forge linux doctor` (lock and browser notes stay there).
        for c in crate::linux::doctor(cwd, None).checks {
            let required = c.id == "unkernel";
            checks.push(match (c.id, c.fix) {
                ("node" | "unkernel", None) => ok("linux", c.id, required, c.detail),
                ("node" | "unkernel", Some(fix)) => not_ok(
                    "linux",
                    c.id,
                    Status::Missing,
                    required,
                    c.detail,
                    format!("{fix} (details: forge linux doctor)"),
                ),
                _ => continue,
            });
        }
    }
    let project = cwd.join(CONFIG_FILE).is_file().then(|| {
        project_checks(cwd, target, &mut checks);
        ProjectInfo { root: cwd.display().to_string(), target: target.as_str() }
    });
    Report {
        schema_version: 1,
        tool: "forge",
        version: env!("CARGO_PKG_VERSION"),
        platform: format!("{os}/{arch}"),
        project,
        checks,
    }
}

fn python_check(feature: &'static str) -> Check {
    let fix = "python3 -m venv .venv && .venv/bin/pip install numpy onnx onnxruntime (only to retrain: tools/train.py)";
    match on_path("python3").or_else(|| on_path("python")).and_then(|p| output(&p, &["--version"])) {
        Some(v) => ok(feature, "python", false, format!("{v} (only for retraining)")),
        None => not_ok(feature, "python", Status::Missing, false, "python3 not on PATH (only for retraining)", fix),
    }
}

fn browser_checks(cwd: &Path, out: &mut Vec<Check>) {
    let install = format!("npm install --save-exact --save-dev playwright@{PLAYWRIGHT}");
    out.push(match package_version(cwd, "playwright").or_else(|| package_version(cwd, "@playwright/test")) {
        Some(v) if v == PLAYWRIGHT => ok("browser", "playwright", true, format!("playwright {v}")),
        Some(v) => not_ok(
            "browser",
            "playwright",
            Status::Missing,
            true,
            format!("playwright {v}, need {PLAYWRIGHT}"),
            install,
        ),
        None => not_ok("browser", "playwright", Status::Missing, true, "playwright not in node_modules", install),
    });
    let dir = std::env::var_os("PLAYWRIGHT_BROWSERS_PATH").map(PathBuf::from).or_else(|| {
        let home = PathBuf::from(std::env::var_os("HOME")?);
        Some(if cfg!(target_os = "macos") {
            home.join("Library/Caches/ms-playwright")
        } else {
            home.join(".cache/ms-playwright")
        })
    });
    let browsers: Vec<String> = dir
        .as_ref()
        .and_then(|d| std::fs::read_dir(d).ok())
        .map(|entries| {
            entries
                .filter_map(|e| e.ok()?.file_name().into_string().ok())
                .filter(|n| ["chromium", "firefox", "webkit"].iter().any(|b| n.starts_with(b)))
                .collect()
        })
        .unwrap_or_default();
    let shown = dir.as_ref().map_or_else(|| "(no HOME)".to_string(), |d| d.display().to_string());
    out.push(if browsers.is_empty() {
        not_ok(
            "browser",
            "browsers",
            Status::Missing,
            true,
            format!("no Playwright browsers in {shown}"),
            "npx playwright install chromium",
        )
    } else {
        ok("browser", "browsers", true, format!("{} in {shown}", browsers.join(", ")))
    });
}

fn platform_native_check(os: &str) -> Check {
    match os {
        "macos" => match on_path("xcode-select").and_then(|p| output(&p, &["-p"])) {
            Some(p) => ok("native", "xcode-clt", true, p),
            None => not_ok(
                "native",
                "xcode-clt",
                Status::Missing,
                true,
                "Xcode Command Line Tools not installed",
                "xcode-select --install",
            ),
        },
        "linux" => {
            let found = on_path("pkg-config").is_some_and(|p| {
                Command::new(p).args(["--exists", "webkit2gtk-4.1"]).status().is_ok_and(|s| s.success())
            });
            if found {
                ok("native", "webkit2gtk", true, "webkit2gtk-4.1 found by pkg-config")
            } else {
                not_ok(
                    "native",
                    "webkit2gtk",
                    Status::Missing,
                    true,
                    "webkit2gtk-4.1 not found by pkg-config",
                    "sudo apt install libwebkit2gtk-4.1-dev build-essential libssl-dev librsvg2-dev (see v2.tauri.app/start/prerequisites)",
                )
            }
        }
        "windows" => ok("native", "webview2", false, "WebView2 ships with Windows 10/11"),
        other => not_ok(
            "native",
            "platform",
            Status::Unsupported,
            true,
            format!("{other} is not a Tauri 2 desktop target"),
            "use macOS, Windows or Linux",
        ),
    }
}

fn project_checks(cwd: &Path, target: Target, out: &mut Vec<Check>) {
    let fix = format!("edit {CONFIG_FILE} (see forge docs --read guide --section Configuration)");
    let project = match Project::load(cwd, target, Mode::Prod) {
        Ok(p) => p,
        Err(e) => {
            out.push(not_ok("project", "config", Status::Unsupported, true, format!("{e:#}"), fix));
            return;
        }
    };
    out.push(ok("project", "config", true, format!("{CONFIG_FILE} valid")));
    let build = &project.config.build;
    out.push(if target == Target::WasmHost {
        not_ok(
            "project",
            "target",
            Status::Unsupported,
            true,
            "target wasm-host is planned, not built yet",
            "use --target server, static or single-html",
        )
    } else if build.offline && target != Target::SingleHtml {
        not_ok(
            "project",
            "target",
            Status::Unsupported,
            true,
            format!("build.offline is set but target is {target}: offline builds are single-html only"),
            "forge build --target single-html --offline, or remove build.offline",
        )
    } else {
        ok("project", "target", true, format!("target {target} supports this config"))
    });
    if !build.wasm.is_empty() {
        let names: Vec<&str> = build.wasm.iter().map(|w| w.name.as_str()).collect();
        let installed = on_path("rustup")
            .and_then(|p| output(&p, &["target", "list", "--installed"]))
            .is_some_and(|l| l.lines().any(|l| l.trim() == "wasm32-unknown-unknown"));
        out.push(if installed {
            ok("project", "build.wasm", true, format!("{} ready", names.join(", ")))
        } else {
            not_ok(
                "project",
                "build.wasm",
                Status::Missing,
                true,
                format!("build.wasm ({}) needs the wasm32-unknown-unknown target", names.join(", ")),
                rustup_fix(),
            )
        });
    }
    if cwd.join("package.json").is_file() && !cwd.join("node_modules").is_dir() {
        out.push(not_ok(
            "project",
            "node_modules",
            Status::Missing,
            true,
            "package.json but no node_modules",
            "npm ci",
        ));
    }
}
