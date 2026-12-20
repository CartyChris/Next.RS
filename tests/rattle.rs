//! `forge rattle`: doctor, init, check and report. Nothing here runs Rattle or Bazel: the CLI
//! tests run with an empty PATH (so bazel is missing), and the run path uses fake runners
//! (`fake_runner_*`) that write the log and verdict a real runner would. `fixture_*` verdicts are
//! hand-written files, not proof results.

use std::{
    path::{Path, PathBuf},
    process::{Command, Output},
};

use nextrs::rattle::{self, CheckOutcome, Doctor, RunStatus, Runner};
use serde_json::{Value, json};

static COUNTER: std::sync::atomic::AtomicUsize = std::sync::atomic::AtomicUsize::new(0);

fn temp(name: &str) -> PathBuf {
    let n = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let dir = std::env::temp_dir().join(format!("forge-rattle-{name}-{}-{n}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// The forge binary with no bazel on PATH and no toolchain configured.
fn forge(args: &[&str], cwd: &Path) -> Output {
    let empty = temp("path");
    Command::new(env!("CARGO_BIN_EXE_forge"))
        .args(args)
        .current_dir(cwd)
        .env("PATH", &empty)
        .env_remove("RATTLE_TOOLCHAIN")
        .output()
        .unwrap()
}

fn initialized(name: &str) -> PathBuf {
    let dir = temp(name);
    rattle::init(&dir, None).unwrap();
    dir
}

/// Write `proofs/verdict.json` with the module's current input digests.
fn write_verdict(dir: &Path, verdict: &str, axioms: Value, options: Value) -> Value {
    let inputs = rattle::input_digests(dir).unwrap();
    let file = json!({
        "schemaVersion": 1,
        "tool": "rattle",
        "rev": rattle::REV,
        "target": rattle::TARGET,
        "verdict": verdict,
        "assumptions": [],
        "axioms": axioms,
        "inputs": {
            "sourceSha256": inputs.source,
            "specSha256": inputs.spec,
            "proofSha256": inputs.proof,
            "toolchain": "/opt/rattle-toolchain",
            "options": options,
        }
    });
    std::fs::write(dir.join("proofs/verdict.json"), serde_json::to_string_pretty(&file).unwrap()).unwrap();
    file
}

#[test]
fn doctor_json_shape_on_this_host() {
    let dir = temp("doctor");
    let out = forge(&["rattle", "doctor", "--json"], &dir);
    assert_eq!(out.status.code(), Some(0), "doctor always exits 0");
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    let mut keys: Vec<&str> = v.as_object().unwrap().keys().map(String::as_str).collect();
    keys.sort_unstable();
    assert_eq!(keys, ["checks", "ready", "rev", "schemaVersion", "tool"]);
    assert_eq!(v["schemaVersion"], 1);
    assert_eq!(v["tool"], "rattle");
    assert_eq!(v["rev"], rattle::REV);
    assert_eq!(v["ready"], false);
    let ids: Vec<&str> = v["checks"].as_array().unwrap().iter().map(|c| c["id"].as_str().unwrap()).collect();
    assert_eq!(ids, ["arch", "avx2", "bazel", "toolchain", "memory"]);
    for c in v["checks"].as_array().unwrap() {
        let mut keys: Vec<&str> = c.as_object().unwrap().keys().map(String::as_str).collect();
        keys.sort_unstable();
        assert_eq!(keys, ["detail", "fix", "id", "required", "status"], "{c}");
        assert!(["ok", "missing", "unsupported"].contains(&c["status"].as_str().unwrap()), "{c}");
        assert_eq!(c["fix"].is_null(), c["status"] == "ok", "a fix exactly when not ok: {c}");
    }
    let bazel = &v["checks"][2];
    assert_eq!(bazel["status"], "missing");
    assert_eq!(v["checks"][3]["status"], "missing", "no toolchain configured");
    // Human output too.
    let out = forge(&["rattle", "doctor"], &dir);
    assert_eq!(out.status.code(), Some(0));
    assert!(String::from_utf8_lossy(&out.stdout).contains("bazel"));
}

#[test]
fn init_writes_the_tree_and_is_idempotent() {
    let dir = temp("init");
    let out = forge(&["rattle", "init", "module"], &dir);
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    let module = dir.join("module");
    for f in [
        "MODULE.bazel",
        "BUILD.bazel",
        "src/main.rt",
        "specs/remaining_budget.md",
        "specs/false_contract.md",
        "proofs/README.md",
    ] {
        assert!(module.join(f).is_file(), "{f}");
    }
    let rt = std::fs::read_to_string(module.join("src/main.rt")).unwrap();
    assert!(rt.contains(&format!(
        "Template: not checked against upstream rattle {}; replace with the upstream guide's syntax before running",
        rattle::REV
    )));
    let build = std::fs::read_to_string(module.join("BUILD.bazel")).unwrap();
    assert!(build.contains("rattle_binary") && build.contains("name = \"remaining_budget\""));
    let m = std::fs::read_to_string(module.join("MODULE.bazel")).unwrap();
    assert!(m.contains(rattle::REV));
    let spec = std::fs::read_to_string(module.join("specs/remaining_budget.md")).unwrap();
    assert!(spec.contains("max(0, capacity - usage - reserve)") && spec.contains("saturating"));

    // Again: everything identical, nothing written.
    let report = rattle::init(&module, None).unwrap();
    assert!(report.written.is_empty());
    assert_eq!(report.skipped.len(), 6);

    // A changed file is never overwritten, and nothing else is written either.
    std::fs::write(module.join("src/main.rt"), "// mine\n").unwrap();
    std::fs::remove_file(module.join("proofs/README.md")).unwrap();
    let e = rattle::init(&module, None).unwrap_err().to_string();
    assert!(e.contains("src/main.rt"), "{e}");
    assert!(!module.join("proofs/README.md").exists());
    assert_eq!(std::fs::read_to_string(module.join("src/main.rt")).unwrap(), "// mine\n");
    let out = forge(&["rattle", "init", "module"], &dir);
    assert!(!out.status.success());
}

#[test]
fn init_resolves_the_toolchain_placeholder() {
    let dir = temp("toolchain");
    rattle::init(&dir, Some(Path::new("/opt/rattle-toolchain"))).unwrap();
    let m = std::fs::read_to_string(dir.join("MODULE.bazel")).unwrap();
    assert!(m.contains("/opt/rattle-toolchain"));
    assert!(!m.contains(rattle::TOOLCHAIN_PLACEHOLDER));
    let plain = initialized("placeholder");
    assert!(std::fs::read_to_string(plain.join("MODULE.bazel")).unwrap().contains(rattle::TOOLCHAIN_PLACEHOLDER));
}

#[test]
fn check_exits_3_with_not_run_when_bazel_is_missing() {
    let dir = initialized("check");
    let out = forge(&["rattle", "check", dir.to_str().unwrap()], &dir);
    assert_eq!(out.status.code(), Some(rattle::EXIT_UNAVAILABLE));
    let stdout = String::from_utf8_lossy(&out.stdout);
    assert!(stdout.contains("NOT RUN: "), "{stdout}");
    assert!(stdout.contains("bazel"), "{stdout}");
    let commands: Vec<&str> = stdout.lines().filter(|l| l.trim_start().starts_with("$ ")).collect();
    assert!(commands.iter().any(|l| l.contains("bazel build //:remaining_budget")), "{stdout}");
    assert!(commands.iter().all(|l| !l.contains("unproved")), "{stdout}");
    assert!(!dir.join("proofs/last-run.log").exists(), "nothing ran");
}

#[test]
fn fixture_pass_report() {
    let dir = initialized("pass");
    write_verdict(&dir, "pass", json!([]), json!([]));
    let r = rattle::report(&dir).unwrap();
    assert_eq!(r.verdict, rattle::Verdict::Pass);
    assert!(!r.stale && !r.untrusted && r.reasons.is_empty(), "{:?}", r.reasons);
    let out = forge(&["rattle", "report", dir.to_str().unwrap(), "--json"], &dir);
    assert!(out.status.success());
    let v: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(v["verdict"], "pass");
    assert_eq!(v["imported"]["tool"], "rattle");
}

#[test]
fn fixture_stale_after_editing_src() {
    let dir = initialized("stale");
    write_verdict(&dir, "pass", json!([]), json!([]));
    std::fs::write(dir.join("src/main.rt"), "// edited after the proof\n").unwrap();
    let r = rattle::report(&dir).unwrap();
    assert_eq!(r.verdict, rattle::Verdict::Stale);
    assert!(r.stale);
    assert!(r.reasons.iter().any(|x| x.contains("source")), "{:?}", r.reasons);
    let out = forge(&["rattle", "report", dir.to_str().unwrap()], &dir);
    assert!(!out.status.success(), "only a pass exits 0");
    assert!(String::from_utf8_lossy(&out.stdout).contains("STALE"));
}

#[test]
fn fixture_untrusted_axioms_or_unproved() {
    let dir = initialized("axioms");
    write_verdict(&dir, "pass", json!(["admit_overflow"]), json!([]));
    let r = rattle::report(&dir).unwrap();
    assert_eq!(r.verdict, rattle::Verdict::Untrusted);
    assert!(r.reasons.iter().any(|x| x.contains("axiom")), "{:?}", r.reasons);

    let dir = initialized("unproved");
    write_verdict(&dir, "pass", json!([]), json!(["--unproved"]));
    assert_eq!(rattle::report(&dir).unwrap().verdict, rattle::Verdict::Untrusted);

    let dir = initialized("dev");
    write_verdict(&dir, "pass", json!([]), json!(["--toolchain=rattle-0.1.dev3"]));
    assert_eq!(rattle::report(&dir).unwrap().verdict, rattle::Verdict::Untrusted);
}

#[test]
fn fixture_malformed_unknown_key_is_an_error() {
    let dir = initialized("malformed");
    let mut v = write_verdict(&dir, "pass", json!([]), json!([]));
    v["proved"] = json!(true);
    std::fs::write(dir.join("proofs/verdict.json"), v.to_string()).unwrap();
    let e = format!("{:#}", rattle::report(&dir).unwrap_err());
    assert!(e.contains("proved"), "{e}");

    v.as_object_mut().unwrap().remove("proved");
    v["inputs"]["extra"] = json!("x");
    std::fs::write(dir.join("proofs/verdict.json"), v.to_string()).unwrap();
    assert!(rattle::report(&dir).is_err());

    v["inputs"].as_object_mut().unwrap().remove("extra");
    v["tool"] = json!("other");
    std::fs::write(dir.join("proofs/verdict.json"), v.to_string()).unwrap();
    assert!(rattle::report(&dir).is_err());

    v["tool"] = json!("rattle");
    v["inputs"]["sourceSha256"] = json!("not-a-digest");
    std::fs::write(dir.join("proofs/verdict.json"), v.to_string()).unwrap();
    assert!(rattle::report(&dir).is_err());

    let out = forge(&["rattle", "report", dir.to_str().unwrap()], &dir);
    assert!(!out.status.success());
}

/// Writes the log and (optionally) a verdict, as a real runner would after a Bazel run.
struct FakeRunner {
    status: RunStatus,
    verdict: Option<&'static str>,
}

impl Runner for FakeRunner {
    fn run(&self, module: &Path, log: &Path) -> anyhow::Result<RunStatus> {
        std::fs::write(log, "fake runner: no bazel ran\n")?;
        if let Some(v) = self.verdict {
            write_verdict(module, v, json!([]), json!([]));
        }
        Ok(self.status.clone())
    }
}

fn ready() -> Doctor {
    Doctor::ready_for_tests(PathBuf::from("/fake/bazel"), PathBuf::from("/fake/toolchain"))
}

#[test]
fn fake_runner_pass() {
    let dir = initialized("fake-pass");
    let outcome =
        rattle::check(&dir, &ready(), &FakeRunner { status: RunStatus::Success, verdict: Some("pass") }).unwrap();
    assert_eq!(outcome.exit_code(), 0);
    assert!(dir.join("proofs/last-run.log").is_file());
    match outcome {
        CheckOutcome::Ran { report: Some(r), .. } => assert_eq!(r.verdict, rattle::Verdict::Pass),
        other => panic!("{other:?}"),
    }
}

#[test]
fn fake_runner_fail() {
    let dir = initialized("fake-fail-verdict");
    let outcome =
        rattle::check(&dir, &ready(), &FakeRunner { status: RunStatus::Success, verdict: Some("fail") }).unwrap();
    assert_eq!(outcome.exit_code(), 1);

    let dir = initialized("fake-fail-build");
    let outcome =
        rattle::check(&dir, &ready(), &FakeRunner { status: RunStatus::Failed(Some(1)), verdict: None }).unwrap();
    assert_eq!(outcome.exit_code(), 1);
    assert!(matches!(outcome, CheckOutcome::Ran { report: None, .. }));

    let dir = initialized("fake-timeout");
    let outcome = rattle::check(&dir, &ready(), &FakeRunner { status: RunStatus::TimedOut, verdict: None }).unwrap();
    assert_eq!(outcome.exit_code(), 1);

    // A successful build without a verdict file is an error, never a pass.
    let dir = initialized("fake-no-verdict");
    assert!(rattle::check(&dir, &ready(), &FakeRunner { status: RunStatus::Success, verdict: None }).is_err());
}

#[test]
fn fake_runner_not_called_when_unavailable() {
    struct Panics;
    impl Runner for Panics {
        fn run(&self, _: &Path, _: &Path) -> anyhow::Result<RunStatus> {
            panic!("must not run")
        }
    }
    let dir = initialized("unavailable");
    let doctor = rattle::doctor(Some(Path::new("/definitely/missing/toolchain")));
    assert!(!doctor.ready, "a missing toolchain path is never ready");
    let outcome = rattle::check(&dir, &doctor, &Panics).unwrap();
    assert_eq!(outcome.exit_code(), rattle::EXIT_UNAVAILABLE);
    assert!(matches!(outcome, CheckOutcome::NotRun { .. }));
}

#[test]
fn mcp_rattle_report_tool_is_read_only() {
    use std::io::{BufRead, BufReader, Write};
    let dir = initialized("mcp");
    write_verdict(&dir, "pass", json!([]), json!(["--unproved"]));
    let before = std::fs::read(dir.join("proofs/verdict.json")).unwrap();
    let mut child = Command::new(env!("CARGO_BIN_EXE_forge"))
        .arg("mcp")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut call = |id: u64, method: &str, params: Value| {
        writeln!(stdin, "{}", json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params })).unwrap();
        let mut line = String::new();
        stdout.read_line(&mut line).unwrap();
        serde_json::from_str::<Value>(&line).unwrap()
    };
    let tools = call(1, "tools/list", json!({}));
    let tool =
        tools["result"]["tools"].as_array().unwrap().iter().find(|t| t["name"] == "forge_rattle_report").cloned();
    let tool = tool.expect("forge_rattle_report listed");
    assert_eq!(tool["annotations"]["readOnlyHint"], true);
    let reply = call(2, "tools/call", json!({ "name": "forge_rattle_report", "arguments": { "dir": dir } }));
    let result = &reply["result"];
    assert_ne!(result["isError"], true, "{reply}");
    assert_eq!(result["structuredContent"]["verdict"], "untrusted");
    assert_eq!(result["structuredContent"]["declared"], "pass");
    let docs = call(3, "tools/call", json!({ "name": "forge_docs_read", "arguments": { "doc": "rattle" } }));
    assert_ne!(docs["result"]["isError"], true, "{docs}");
    let missing =
        call(4, "tools/call", json!({ "name": "forge_rattle_report", "arguments": { "dir": temp("mcp-empty") } }));
    assert_eq!(missing["result"]["isError"], true, "{missing}");
    let _ = child.kill();
    let _ = child.wait();
    assert_eq!(std::fs::read(dir.join("proofs/verdict.json")).unwrap(), before);
}

#[cfg(unix)]
mod links {
    use super::*;
    use std::os::unix::fs::symlink;

    struct Panics;
    impl Runner for Panics {
        fn run(&self, _: &Path, _: &Path) -> anyhow::Result<RunStatus> {
            panic!("must not run")
        }
    }

    /// `input_digests` on another thread, so a read that would block (a FIFO) fails the test instead of hanging it.
    fn digests(dir: &Path) -> anyhow::Result<rattle::InputDigests> {
        let (tx, rx) = std::sync::mpsc::channel();
        let dir = dir.to_path_buf();
        std::thread::spawn(move || tx.send(rattle::input_digests(&dir)).ok());
        rx.recv_timeout(std::time::Duration::from_secs(5)).expect("input_digests blocked")
    }

    #[test]
    fn symlinked_input_roots_are_rejected() {
        for root in ["src", "specs", "proofs"] {
            let dir = initialized(&format!("link-root-{root}"));
            let elsewhere = temp(&format!("link-target-{root}"));
            std::fs::write(elsewhere.join("x.txt"), "outside").unwrap();
            std::fs::remove_dir_all(dir.join(root)).unwrap();
            symlink(&elsewhere, dir.join(root)).unwrap();
            let err = format!("{:#}", digests(&dir).unwrap_err());
            assert!(err.contains("symlink"), "{root}: {err}");
        }
    }

    #[test]
    fn only_regular_files_are_hashed() {
        let dir = initialized("fifo");
        let fifo = dir.join("specs/pipe");
        assert!(Command::new("mkfifo").arg(&fifo).status().unwrap().success());
        let err = format!("{:#}", digests(&dir).unwrap_err());
        assert!(err.contains("regular file"), "{err}");
    }

    #[test]
    fn check_refuses_a_symlinked_run_log_or_proofs_dir() {
        let dir = initialized("link-log");
        let victim = temp("link-victim").join("keep.txt");
        std::fs::write(&victim, "precious").unwrap();
        symlink(&victim, dir.join("proofs/last-run.log")).unwrap();
        let err = format!("{:#}", rattle::check(&dir, &ready(), &Panics).unwrap_err());
        assert!(err.contains("symlink"), "{err}");
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "precious");

        let dir = initialized("link-proofs");
        let elsewhere = temp("link-proofs-target");
        std::fs::remove_dir_all(dir.join("proofs")).unwrap();
        symlink(&elsewhere, dir.join("proofs")).unwrap();
        let err = format!("{:#}", rattle::check(&dir, &ready(), &Panics).unwrap_err());
        assert!(err.contains("symlink"), "{err}");
        assert!(!elsewhere.join("last-run.log").exists());
    }
}
