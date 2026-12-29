//! `forge linux`: opt-in tooling for a Linux guest (unkernel) in a project's page.
//!
//! The guest runtime is the project's own npm dependency; Forge embeds no kernel and never
//! downloads one. `doctor` reports what the host and project have, `list` what can boot and
//! how, and `add busybox --embed` records the exact kernel bundle in `linux.lock.json`.

use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use serde::Serialize;
use sha2::{Digest, Sha256};

/// The unkernel release these commands and the linux-lab example are tested with.
pub const UNKERNEL_VERSION: &str = "0.3.0-261211-8c60aa6";
/// Node with the standard JSPI API (`WebAssembly.Suspending`), as the package's `engines` says.
pub const MIN_NODE: (u64, u64) = (24, 20);
pub const LOCK_FILE: &str = "linux.lock.json";
const KERNEL_FILE: &str = "node_modules/unkernel/dist/unkernel.wasm";
const BROWSERS: &str = "upstream claim, not verified by Forge: Chrome 137+, Edge 137+, Firefox 153+, Safari 27+ (JSPI); the page runs checkSupport() before it boots";

struct Distro {
    name: &'static str,
    family: &'static str,
    licence: &'static str,
    /// `embedded`: inside the package's kernel bundle; `local-image`: a file the user picks.
    mode: &'static str,
}

const DISTROS: &[Distro] = &[
    Distro {
        name: "busybox",
        family: "busybox",
        licence: "GPL-2.0-only (Linux 7.3, BusyBox 1.37.0); unkernel kw tools GPL-2.0-or-later; SDK MIT",
        mode: "embedded",
    },
    Distro {
        name: "alpine",
        family: "alpine",
        licence: "GPL-2.0 kernel; Alpine packages under their own licences",
        mode: "local-image",
    },
    Distro {
        name: "debian",
        family: "debian",
        licence: "GPL-2.0 kernel; Debian packages under their own licences",
        mode: "local-image",
    },
];

fn not_installed(root: &Path) -> anyhow::Error {
    anyhow::anyhow!(
        "node_modules/unkernel not found in {}: run npm install unkernel@{UNKERNEL_VERSION} there (Forge never downloads it)",
        root.display()
    )
}

fn installed_version(root: &Path) -> Option<String> {
    let text = std::fs::read_to_string(root.join("node_modules/unkernel/package.json")).ok()?;
    let json: serde_json::Value = serde_json::from_str(&text).ok()?;
    json["version"].as_str().map(str::to_string)
}

fn sha256_file(path: &Path) -> Result<(u64, String)> {
    let bytes = std::fs::read(path).with_context(|| format!("reading {}", path.display()))?;
    Ok((bytes.len() as u64, format!("{:x}", Sha256::digest(&bytes))))
}

