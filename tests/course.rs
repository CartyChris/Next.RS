//! `forge new -t course` writes the Beacon Course example and prints its next steps.
use std::process::{Command, Output};

fn forge(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_forge")).args(args).output().unwrap()
}

#[test]
fn course_template_writes_the_game_and_its_tests() {
    let dir = std::env::temp_dir().join(format!("forge-course-template-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let path = dir.to_str().unwrap();
    let result = forge(&["new", path, "--template", "course"]);
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    let stdout = String::from_utf8_lossy(&result.stdout);
    assert!(stdout.contains("npm ci") && stdout.contains("npm test"), "{stdout}");
    for rel in [
        "package.json",
        "package-lock.json",
        "forge.config.json",
        "README.md",
        "app/page.js",
        "app/course.css",
        "app/_course/scene.js",
        "app/_course/course.js",
        "app/_course/sim.js",
        "app/_course/save.js",
        "app/_course/camera.js",
        "app/_course/runner.js",
        "app/_course/renderers.js",
        "app/_course/render-iso.js",
        "app/_course/render-three.js",
        "test/scene.test.mjs",
        "test/course.test.mjs",
        "test/sim.test.mjs",
        "test/save.test.mjs",
        "test/camera.test.mjs",
        "test/renderers.test.mjs",
        "test/runner.test.mjs",
        "AGENTS.md",
        ".gitignore",
        ".mcp.json",
    ] {
        assert!(dir.join(rel).is_file(), "missing {rel}");
    }
    let package: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(dir.join("package.json")).unwrap()).unwrap();
    assert_eq!(package["dependencies"]["three"], "0.180.0");
    let lock: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(dir.join("package-lock.json")).unwrap()).unwrap();
    assert_eq!(lock["packages"]["node_modules/three"]["version"], "0.180.0");
    std::fs::remove_dir_all(dir).unwrap();
}
