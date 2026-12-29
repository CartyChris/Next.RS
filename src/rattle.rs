//! `forge rattle`: opt-in tooling around Anthropic Rattle (unaudited research software) for the
//! `remaining_budget` contract in [`crate::budget`].
//!
//! Nothing here proves anything by itself. `doctor` reports whether this host could run a proof,
//! `init` scaffolds a separate Bazel module from templates that are NOT checked against upstream,
//! `check` runs `bazel build` only when doctor is satisfied (otherwise prints NOT RUN and exits
//! [`EXIT_UNAVAILABLE`]), and `report` validates an imported `proofs/verdict.json` (never executed)
//! and re-derives STALE / UNTRUSTED from the current inputs.

use std::{
    io::Read,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::{Duration, Instant},
};

use anyhow::{Context, Result, bail};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// Pinned upstream revision of github.com/anthropics/rattle.
pub const REV: &str = "3237c1496bb7566637d2bacf51c67d8c984d4e56";
/// The Bazel target the module builds.
pub const TARGET: &str = "remaining_budget";
/// Exit code of `forge rattle check` when the runner requirements are not met.
pub const EXIT_UNAVAILABLE: i32 = 3;
/// Written into MODULE.bazel when no `--toolchain` is given.
pub const TOOLCHAIN_PLACEHOLDER: &str = "<RATTLE_TOOLCHAIN: set with forge rattle init --toolchain PATH>";
/// Bootstrap memory guidance for building the pinned compiler.
const BOOTSTRAP_BYTES: u64 = 32 << 30;
/// Files in `proofs/` that are outputs, not inputs.
const PROOF_OUTPUTS: &[&str] = &["verdict.json", "last-run.log"];

fn template_header(comment: &str) -> String {
    format!(
        "{comment} Template: not checked against upstream rattle {REV}; replace with the upstream guide's syntax before running\n"
    )
}

// ---- doctor ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Ok,
    Missing,
    Unsupported,
}

#[derive(Debug, Clone, Serialize)]
pub struct Check {
    pub id: &'static str,
    pub status: Status,
    /// Whether `check` needs this to be ok before running anything.
    pub required: bool,
    pub detail: String,
    pub fix: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Doctor {
    pub schema_version: u32,
    pub tool: &'static str,
    pub rev: &'static str,
    pub ready: bool,
    pub checks: Vec<Check>,
    #[serde(skip)]
    pub bazel: Option<PathBuf>,
    #[serde(skip)]
    pub toolchain: Option<PathBuf>,
}

impl Doctor {
    fn new(checks: Vec<Check>, bazel: Option<PathBuf>, toolchain: Option<PathBuf>) -> Self {
        let ready = checks.iter().all(|c| !c.required || c.status == Status::Ok);
        Self { schema_version: 1, tool: "rattle", rev: REV, ready, checks, bazel, toolchain }
    }

    /// A satisfied doctor for tests with a fake runner. It inspects nothing on the host.
    pub fn ready_for_tests(bazel: PathBuf, toolchain: PathBuf) -> Self {
        Self::new(Vec::new(), Some(bazel), Some(toolchain))
    }

    /// Required checks that are not ok, as "id: detail".
    pub fn blockers(&self) -> Vec<String> {
        self.checks
            .iter()
            .filter(|c| c.required && c.status != Status::Ok)
            .map(|c| format!("{}: {}", c.id, c.detail))
            .collect()
    }