/// Where unkernel's `fetchDistro()` keeps images: `$UNKERNEL_CACHE_DIR`, `$XDG_CACHE_HOME/unkernel`
/// or `~/.cache/unkernel`, then `v<version>/`. Forge only looks there.
fn image_cache() -> Option<PathBuf> {
    let base = if let Some(dir) = std::env::var_os("UNKERNEL_CACHE_DIR") {
        PathBuf::from(dir)
    } else if let Some(dir) = std::env::var_os("XDG_CACHE_HOME").map(PathBuf::from).filter(|d| d.is_absolute()) {
        dir.join("unkernel")
    } else {
        PathBuf::from(std::env::var_os("HOME")?).join(".cache/unkernel")
    };
    Some(base.join(format!("v{UNKERNEL_VERSION}")))
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Unkernel {
    pub pinned: &'static str,
    pub installed: Option<String>,
}

#[derive(Debug, Serialize)]
pub struct DistroEntry {
    pub name: &'static str,
    pub family: &'static str,
    pub arch: &'static str,
    pub bytes: Option<u64>,
    pub sha256: Option<String>,
    /// Present on this machine: the kernel bundle in node_modules, or an image in the cache.
    pub cached: bool,
    pub path: Option<String>,
    pub licence: &'static str,
    pub modes: Vec<&'static str>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct List {
    pub schema_version: u32,
    pub unkernel: Unkernel,
    pub distros: Vec<DistroEntry>,
}

impl List {
    pub fn human(&self) -> String {
        let installed = self.unkernel.installed.as_deref().unwrap_or("not installed");
        let mut out = format!("unkernel {} (pinned {})\n", installed, self.unkernel.pinned);
        out.push_str(&format!(
            "  {:<8} {:<8} {:<12} {:>12} {:<7} {:<8} sha256\n",
            "name", "family", "mode", "bytes", "cached", "arch"
        ));
        for d in &self.distros {
            let bytes = d.bytes.map_or("-".into(), |b| b.to_string());
            let sha = d.sha256.as_deref().map_or("-", |s| &s[..16]);
            out.push_str(&format!(
                "  {:<8} {:<8} {:<12} {:>12} {:<7} {:<8} {sha}\n",
                d.name,
                d.family,
                d.modes.join(","),
                bytes,
                if d.cached { "yes" } else { "no" },
                d.arch
            ));
        }
        out.push_str("\nembedded: inside unkernel.wasm (initramfs), bundled into the single HTML.\nlocal-image: pick the .erofs/.ext4 file in the page; Forge never downloads images.\n");
        for d in &self.distros {
            out.push_str(&format!("  {:<8} licence: {}\n", d.name, d.licence));
        }
        out
    }
}

pub fn list(root: &Path) -> Result<List> {
    let installed = installed_version(root);
    let cache = image_cache();
    let mut distros = Vec::new();
    for d in DISTROS {
        let file = if d.mode == "embedded" {
            Some(root.join(KERNEL_FILE)).filter(|p| p.is_file())
        } else {
            cache.as_ref().and_then(|dir| {
                ["erofs", "ext4"].iter().map(|ext| dir.join(format!("{}.{ext}", d.name))).find(|p| p.is_file())
            })
        };
        let (bytes, sha256) = match &file {
            Some(path) => {
                let (n, sha) = sha256_file(path)?;
                (Some(n), Some(sha))
            }
            None => (None, None),
        };
        distros.push(DistroEntry {
            name: d.name,
            family: d.family,
            arch: "aarch64",
            bytes,
            sha256,
            cached: file.is_some(),
            path: file.map(|p| p.display().to_string()),
            licence: d.licence,
            modes: vec![d.mode],
        });
    }
    Ok(List { schema_version: 1, unkernel: Unkernel { pinned: UNKERNEL_VERSION, installed }, distros })
}

#[derive(Debug, Serialize, PartialEq)]
pub struct LockKernel {
    pub version: String,
    pub file: &'static str,
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Debug, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Lock {
    pub schema_version: u32,
    pub distro: &'static str,
    pub arch: &'static str,
    pub mode: &'static str,
    pub unkernel: LockKernel,
    pub licence: &'static str,
    pub source: &'static str,
}

/// The lock manifest for the base system inside the installed kernel bundle.
pub fn busybox_lock(root: &Path) -> Result<Lock> {
    let Some(version) = installed_version(root) else { return Err(not_installed(root)) };
    if version != UNKERNEL_VERSION {
        bail!(
            "unkernel {version} is installed; forge linux is tested with {UNKERNEL_VERSION}: run npm install --save-exact unkernel@{UNKERNEL_VERSION}"
        );
    }
    let path = root.join(KERNEL_FILE);
    if !path.is_file() {
        return Err(not_installed(root));
    }
    let wasm = std::fs::read(&path).with_context(|| format!("reading {}", path.display()))?;
    if !wasm.starts_with(b"\0asm") {
        bail!("{} is not a WebAssembly module", path.display());
    }
    let (bytes, sha256) = (wasm.len() as u64, format!("{:x}", Sha256::digest(&wasm)));
    Ok(Lock {
        schema_version: 1,
        distro: "busybox",
        arch: "aarch64",
        mode: "embedded",
        unkernel: LockKernel { version, file: KERNEL_FILE, bytes, sha256 },
        licence: "GPL-2.0-only AND MIT",
        source: "https://github.com/pithings/unkernel (kernel patches, guest/), https://kernel.org, https://busybox.net",
    })
}

pub enum Added {
    Wrote(PathBuf, String),
    Unchanged(PathBuf, String),
}

/// `forge linux add <distro> --embed`: writes `linux.lock.json` when it differs. Reads only
/// local files; fetches nothing.
pub fn add(root: &Path, distro: &str, embed: bool) -> Result<Added> {
    match DISTROS.iter().find(|d| d.name == distro) {
        None => {
            bail!("unknown distro `{distro}`; known: {}", DISTROS.iter().map(|d| d.name).collect::<Vec<_>>().join(", "))
        }
        Some(d) if d.mode != "embedded" => bail!(
            "{distro} is not in the unkernel package: it needs a local image file, picked in the page at run time. Forge never downloads distro images."
        ),
        Some(_) if !embed => bail!("busybox is added with --embed (the kernel bundle goes into the single HTML)"),
        Some(_) => {}
    }
    let lock = busybox_lock(root)?;
    let text = format!("{}\n", serde_json::to_string_pretty(&lock)?);
    let path = root.join(LOCK_FILE);
    if std::fs::read_to_string(&path).is_ok_and(|old| old == text) {
        return Ok(Added::Unchanged(path, text));
    }
    std::fs::write(&path, &text).with_context(|| format!("writing {}", path.display()))?;
    Ok(Added::Wrote(path, text))
}

#[derive(Debug, Serialize)]
pub struct Check {
    pub id: &'static str,
    /// ok | missing | info
    pub status: &'static str,
    pub detail: String,
    pub fix: Option<String>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Doctor {
    pub schema_version: u32,
    pub checks: Vec<Check>,
}

impl Doctor {
    pub fn human(&self) -> String {
        let mut out = String::from("forge linux doctor\n");
        for c in &self.checks {
            out.push_str(&format!("  {:<10} {:<8} {}\n", c.id, c.status, c.detail));
            if let Some(fix) = &c.fix {
                out.push_str(&format!("  {:<10} fix: {fix}\n", ""));
            }
        }
        out
    }
}

/// `(major, minor)` of a `vMAJOR.MINOR.PATCH` line.
fn node_version(text: &str) -> Option<(u64, u64)> {
    let mut parts = text.trim().trim_start_matches('v').split('.');
    Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
}

fn on_path(name: &str) -> Option<PathBuf> {
    std::env::split_paths(&std::env::var_os("PATH")?).map(|d| d.join(name)).find(|p| p.is_file())
}

/// Runs only `<node> --version` and reads files.
pub fn doctor(root: &Path, node: Option<&Path>) -> Doctor {
    let mut checks = Vec::new();
    let (min_major, min_minor) = MIN_NODE;
    let node_fix = format!(
        "install Node {min_major}.{min_minor} or newer for the Node boot tests (browsers need no Node); pass --node <path> to check another binary"
    );
    let node_path = node.map(Path::to_path_buf).or_else(|| on_path("node"));
    let version = node_path.as_ref().and_then(|p| {
        let out = std::process::Command::new(p).arg("--version").stdin(std::process::Stdio::null()).output().ok()?;
        out.status.success().then(|| String::from_utf8_lossy(&out.stdout).trim().to_string())
    });
    checks.push(match version.as_deref().map(|v| (v, node_version(v))) {
        Some((v, Some(found))) if found >= MIN_NODE => Check { id: "node", status: "ok", detail: v.into(), fix: None },
        Some((v, _)) => Check {
            id: "node",
            status: "missing",
            detail: format!("{v} has no standard JSPI; unkernel needs {min_major}.{min_minor}+"),
            fix: Some(node_fix),
        },
        None => Check { id: "node", status: "missing", detail: "no node found".into(), fix: Some(node_fix) },
    });
    let install = format!("npm install --save-exact unkernel@{UNKERNEL_VERSION}");
    checks.push(match installed_version(root) {
        Some(v) if v == UNKERNEL_VERSION => {
            Check { id: "unkernel", status: "ok", detail: format!("{v} in node_modules"), fix: None }
        }
        Some(v) => Check {
            id: "unkernel",
            status: "missing",
            detail: format!("{v} in node_modules, tested with {UNKERNEL_VERSION}"),
            fix: Some(install),
        },
        None => Check {
            id: "unkernel",
            status: "missing",
            detail: format!("not in {}", root.join("node_modules").display()),
            fix: Some(install),
        },
    });
    let add = "forge linux add busybox --embed".to_string();
    let locked = std::fs::read_to_string(root.join(LOCK_FILE)).ok();
    let current = busybox_lock(root).ok().and_then(|l| serde_json::to_string_pretty(&l).ok());
    checks.push(match (locked, current) {
        (Some(old), Some(now)) if old.trim_end() == now => {
            Check { id: "lock", status: "ok", detail: format!("{LOCK_FILE} matches node_modules"), fix: None }
        }
        (Some(_), _) => Check {
            id: "lock",
            status: "missing",
            detail: format!("{LOCK_FILE} does not match the installed kernel bundle"),
            fix: Some(add),
        },
        (None, _) => Check { id: "lock", status: "missing", detail: format!("no {LOCK_FILE}"), fix: Some(add) },
    });
    checks.push(Check { id: "browsers", status: "info", detail: BROWSERS.into(), fix: None });
    Doctor { schema_version: 1, checks }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn node_versions_compare_on_major_and_minor() {
        assert_eq!(node_version("v24.24.0\n"), Some((24, 24)));
        assert_eq!(node_version("v22.24.0"), Some((22, 24)));
        assert!(node_version("v24.20.0").unwrap() >= MIN_NODE);
        assert!(node_version("v24.19.9").unwrap() < MIN_NODE);
        assert!(node_version("v25.0.0").unwrap() >= MIN_NODE);
        assert_eq!(node_version("not node"), None);
    }
}
