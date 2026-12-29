//! `forge doctor`: per-feature prerequisites with exact fixes, stable JSON, project config checks.
use std::{
    path::{Path, PathBuf},
    process::{Command, Output},
};

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("forge-doctor-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn doctor(cwd: &Path, path: Option<&Path>, args: &[&str]) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_forge"));
    command.arg("doctor").args(args).current_dir(cwd);
    if let Some(path) = path {
        command.env("PATH", path);
    }
    command.output().unwrap()
}

fn json(output: &Output) -> serde_json::Value {
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    serde_json::from_slice(&output.stdout)
        .unwrap_or_else(|e| panic!("{e}: {}", String::from_utf8_lossy(&output.stdout)))
}

fn check<'a>(report: &'a serde_json::Value, feature: &str, id: &str) -> &'a serde_json::Value {
    report["checks"]
        .as_array()
        .unwrap()
        .iter()
        .find(|c| c["feature"] == feature && c["id"] == id)
        .unwrap_or_else(|| panic!("no {feature}/{id} in {report:#}"))
}

#[test]
fn json_report_has_a_stable_shape_and_covers_every_feature() {
    let dir = temp("shape");
    let report = json(&doctor(&dir, None, &["--json"]));
    assert_eq!(report["schemaVersion"], 1);
    assert_eq!(report["tool"], "forge");
    assert_eq!(report["version"], env!("CARGO_PKG_VERSION"));
    assert!(report["platform"].as_str().unwrap().contains('/'));
    assert!(report["project"].is_null(), "no forge.config.json here");
    let checks = report["checks"].as_array().unwrap();
    for c in checks {
        let mut keys: Vec<&String> = c.as_object().unwrap().keys().collect();
        keys.sort();
        assert_eq!(keys, ["detail", "feature", "fix", "id", "required", "status"], "{c}");
        assert!(["ok", "missing", "unsupported"].contains(&c["status"].as_str().unwrap()), "{c}");
        assert!(c["fix"].is_null() == (c["status"] == "ok"), "a fix exactly when not ok: {c}");
    }
    for feature in
        ["core", "wasm", "react", "three", "ai-harness", "python-lab", "course", "browser", "native", "rattle", "linux"]
    {
        assert!(checks.iter().any(|c| c["feature"] == feature), "missing feature {feature}");
    }
    for id in ["node", "unkernel"] {
        let linux = check(&report, "linux", id);
        assert_ne!(linux["status"], "unsupported", "{linux}");
        assert!(!linux["detail"].as_str().unwrap().contains("not available"), "{linux}");
    }

    let human = doctor(&dir, None, &[]);
    assert!(human.status.success());
    let text = String::from_utf8_lossy(&human.stdout);
    assert!(text.contains("rattle") && text.contains("fix:"), "{text}");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn a_missing_tool_is_reported_with_its_fix() {
    let dir = temp("path");
    let empty = dir.join("empty-bin");
    std::fs::create_dir_all(&empty).unwrap();
    let report = json(&doctor(&dir, Some(&empty), &["--json", "--feature", "react"]));
    let checks = report["checks"].as_array().unwrap();
    assert!(checks.iter().all(|c| c["feature"] == "react"), "--feature filters: {report:#}");
    let node = check(&report, "react", "node");
    assert_eq!(node["status"], "missing");
    assert!(node["fix"].as_str().unwrap().contains("Node.js 22"), "{node}");
    assert_eq!(check(&report, "react", "npm")["status"], "missing");

    let wasm = json(&doctor(&dir, Some(&empty), &["--json", "--feature", "wasm"]));
    let target = check(&wasm, "wasm", "wasm32-unknown-unknown");
    assert_eq!(target["status"], "missing");
    assert!(target["fix"].as_str().unwrap().contains("rustup"), "{target}");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn project_config_errors_surface_before_a_build() {
    let dir = temp("project");
    std::fs::write(dir.join("forge.config.json"), r#"{ "build": { "offline": true } }"#).unwrap();
    let server = json(&doctor(&dir, None, &["--json", "--feature", "core"]));
    assert_eq!(server["project"]["target"], "server");
    let combo = check(&server, "project", "target");
    assert_eq!(combo["status"], "unsupported");
    assert!(combo["detail"].as_str().unwrap().contains("build.offline"), "{combo}");
    assert!(combo["fix"].as_str().unwrap().contains("--target single-html"), "{combo}");
    assert_eq!(check(&server, "project", "config")["status"], "ok");

    let single = json(&doctor(&dir, None, &["--json", "--feature", "core", "--target", "single-html"]));
    assert_eq!(check(&single, "project", "target")["status"], "ok");

    std::fs::write(dir.join("forge.config.json"), r#"{ "outDir": "../escape" }"#).unwrap();
    let invalid = json(&doctor(&dir, None, &["--json", "--feature", "core"]));
    let config = check(&invalid, "project", "config");
    assert_eq!(config["status"], "unsupported");
    assert!(config["detail"].as_str().unwrap().contains("outDir"), "{config}");

    std::fs::write(dir.join("forge.config.json"), "{ not json").unwrap();
    let broken = json(&doctor(&dir, None, &["--json"]));
    assert_eq!(check(&broken, "project", "config")["status"], "unsupported");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn project_dependencies_point_at_npm_ci() {
    let dir = temp("deps");
    std::fs::write(dir.join("forge.config.json"), "{}").unwrap();
    std::fs::write(dir.join("package.json"), r#"{ "dependencies": { "onnxruntime-web": "1.31.1" } }"#).unwrap();
    let report = json(&doctor(&dir, None, &["--json", "--feature", "ai-harness"]));
    let ort = check(&report, "ai-harness", "onnxruntime-web");
    assert_eq!(ort["status"], "missing");
    assert_eq!(ort["fix"], "npm ci");
    let modules = dir.join("node_modules/onnxruntime-web");
    std::fs::create_dir_all(&modules).unwrap();
    std::fs::write(modules.join("package.json"), r#"{ "version": "1.31.1" }"#).unwrap();
    let report = json(&doctor(&dir, None, &["--json", "--feature", "ai-harness"]));
    assert_eq!(check(&report, "ai-harness", "onnxruntime-web")["status"], "ok");
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn linux_reports_the_same_checks_as_forge_linux_doctor() {
    let dir = temp("linux");
    let empty = dir.join("empty-bin");
    std::fs::create_dir_all(&empty).unwrap();
    let report = json(&doctor(&dir, Some(&empty), &["--json", "--feature", "linux"]));
    let checks = report["checks"].as_array().unwrap();
    assert!(checks.iter().all(|c| c["feature"] == "linux"), "{report:#}");
    let node = check(&report, "linux", "node");
    assert_eq!(node["status"], "missing");
    assert!(node["detail"].as_str().unwrap().contains("no node found"), "{node}");
    assert!(node["fix"].as_str().unwrap().contains("24.20"), "{node}");
    let unkernel = check(&report, "linux", "unkernel");
    assert_eq!(unkernel["status"], "missing");
    assert_eq!(unkernel["required"], true);
    assert!(unkernel["fix"].as_str().unwrap().starts_with("npm install --save-exact unkernel@"), "{unkernel}");
    std::fs::remove_dir_all(dir).unwrap();
}