    pub fn human(&self) -> String {
        let mut out = format!("Rattle runner check (upstream rev {REV})\n");
        for c in &self.checks {
            let status = match c.status {
                Status::Ok => "ok",
                Status::Missing => "missing",
                Status::Unsupported => "unsupported",
            };
            let advisory = if c.required { "" } else { " (advisory)" };
            out.push_str(&format!("  {:<10} {status:<12} {}{advisory}\n", c.id, c.detail));
            if let Some(fix) = &c.fix {
                out.push_str(&format!("  {:<10} fix: {fix}\n", ""));
            }
        }
        out.push_str(if self.ready {
            "Ready: proofs can run on this host.\n"
        } else {
            "Not ready: proofs cannot run on this host. Nothing has been proved.\n"
        });
        out
    }
}

fn item(id: &'static str, required: bool, ok: Result<String, (Status, String, String)>) -> Check {
    match ok {
        Ok(detail) => Check { id, status: Status::Ok, required, detail, fix: None },
        Err((status, detail, fix)) => Check { id, status, required, detail, fix: Some(fix) },
    }
}

fn find_on_path(names: &[&str]) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    std::env::split_paths(&path).find_map(|dir| names.iter().map(|n| dir.join(n)).find(|p| p.is_file()))
}

/// `program --version`, killed after `timeout`.
fn version(program: &Path, timeout: Duration) -> Option<String> {
    let mut child = Command::new(program)
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .ok()?;
    let started = Instant::now();
    loop {
        if child.try_wait().ok()?.is_some() {
            break;
        }
        if started.elapsed() > timeout {
            let _ = child.kill();
            let _ = child.wait();
            return None;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    let mut out = String::new();
    child.stdout.take()?.read_to_string(&mut out).ok()?;
    out.lines().next().map(|l| l.trim().to_string()).filter(|l| !l.is_empty())
}

fn available_memory() -> Option<u64> {
    let info = std::fs::read_to_string("/proc/meminfo").ok()?;
    let line = info.lines().find(|l| l.starts_with("MemAvailable:"))?;
    let kib: u64 = line.split_whitespace().nth(1)?.parse().ok()?;
    Some(kib * 1024)
}

/// Inspect this host. Runs only `bazel --version` (or bazelisk's) when one is on PATH.
pub fn doctor(toolchain: Option<&Path>) -> Doctor {
    let (os, arch) = (std::env::consts::OS, std::env::consts::ARCH);
    let linux_x86 = os == "linux" && arch == "x86_64";
    let runner = "use an isolated x86-64 Linux runner (VM or CI job)".to_string();
    let mut checks = vec![item(
        "arch",
        true,
        if linux_x86 {
            Ok(format!("{os}/{arch}"))
        } else {
            Err((Status::Unsupported, format!("{os}/{arch}: proofs need x86-64 Linux"), runner.clone()))
        },
    )];
    let avx2 = if !linux_x86 {
        Err((Status::Unsupported, format!("not checked on {os}/{arch}"), runner))
    } else {
        let cpuinfo = std::fs::read_to_string("/proc/cpuinfo").unwrap_or_default();
        let has =
            cpuinfo.lines().filter(|l| l.starts_with("flags")).any(|l| l.split_whitespace().any(|flag| flag == "avx2"));
        if has {
            Ok("avx2 in /proc/cpuinfo flags".into())
        } else {
            Err((Status::Missing, "no avx2 in /proc/cpuinfo flags".into(), "use a runner whose CPU has AVX2".into()))
        }
    };
    checks.push(item("avx2", true, avx2));

    let bazel = find_on_path(&["bazelisk", "bazel"]);
    checks.push(item(
        "bazel",
        true,
        match &bazel {
            Some(p) => Ok(format!(
                "{} ({})",
                p.display(),
                version(p, Duration::from_secs(20)).unwrap_or_else(|| "version unknown".into())
            )),
            None => Err((
                Status::Missing,
                "neither bazelisk nor bazel on PATH".into(),
                "install bazelisk (github.com/bazelbuild/bazelisk) on the runner".into(),
            )),
        },
    ));

    let configured =
        toolchain.map(Path::to_path_buf).or_else(|| std::env::var_os("RATTLE_TOOLCHAIN").map(PathBuf::from));
    let toolchain_check = match &configured {
        Some(p) if p.exists() => Ok(p.display().to_string()),
        Some(p) => Err((
            Status::Missing,
            format!("{} does not exist", p.display()),
            format!("build the pinned compiler (rattle {REV}) and point --toolchain or RATTLE_TOOLCHAIN at it"),
        )),
        None => Err((
            Status::Missing,
            "no --toolchain and RATTLE_TOOLCHAIN is unset".into(),
            format!("build the pinned compiler (rattle {REV}) and set RATTLE_TOOLCHAIN"),
        )),
    };
    let toolchain_ok = toolchain_check.is_ok();
    checks.push(item("toolchain", true, toolchain_check));

    let gib = |b: u64| b as f64 / (1u64 << 30) as f64;
    checks.push(item(
        "memory",
        false,
        match available_memory() {
            Some(b) if b >= BOOTSTRAP_BYTES => Ok(format!("{:.1} GiB available", gib(b))),
            Some(b) => Err((
                Status::Missing,
                format!("{:.1} GiB available; bootstrapping the compiler needs about 32 GiB", gib(b)),
                "use a larger runner, or a prebuilt toolchain".into(),
            )),
            None => Err((
                Status::Missing,
                "available memory unknown on this host; bootstrapping needs about 32 GiB".into(),
                "use a Linux runner with at least 32 GiB".into(),
            )),
        },
    ));
    Doctor::new(checks, bazel, configured.filter(|_| toolchain_ok))
}

// ---- init ----

fn module_bazel(toolchain: Option<&Path>) -> String {
    let toolchain = toolchain.map_or_else(|| TOOLCHAIN_PLACEHOLDER.to_string(), |p| p.display().to_string());
    format!(
        "{}# Separate Bazel module for proving remaining_budget with Rattle.\n\
         # Upstream: github.com/anthropics/rattle, pinned rev {REV} (unaudited research software).\n\
         # Toolchain: {toolchain}\n\n\
         module(name = \"remaining_budget_proof\", version = \"0.0.0\")\n\n\
         # Placeholder: add the rattle dependency exactly as the upstream guide at {REV} describes,\n\
         # pinned to that commit, e.g. a bazel_dep plus a git_override with commit = \"{REV}\".\n",
        template_header("#")
    )
}

fn build_bazel() -> String {
    format!(
        "{}# The load path is a documented placeholder: replace it with the upstream guide's path.\n\
         load(\"@rattle//PLACEHOLDER:defs.bzl\", \"rattle_binary\")\n\n\
         rattle_binary(\n    name = \"{TARGET}\",\n    srcs = [\"src/main.rt\"],\n)\n",
        template_header("#")
    )
}

fn main_rt() -> String {
    format!(
        "{}//\n\
         // Everything below is a comment-only sketch of the contract in specs/remaining_budget.md.\n\
         // It is not Rattle syntax. Write the real function and contract from the upstream guide.\n\
         //\n\
         //   fn remaining_budget(capacity: u32, usage: u32, reserve: u32) -> u32\n\
         //     body:   saturating_sub(saturating_sub(capacity, usage), reserve)\n\
         //     ensure: result == max(0, capacity - usage - reserve)   (over unbounded integers)\n\
         //     ensure: 0 <= result <= capacity\n\
         //     ensure: monotonic: non-increasing in usage and in reserve, non-decreasing in capacity\n",
        template_header("//")
    )
}

const SPEC: &str = "# Contract: remaining_budget

The production rule is `nextrs::budget::remaining_budget` (src/budget.rs) and `forge:ai`'s
`remainingBudget`. This module restates it for a Rattle proof.

## Function

`remaining_budget(capacity: u32, usage: u32, reserve: u32) -> u32`, computed as two saturating
subtractions: `capacity.saturating_sub(usage).saturating_sub(reserve)`. No intermediate sum is
formed, so nothing can overflow.

## Postconditions

Read every variable as an unbounded integer (no wrap-around):

1. Value: `result = max(0, capacity - usage - reserve)`.
2. Range: `0 <= result <= capacity`, so `result` always fits in u32.
3. Monotonic: for `usage <= usage'`, `result(c, usage', r) <= result(c, usage, r)`; likewise in
   `reserve`; for `capacity <= capacity'`, `result(capacity, u, r) <= result(capacity', u, r)`.

## Why two saturating subtractions are exact

`sat(a, b) = max(0, a - b)`. If `capacity >= usage`, `sat(sat(c, u), r) = max(0, c - u - r)`
directly. Otherwise `sat(c, u) = 0` and `sat(0, r) = 0 = max(0, c - u - r)` because
`c - u - r < 0`.
";

const FALSE_CONTRACT: &str = "# Deliberately false contract (must be rejected)

Use this variant to confirm that the toolchain actually rejects a wrong contract before trusting
a pass. It keeps the same function and replaces postcondition 2 with:

> `result > 0` whenever `capacity > 0`.

## Expected rejection

The proof must fail on this postcondition. Counterexample: `capacity = 1, usage = 1, reserve = 0`
gives `result = 0`. A verdict of `pass` for this variant means the run cannot be trusted.
";

fn proofs_readme() -> String {
    format!(
        "# proofs/

Nothing in this directory is a proof until an isolated x86-64 Linux runner with AVX2, Bazel and
the pinned compiler (rattle {REV}) has run `forge rattle check` here.

- `last-run.log`: output of the last `bazel build //:{TARGET}` run by `forge rattle check`.
- `verdict.json`: the runner's verdict, validated by `forge rattle report`. Schema (unknown keys
  are rejected):

```json
{{\"schemaVersion\": 1, \"tool\": \"rattle\", \"rev\": \"{REV}\", \"target\": \"{TARGET}\",
 \"verdict\": \"pass | fail | stale | unavailable | untrusted | pending\",
 \"assumptions\": [], \"axioms\": [],
 \"inputs\": {{\"sourceSha256\": \"…\", \"specSha256\": \"…\", \"proofSha256\": \"…\",
             \"toolchain\": \"…\", \"options\": []}}}}
```

`forge rattle report` marks the result STALE when the digests of src/, specs/ or proofs/ (other
than these two files) no longer match, and UNTRUSTED when axioms are present or the options
contain `--unproved` or a `.dev` build. Never pass `--unproved`.
"
    )
}

/// The scaffolded files, relative to the module directory.
pub fn files(toolchain: Option<&Path>) -> Vec<(&'static str, String)> {
    vec![
        ("MODULE.bazel", module_bazel(toolchain)),
        ("BUILD.bazel", build_bazel()),
        ("src/main.rt", main_rt()),
        ("specs/remaining_budget.md", SPEC.to_string()),
        ("specs/false_contract.md", FALSE_CONTRACT.to_string()),
        ("proofs/README.md", proofs_readme()),
    ]
}

#[derive(Debug, Default)]
pub struct InitReport {
    pub written: Vec<PathBuf>,
    pub skipped: Vec<PathBuf>,
}

/// Scaffold the module. Identical files are skipped; any differing file is an error and nothing
/// is written. Executes nothing.
pub fn init(dir: &Path, toolchain: Option<&Path>) -> Result<InitReport> {
    let files = files(toolchain);
    let mut conflicts = Vec::new();
    let mut report = InitReport::default();
    for (rel, contents) in &files {
        let path = dir.join(rel);
        match std::fs::read(&path) {
            Ok(existing) if existing == contents.as_bytes() => report.skipped.push(path),
            Ok(_) => conflicts.push(*rel),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
            Err(e) => return Err(e).with_context(|| format!("reading {}", path.display())),
        }
    }
    if !conflicts.is_empty() {
        bail!(
            "refusing to overwrite {} in {} (they differ from the template); move them away or edit them in place",
            conflicts.join(", "),
            dir.display()
        );
    }
    for (rel, contents) in &files {
        let path = dir.join(rel);
        if report.skipped.contains(&path) {
            continue;
        }
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).with_context(|| format!("creating {}", parent.display()))?;
        }
        std::fs::write(&path, contents).with_context(|| format!("writing {}", path.display()))?;
        report.written.push(path);
    }
    Ok(report)
}

