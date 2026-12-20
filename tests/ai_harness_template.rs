//! `forge new -t ai-harness` writes the Document Router example, model bytes included.
use std::process::{Command, Output};

use sha2::{Digest, Sha256};

fn forge(args: &[&str]) -> Output {
    Command::new(env!("CARGO_BIN_EXE_forge")).args(args).output().unwrap()
}

#[test]
fn ai_harness_template_writes_the_model_byte_exact() {
    let dir = std::env::temp_dir().join(format!("forge-ai-harness-template-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let result = forge(&["new", dir.to_str().unwrap(), "--template", "ai-harness"]);
    assert!(result.status.success(), "{}", String::from_utf8_lossy(&result.stderr));
    let stdout = String::from_utf8_lossy(&result.stdout);
    for command in ["npm ci", "npm test", "forge build --target single-html --offline"] {
        assert!(stdout.contains(command), "{stdout}");
    }
    for rel in [
        "README.md",
        "package.json",
        "package-lock.json",
        "forge.config.json",
        "tsconfig.json",
        "app/page.tsx",
        "app/layout.tsx",
        "app/router.worker.ts",
        "app/_harness/router-core.js",
        "test/parity.test.mjs",
        "test/built.test.mjs",
        "tools/train.py",
        "AGENTS.md",
        ".gitignore",
    ] {
        assert!(dir.join(rel).is_file(), "missing {rel}");
    }
    for rel in ["node_modules", "dist", ".forge"] {
        assert!(!dir.join(rel).exists(), "{rel} must not be scaffolded");
    }
    let manifest: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(dir.join("model/model-manifest.json")).unwrap()).unwrap();
    let artifacts = manifest["artifacts"].as_object().unwrap();
    assert!(artifacts.contains_key("model.onnx"));
    for (name, sha) in artifacts {
        let bytes = std::fs::read(dir.join("model").join(name)).unwrap();
        let digest: String = Sha256::digest(&bytes).iter().map(|b| format!("{b:02x}")).collect();
        assert_eq!(&digest, sha, "model/{name} differs from model-manifest.json");
    }
    std::fs::remove_dir_all(dir).unwrap();
}
