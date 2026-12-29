//! `forge linux`: doctor, list and `add busybox --embed` on temp projects.
//!
//! FIXTURES: `node_modules/unkernel` here is a fake tree written by the tests (a package.json and
//! a 55-byte `dist/unkernel.wasm` that starts with the wasm magic and is not a kernel), and the
//! Alpine image is 25 bytes of text. Nothing is downloaded and no guest boots in these tests.
use std::{
    path::{Path, PathBuf},
    process::{Command, Output},
};

const PINNED: &str = "0.3.0-261211-8c60aa6";
const FAKE_WASM: &[u8] = b"\0asm\x01\0\0\0FAKE-UNKERNEL-FIXTURE (test data, not a kernel)";
// sha256sum of FAKE_WASM and FAKE_EROFS, computed outside the code under test.
const FAKE_WASM_SHA: &str = "a60403aa52f1364eabc9b27f03edb8ec60ff561ca4ce88ed9ffb1fd3ab5f0c18";
const FAKE_EROFS: &[u8] = b"FAKE-ALPINE-EROFS-FIXTURE";
const FAKE_EROFS_SHA: &str = "a6244b1243a5dad39395c5ddce34a8258817f573b512048b53dda6949540bb79";

fn temp(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!("forge-linux-{name}-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

/// A project with a fake `node_modules/unkernel` of `version` (labelled fixture).
fn project(name: &str, version: Option<&str>) -> PathBuf {
    let dir = temp(name);
    std::fs::write(dir.join("package.json"), "{\"name\":\"fixture\",\"private\":true}").unwrap();
    if let Some(version) = version {
        let pkg = dir.join("node_modules/unkernel");
        std::fs::create_dir_all(pkg.join("dist")).unwrap();
        std::fs::write(pkg.join("package.json"), format!("{{\"name\":\"unkernel\",\"version\":\"{version}\"}}"))
            .unwrap();
        std::fs::write(pkg.join("dist/unkernel.wasm"), FAKE_WASM).unwrap();
    }
    dir
}

fn forge(cwd: &Path, args: &[&str], envs: &[(&str, &Path)]) -> Output {
    let mut command = Command::new(env!("CARGO_BIN_EXE_forge"));
    command.args(args).current_dir(cwd).env_remove("UNKERNEL_CACHE_DIR");
    for (k, v) in envs {
        command.env(k, v);
    }
    command.output().unwrap()
}

fn stdout(output: &Output) -> String {
    assert!(
        output.status.success(),
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    String::from_utf8_lossy(&output.stdout).into_owned()
}

fn json(output: &Output) -> serde_json::Value {
    let text = stdout(output);
    serde_json::from_str(&text).unwrap_or_else(|e| panic!("{e}: {text}"))
}

fn failure(output: &Output) -> String {
    assert!(!output.status.success(), "expected failure: {}", String::from_utf8_lossy(&output.stdout));
    String::from_utf8_lossy(&output.stderr).into_owned()
}

#[test]
fn add_busybox_embed_writes_the_lock_and_is_idempotent() {
    let dir = project("add", Some(PINNED));
    let first = stdout(&forge(&dir, &["linux", "add", "busybox", "--embed", "."], &[]));
    assert!(first.contains("wrote") && first.contains("linux.lock.json"), "{first}");
    assert!(first.contains(FAKE_WASM_SHA), "the preview shows the digest: {first}");
    let text = std::fs::read_to_string(dir.join("linux.lock.json")).unwrap();
    let lock: serde_json::Value = serde_json::from_str(&text).unwrap();
    assert_eq!(lock["schemaVersion"], 1);
    assert_eq!(lock["distro"], "busybox");
    assert_eq!(lock["arch"], "aarch64");
    assert_eq!(lock["mode"], "embedded");
    assert_eq!(lock["unkernel"]["version"], PINNED);
    assert_eq!(lock["unkernel"]["file"], "node_modules/unkernel/dist/unkernel.wasm");
    assert_eq!(lock["unkernel"]["bytes"], 55);
    assert_eq!(lock["unkernel"]["sha256"], FAKE_WASM_SHA);
    assert!(lock["licence"].as_str().unwrap().contains("GPL-2.0"));

    let second = stdout(&forge(&dir, &["linux", "add", "busybox", "--embed", "."], &[]));
    assert!(second.contains("unchanged"), "{second}");
    assert_eq!(std::fs::read_to_string(dir.join("linux.lock.json")).unwrap(), text, "byte-identical rewrite");

    // A different kernel file is a different lock.
    std::fs::write(dir.join("node_modules/unkernel/dist/unkernel.wasm"), b"\0asm\x01\0\0\0other").unwrap();
    let third = stdout(&forge(&dir, &["linux", "add", "busybox", "--embed", "."], &[]));
    assert!(third.contains("wrote"), "{third}");
    assert_ne!(std::fs::read_to_string(dir.join("linux.lock.json")).unwrap(), text);
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn add_without_the_package_names_the_install_command_and_writes_nothing() {
    let dir = project("missing", None);
    let err = failure(&forge(&dir, &["linux", "add", "busybox", "--embed", "."], &[]));
    assert!(err.contains(&format!("run npm install unkernel@{PINNED}")), "{err}");
    assert!(!dir.join("linux.lock.json").exists());
    std::fs::remove_dir_all(dir).unwrap();
}

#[test]
fn add_refuses_another_version_other_distros_and_a_missing_mode() {
    let dir = project("refuse", Some("0.2.9"));
    let err = failure(&forge(&dir, &["linux", "add", "busybox", "--embed", "."], &[]));
    assert!(err.contains("0.2.9") && err.contains(PINNED), "{err}");

    let dir2 = project("refuse2", Some(PINNED));
    let err = failure(&forge(&dir2, &["linux", "add", "alpine", "--embed", "."], &[]));
    assert!(err.contains("local image") && err.contains("never downloads"), "{err}");
    let err = failure(&forge(&dir2, &["linux", "add", "busybox", "."], &[]));
    assert!(err.contains("--embed"), "{err}");
    let err = failure(&forge(&dir2, &["linux", "add", "minix", "--embed", "."], &[]));
    assert!(err.contains("busybox"), "names the known distros: {err}");
    assert!(!dir.join("linux.lock.json").exists() && !dir2.join("linux.lock.json").exists());
    for d in [dir, dir2] {
        std::fs::remove_dir_all(d).unwrap();
    }
}

#[test]
fn list_reports_the_embedded_base_and_local_images() {
    let dir = project("list", Some(PINNED));
    let cache = temp("cache");
    let images = cache.join(format!("v{PINNED}"));
    std::fs::create_dir_all(&images).unwrap();
    std::fs::write(images.join("alpine.erofs"), FAKE_EROFS).unwrap();

    let report = json(&forge(&dir, &["linux", "list", "--json", "."], &[("UNKERNEL_CACHE_DIR", &cache)]));
    assert_eq!(report["schemaVersion"], 1);
    assert_eq!(report["unkernel"]["pinned"], PINNED);
    assert_eq!(report["unkernel"]["installed"], PINNED);
    let distros = report["distros"].as_array().unwrap();
    let names: Vec<&str> = distros.iter().map(|d| d["name"].as_str().unwrap()).collect();
    assert_eq!(names, ["busybox", "alpine", "debian"]);
    for d in distros {
        let mut keys: Vec<&String> = d.as_object().unwrap().keys().collect();
        keys.sort();
        assert_eq!(keys, ["arch", "bytes", "cached", "family", "licence", "modes", "name", "path", "sha256"], "{d}");
        assert_eq!(d["arch"], "aarch64");
    }
    let (busybox, alpine, debian) = (&distros[0], &distros[1], &distros[2]);
    assert_eq!(busybox["modes"], serde_json::json!(["embedded"]));
    assert_eq!(busybox["cached"], true);
    assert_eq!(busybox["bytes"], 55);
    assert_eq!(busybox["sha256"], FAKE_WASM_SHA);
    assert!(busybox["licence"].as_str().unwrap().contains("GPL-2.0"));
    assert_eq!(alpine["modes"], serde_json::json!(["local-image"]));
    assert_eq!(alpine["cached"], true);
    assert_eq!(alpine["bytes"], 25);
    assert_eq!(alpine["sha256"], FAKE_EROFS_SHA);
    assert_eq!(debian["cached"], false);
    assert!(debian["bytes"].is_null() && debian["sha256"].is_null());

    let human = stdout(&forge(&dir, &["linux", "list", "."], &[("UNKERNEL_CACHE_DIR", &cache)]));
    assert!(human.contains("busybox") && human.contains("embedded") && human.contains("local-image"), "{human}");

    // Without the package the base is listed but not cached.
    let bare = project("list-bare", None);
    let report = json(&forge(&bare, &["linux", "list", "--json", "."], &[("UNKERNEL_CACHE_DIR", &cache)]));
    assert!(report["unkernel"]["installed"].is_null());
    assert_eq!(report["distros"][0]["cached"], false);
    for d in [dir, bare, cache] {
        std::fs::remove_dir_all(d).unwrap();
    }
}

/// A stand-in `node` that prints `version` (fixture, not Node).
#[cfg(unix)]
fn fake_node(dir: &Path, version: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    let path = dir.join(format!("node-{version}"));
    std::fs::write(&path, format!("#!/bin/sh\necho {version}\n")).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    path
}

#[cfg(unix)]
#[test]
fn doctor_checks_node_jspi_floor_the_package_and_the_lock() {
    let dir = project("doctor", Some(PINNED));
    let check = |report: &serde_json::Value, id: &str| {
        report["checks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|c| c["id"] == id)
            .cloned()
            .unwrap_or_else(|| panic!("no {id}"))
    };
    let new_enough = fake_node(&dir, "v24.24.0");
    let report = json(&forge(&dir, &["linux", "doctor", "--json", "--node", new_enough.to_str().unwrap(), "."], &[]));
    assert_eq!(check(&report, "node")["status"], "ok");
    assert_eq!(check(&report, "unkernel")["status"], "ok");
    assert_eq!(check(&report, "lock")["status"], "missing", "no linux.lock.json yet");
    let browsers = check(&report, "browsers");
    assert_eq!(browsers["status"], "info");
    let detail = browsers["detail"].as_str().unwrap();
    assert!(
        detail.contains("Chrome 137+") && detail.contains("Firefox 153+") && detail.contains("Safari 27+"),
        "{detail}"
    );
    assert!(detail.contains("upstream claim"), "{detail}");

    stdout(&forge(&dir, &["linux", "add", "busybox", "--embed", "."], &[]));
    let report = json(&forge(&dir, &["linux", "doctor", "--json", "--node", new_enough.to_str().unwrap(), "."], &[]));
    assert_eq!(check(&report, "lock")["status"], "ok");
    std::fs::write(dir.join("node_modules/unkernel/dist/unkernel.wasm"), b"\0asm\x01\0\0\0changed").unwrap();
    let report = json(&forge(&dir, &["linux", "doctor", "--json", "--node", new_enough.to_str().unwrap(), "."], &[]));
    let lock = check(&report, "lock");
    assert_eq!(lock["status"], "missing");
    assert!(lock["fix"].as_str().unwrap().contains("forge linux add busybox --embed"), "{lock}");

    let too_old = fake_node(&dir, "v24.19.1");
    let report = json(&forge(&dir, &["linux", "doctor", "--json", "--node", too_old.to_str().unwrap(), "."], &[]));
    let node = check(&report, "node");
    assert_eq!(node["status"], "missing");
    assert!(node["detail"].as_str().unwrap().contains("24.20"), "{node}");

    let bare = project("doctor-bare", None);
    let out = forge(&bare, &["linux", "doctor", "--node", too_old.to_str().unwrap(), "."], &[]);
    let human = stdout(&out);
    assert!(human.contains(&format!("npm install --save-exact unkernel@{PINNED}")), "{human}");
    for d in [dir, bare] {
        std::fs::remove_dir_all(d).unwrap();
    }
}

#[test]
fn standard_builds_and_the_binary_carry_no_linux_payload() {
    let dir = temp("vanilla");
    let app = dir.join("app");
    let out = forge(&dir, &["new", app.to_str().unwrap(), "-t", "vanilla"], &[]);
    stdout(&out);
    stdout(&forge(&app, &["build", "--target", "single-html", "."], &[]));
    let html = std::fs::read(app.join("dist/index.html")).unwrap();
    assert!(!html.is_empty());
    let lower = String::from_utf8_lossy(&html).to_ascii_lowercase();
    assert!(!lower.contains("unkernel"), "a vanilla single HTML names no Linux runtime");
    // The kernel bundle's custom sections are length-prefixed names inside the wasm.
    let binary = std::fs::read(env!("CARGO_BIN_EXE_forge")).unwrap();
    for marker in [&b"\x0funkernel.initrd"[..], &b"\x10unkernel.cmdline"[..], &b"\x11unkernel.datadisk"[..]] {
        assert!(!contains(&html, marker), "html has a kernel section");
        assert!(!contains(&binary, marker), "the forge binary embeds a kernel section");
    }
    std::fs::remove_dir_all(dir).unwrap();
}

fn contains(haystack: &[u8], needle: &[u8]) -> bool {
    haystack.windows(needle.len()).any(|w| w == needle)
}

#[test]
fn mcp_lists_guests_read_only_and_serves_the_linux_doc() {
    use std::io::{BufRead, BufReader, Write};
    let dir = project("mcp", Some(PINNED));
    let mut child = Command::new(env!("CARGO_BIN_EXE_forge"))
        .arg("mcp")
        .current_dir(&dir)
        .env_remove("UNKERNEL_CACHE_DIR")
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::null())
        .spawn()
        .unwrap();
    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = BufReader::new(child.stdout.take().unwrap());
    let mut request = |id: u64, method: &str, params: serde_json::Value| {
        let message = serde_json::json!({ "jsonrpc": "2.0", "id": id, "method": method, "params": params });
        writeln!(stdin, "{message}").unwrap();
        let mut line = String::new();
        stdout.read_line(&mut line).unwrap();
        serde_json::from_str::<serde_json::Value>(&line).unwrap()
    };
    request(1, "initialize", serde_json::json!({ "protocolVersion": "2025-11-25" }));
    let tools = request(2, "tools/list", serde_json::json!({}));
    let tool = tools["result"]["tools"].as_array().unwrap().iter().find(|t| t["name"] == "forge_linux_list").cloned();
    let tool = tool.expect("forge_linux_list is listed");
    assert_eq!(tool["annotations"]["readOnlyHint"], true);
    let reply =
        request(3, "tools/call", serde_json::json!({ "name": "forge_linux_list", "arguments": { "root": "." } }));
    let structured = &reply["result"]["structuredContent"];
    assert_eq!(structured["distros"][0]["name"], "busybox");
    assert_eq!(structured["distros"][0]["sha256"], FAKE_WASM_SHA);
    let doc = request(
        4,
        "tools/call",
        serde_json::json!({ "name": "forge_docs_read", "arguments": { "doc": "linux", "section": "Commands" } }),
    );
    let text = doc["result"]["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("forge linux add busybox --embed"), "{text}");
    drop(stdin);
    child.wait().unwrap();
    std::fs::remove_dir_all(dir).unwrap();
}