// ---- input digests ----

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct InputDigests {
    pub source: String,
    pub spec: String,
    pub proof: String,
}

fn collect(root: &Path, dir: &Path, skip: &[&str], out: &mut Vec<(String, PathBuf)>) -> Result<()> {
    let entries = match std::fs::read_dir(dir) {
        Ok(entries) => entries,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e).with_context(|| format!("reading {}", dir.display())),
    };
    for entry in entries {
        let path = entry?.path();
        let kind = std::fs::symlink_metadata(&path)?.file_type();
        let rel = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().replace('\\', "/");
        if kind.is_symlink() {
            bail!("{} is a symlink; proof inputs must be regular files", path.display());
        } else if kind.is_dir() {
            collect(root, &path, skip, out)?;
        } else if !kind.is_file() {
            bail!("{} is not a regular file; proof inputs must be regular files", path.display());
        } else if !skip.contains(&rel.as_str()) {
            out.push((rel, path));
        }
    }
    Ok(())
}

/// Fails when `path` is a symlink (a missing path is fine).
fn no_symlink(path: &Path) -> Result<()> {
    match std::fs::symlink_metadata(path) {
        Ok(m) if m.file_type().is_symlink() => bail!("{} is a symlink; Rattle refuses to follow it", path.display()),
        _ => Ok(()),
    }
}

