//! Exercise the commands that fit on a small agent's task card.
use std::process::{Command, Output};

fn forge(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_forge")).args(args).output().unwrap()
}

#[test]
fn cli_can_read_one_workflow_and_rejects_mistyped_names() {
    let result = forge(&["docs", "--read", "workflows", "--section", "Pocket catalog"]);
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    let text = String::from_utf8(result.stdout).unwrap();
    assert!(text.contains("app/catalog.json") && text.contains("forge test"));
    assert!(!text.contains("## Native notes") && text.len() < 2400);

    let result = forge(&["docs", "--read", "workflows", "--outline"]);
    assert!(result.status.success());
    let text = String::from_utf8(result.stdout).unwrap();
    assert!(text.contains("Pocket catalog") && text.contains("Native notes") && !text.contains("app/catalog.json"));

    for args in [
        vec!["docs", "--section", "pocket"],
        vec!["docs", "--read", "workflows", "--section", "typo"],
        vec!["docs", "--read", "workflows", "--outline", "--section", "Pocket catalog"],
    ] {
        assert!(!forge(&args).status.success(), "{args:?}");
    }
}

#[test]
fn pocket_scaffolds_validates_and_builds_without_npm() {
    let dir = std::env::temp_dir().join(format!("forge-pocket-workflow-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let path = dir.to_str().unwrap();
    let result = forge(&["new", path, "--template", "pocket"]);
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    assert!(!String::from_utf8_lossy(&result.stdout).contains("npm install"));
    for args in [vec!["check", path], vec!["test", path], vec!["build", path, "--target", "single-html"]] {
        let result = forge(&args);
        assert!(result.status.success(), "{args:?}: {}", String::from_utf8_lossy(&result.stderr));
    }
    assert_eq!(dir.join("dist").read_dir().unwrap().count(), 1);
    assert!(dir.join("dist/index.html").metadata().unwrap().len() > 1024);
    assert!(!dir.join("node_modules").exists());
    std::fs::write(dir.join("app/catalog.json"), r#"{"title":42,"records":[]}"#).unwrap();
    let result = forge(&["test", path]);
    assert!(!result.status.success(), "invalid user catalog must fail the check");
    let output = format!("{}{}", String::from_utf8_lossy(&result.stdout), String::from_utf8_lossy(&result.stderr));
    assert!(output.contains("title"), "{output}");
    std::fs::remove_dir_all(dir).unwrap();
}