/// SHA-256 over a directory tree: for each regular file in path order (relative, `/`-separated),
/// the path, a NUL byte, the length as u64 little-endian, then the contents. A missing directory
/// hashes as empty. Symlinks are rejected.
pub fn digest_dir(dir: &Path, skip: &[&str]) -> Result<String> {
    no_symlink(dir)?;
    let mut files = Vec::new();
    collect(dir, dir, skip, &mut files)?;
    files.sort();
    let mut hash = Sha256::new();
    for (rel, path) in files {
        let bytes = std::fs::read(&path).with_context(|| format!("reading {}", path.display()))?;
        hash.update(rel.as_bytes());
        hash.update([0]);
        hash.update((bytes.len() as u64).to_le_bytes());
        hash.update(&bytes);
    }
    Ok(hash.finalize().iter().map(|b| format!("{b:02x}")).collect())
}

/// Digests of the module's current src/, specs/ and proofs/ (minus the run outputs).
pub fn input_digests(dir: &Path) -> Result<InputDigests> {
    Ok(InputDigests {
        source: digest_dir(&dir.join("src"), &[])?,
        spec: digest_dir(&dir.join("specs"), &[])?,
        proof: digest_dir(&dir.join("proofs"), PROOF_OUTPUTS)?,
    })
}

// ---- report ----

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Verdict {
    Pass,
    Fail,
    Stale,
    Unavailable,
    Untrusted,
    Pending,
}

impl Verdict {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Pass => "pass",
            Self::Fail => "fail",
            Self::Stale => "stale",
            Self::Unavailable => "unavailable",
            Self::Untrusted => "untrusted",
            Self::Pending => "pending",
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Inputs {
    pub source_sha256: String,
    pub spec_sha256: String,
    pub proof_sha256: String,
    pub toolchain: String,
    pub options: Vec<String>,
}

/// `proofs/verdict.json` as imported. Inert data: nothing in it is ever executed.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct VerdictFile {
    pub schema_version: u32,
    pub tool: String,
    pub rev: String,
    pub target: String,
    pub verdict: Verdict,
    pub assumptions: Vec<String>,
    pub axioms: Vec<String>,
    pub inputs: Inputs,
}

/// A validated report: the imported claim plus what this host derived from it.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    /// Effective verdict: untrusted, then stale, override the declared one.
    pub verdict: Verdict,
    pub declared: Verdict,
    pub stale: bool,
    pub untrusted: bool,
    pub reasons: Vec<String>,
    pub imported: VerdictFile,
}

impl Report {
    pub fn human(&self) -> String {
        let mut out = format!(
            "Rattle report for //:{} (imported claim, not re-proved here)\n  verdict  {}\n  declared {}\n",
            self.imported.target,
            self.verdict.as_str().to_uppercase(),
            self.declared.as_str()
        );
        for r in &self.reasons {
            out.push_str(&format!("  reason   {r}\n"));
        }
        out
    }
}

fn is_digest(s: &str) -> bool {
    s.len() == 64 && s.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))
}

/// Validate `dir/proofs/verdict.json` strictly and compare it with the current inputs.
pub fn report(dir: &Path) -> Result<Report> {
    let path = dir.join("proofs/verdict.json");
    let text = std::fs::read_to_string(&path)
        .with_context(|| format!("reading {} (run `forge rattle check` on a runner first)", path.display()))?;
    let file: VerdictFile =
        serde_json::from_str(&text).with_context(|| format!("{} is not a valid verdict file", path.display()))?;
    if file.schema_version != 1 {
        bail!("{}: schemaVersion {} is not supported (expected 1)", path.display(), file.schema_version);
    }
    if file.tool != "rattle" {
        bail!("{}: tool must be \"rattle\", not {:?}", path.display(), file.tool);
    }
    for (key, value) in [
        ("sourceSha256", &file.inputs.source_sha256),
        ("specSha256", &file.inputs.spec_sha256),
        ("proofSha256", &file.inputs.proof_sha256),
    ] {
        if !is_digest(value) {
            bail!("{}: inputs.{key} must be 64 lowercase hex characters", path.display());
        }
    }
    let current = input_digests(dir)?;
    let mut reasons = Vec::new();
    let mut stale = false;
    for (what, recorded, now) in [
        ("source (src/)", &file.inputs.source_sha256, &current.source),
        ("spec (specs/)", &file.inputs.spec_sha256, &current.spec),
        ("proof (proofs/)", &file.inputs.proof_sha256, &current.proof),
    ] {
        if recorded != now {
            stale = true;
            reasons.push(format!("{what} changed since the verdict was recorded"));
        }
    }
    let mut untrusted = false;
    if !file.axioms.is_empty() {
        untrusted = true;
        reasons.push(format!("axioms present: {}", file.axioms.join(", ")));
    }
    for option in &file.inputs.options {
        if option.contains("--unproved") || option.contains(".dev") {
            untrusted = true;
            reasons.push(format!("option {option:?} marks an unproved or development build"));
        }
    }
    let verdict = if untrusted {
        Verdict::Untrusted
    } else if stale {
        Verdict::Stale
    } else {
        file.verdict
    };
    Ok(Report { verdict, declared: file.verdict, stale, untrusted, reasons, imported: file })
}

// ---- check ----

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum RunStatus {
    Success,
    Failed(Option<i32>),
    TimedOut,
}

/// Runs the proof build. [`Bazel`] is the real one; tests use fakes.
pub trait Runner {
    /// Build the target in `module`, writing all output to `log`.
    fn run(&self, module: &Path, log: &Path) -> Result<RunStatus>;
}

/// `bazel build //:remaining_budget` with the toolchain in the action environment.
pub struct Bazel {
    pub program: PathBuf,
    pub toolchain: PathBuf,
    pub timeout: Duration,
}

/// Arguments after the program name. Never includes `--unproved`.
pub fn build_args(toolchain: &str) -> Vec<String> {
    vec!["build".into(), format!("//:{TARGET}"), format!("--action_env=RATTLE_TOOLCHAIN={toolchain}")]
}

impl Runner for Bazel {
    fn run(&self, module: &Path, log: &Path) -> Result<RunStatus> {
        let file = std::fs::File::create(log).with_context(|| format!("creating {}", log.display()))?;
        let mut child = Command::new(&self.program)
            .args(build_args(&self.toolchain.display().to_string()))
            .current_dir(module)
            .stdin(Stdio::null())
            .stdout(file.try_clone()?)
            .stderr(file)
            .spawn()
            .with_context(|| format!("starting {}", self.program.display()))?;
        let started = Instant::now();
        loop {
            if let Some(status) = child.try_wait()? {
                return Ok(if status.success() { RunStatus::Success } else { RunStatus::Failed(status.code()) });
            }
            if started.elapsed() > self.timeout {
                let _ = child.kill();
                let _ = child.wait();
                return Ok(RunStatus::TimedOut);
            }
            std::thread::sleep(Duration::from_millis(200));
        }
    }
}

#[derive(Debug)]
pub enum CheckOutcome {
    /// Requirements not met: nothing ran.
    NotRun { reasons: Vec<String>, commands: Vec<String> },
    /// The runner ran. `report` is set when the build succeeded and the verdict validated.
    Ran { status: RunStatus, log: PathBuf, report: Option<Box<Report>> },
}

impl CheckOutcome {
    /// 0 only for an effective pass; [`EXIT_UNAVAILABLE`] when nothing ran; 1 otherwise.
    pub fn exit_code(&self) -> i32 {
        match self {
            Self::NotRun { .. } => EXIT_UNAVAILABLE,
            Self::Ran { report: Some(r), .. } if r.verdict == Verdict::Pass => 0,
            Self::Ran { .. } => 1,
        }
    }
}

/// The commands to reproduce the proof on a runner.
pub fn reproduction(dir: &Path) -> Vec<String> {
    vec![
        "forge rattle doctor".into(),
        format!("cd {}", dir.display()),
        format!("bazel {}", build_args("$RATTLE_TOOLCHAIN").join(" ")),
        format!("forge rattle report {}", dir.display()),
    ]
}

/// Run the proof build if `doctor` is satisfied, then validate the verdict it leaves behind.
pub fn check(dir: &Path, doctor: &Doctor, runner: &dyn Runner) -> Result<CheckOutcome> {
    if !dir.join("MODULE.bazel").is_file() {
        bail!("{} has no MODULE.bazel; scaffold it with `forge rattle init {}`", dir.display(), dir.display());
    }
    if !doctor.ready {
        return Ok(CheckOutcome::NotRun { reasons: doctor.blockers(), commands: reproduction(dir) });
    }
    let log = dir.join("proofs/last-run.log");
    no_symlink(&dir.join("proofs"))?;
    std::fs::create_dir_all(dir.join("proofs"))?;
    // The runner truncates the log: never through a link to some other file.
    no_symlink(&log)?;
    let status = runner.run(dir, &log)?;
    if status != RunStatus::Success {
        return Ok(CheckOutcome::Ran { status, log, report: None });
    }
    if !dir.join("proofs/verdict.json").is_file() {
        bail!("bazel build succeeded but left no proofs/verdict.json, so there is no verdict (log: {})", log.display());
    }
    let report = report(dir)?;
    Ok(CheckOutcome::Ran { status, log, report: Some(Box::new(report)) })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn digest_format_is_pinned() {
        let dir = std::env::temp_dir().join(format!("forge-rattle-digest-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(dir.join("b")).unwrap();
        std::fs::write(dir.join("a.txt"), "x").unwrap();
        std::fs::write(dir.join("b/c.txt"), "yz").unwrap();
        std::fs::write(dir.join("verdict.json"), "{}").unwrap();
        let mut expected = Sha256::new();
        for (path, body) in [("a.txt", "x"), ("b/c.txt", "yz")] {
            expected.update(path);
            expected.update([0]);
            expected.update((body.len() as u64).to_le_bytes());
            expected.update(body);
        }
        let expected: String = expected.finalize().iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(digest_dir(&dir, &["verdict.json"]).unwrap(), expected);
        assert_eq!(
            digest_dir(&dir.join("missing"), &[]).unwrap(),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn build_args_never_skip_proofs() {
        assert!(build_args("/t").iter().all(|a| !a.contains("unproved")));
        assert!(reproduction(Path::new("m")).iter().all(|a| !a.contains("unproved")));
    }

    #[test]
    fn every_rattle_template_has_the_header() {
        for (rel, body) in files(None) {
            if rel.ends_with(".rt") || rel.ends_with(".bazel") {
                assert!(body.contains(&template_header("")[1..]), "{rel}");
            }
        }
    }
}
