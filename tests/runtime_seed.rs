//! Deterministic runs: `FORGE_SEED` seeds randomness and pins the clock epoch in `forge run`,
//! `forge test` and `forge dev`; `forge start` ignores it unless `FORGE_DETERMINISTIC=1`.

mod common;

use std::process::Command;

use common::*;
use nextrs::{
    build,
    config::{Mode, Project, Target},
    server::{App, Server},
};

const SCRIPT: &str = "export default () => ({ math: [Math.random(), Math.random()], uuid: crypto.randomUUID(),\n\
  bytes: Array.from(crypto.getRandomValues(new Uint8Array(4))), now: Date.now(), year: new Date().getUTCFullYear(),\n\
  origin: performance.timeOrigin });";

fn run(dir: &std::path::Path, seed: Option<&str>) -> serde_json::Value {
    let mut cmd = Command::new(env!("CARGO_BIN_EXE_forge"));
    cmd.args(["run", "script.js"]).current_dir(dir).env_remove("FORGE_SEED").env_remove("FORGE_DETERMINISTIC");
    if let Some(s) = seed {
        cmd.env("FORGE_SEED", s);
    }
    let out = cmd.output().unwrap();
    assert!(out.status.success(), "{}", String::from_utf8_lossy(&out.stderr));
    serde_json::from_slice(&out.stdout).unwrap_or_else(|e| panic!("{e}: {}", String::from_utf8_lossy(&out.stdout)))
}

const EPOCH: f64 = 1_735_689_600_000.0;

#[tokio::test(flavor = "multi_thread")]
async fn the_same_seed_gives_the_same_run() {
    let dir = project("seed", &[("script.js", SCRIPT)]);
    let a = run(&dir, Some("42"));
    let b = run(&dir, Some("42"));
    let c = run(&dir, Some("43"));
    for key in ["math", "uuid", "bytes"] {
        assert_eq!(a[key], b[key], "{key} repeats with the same seed");
        assert_ne!(a[key], c[key], "{key} differs with another seed");
    }
    let now = a["now"].as_f64().unwrap();
    assert!((EPOCH..EPOCH + 60_000.0).contains(&now), "clock starts at the fixed epoch: {now}");
    assert_eq!(a["year"], 2025);
    assert_eq!(a["origin"].as_f64(), Some(EPOCH));

    let plain = (run(&dir, None), run(&dir, None));
    assert_ne!(plain.0["math"], plain.1["math"], "unseeded runs stay random");
    assert!(plain.0["year"].as_i64().unwrap() >= 2026, "unseeded runs use the real clock");

    let err = {
        let out = Command::new(env!("CARGO_BIN_EXE_forge"))
            .args(["run", "script.js"])
            .current_dir(&dir)
            .env("FORGE_SEED", "soon")
            .output()
            .unwrap();
        String::from_utf8_lossy(&out.stderr).into_owned()
    };
    assert!(err.contains("FORGE_SEED must be an unsigned integer"), "{err}");

    // A production server ignores the seed unless deterministic mode is asked for.
    let root = project(
        "seed-start",
        &[(
            "app/api/r/route.js",
            "export const GET = () => ({ r: Math.random(), year: new Date().getUTCFullYear() });",
        )],
    );
    // SAFETY: the only test in this binary; nothing else reads the environment concurrently.
    unsafe { std::env::set_var("FORGE_SEED", "42") };
    let started = |deterministic: bool| {
        let root = root.clone();
        async move {
            // SAFETY: as above.
            unsafe {
                if deterministic {
                    std::env::set_var("FORGE_DETERMINISTIC", "1");
                } else {
                    std::env::remove_var("FORGE_DETERMINISTIC");
                }
            }
            let project = Project::load(&root, Target::Server, Mode::Prod).unwrap();
            let result = build::build(&project).await.unwrap();
            let app = App::new(project, result.manifest, result.server_code).await.unwrap();
            let server = Server::new(false);
            server.set_app(app);
            let res = get(&server.router(), "/api/r").await;
            serde_json::from_str::<serde_json::Value>(&res.body).unwrap()
        }
    };
    let (p1, p2) = (started(false).await, started(false).await);
    assert_ne!(p1["r"], p2["r"], "forge start ignores FORGE_SEED");
    let (d1, d2) = (started(true).await, started(true).await);
    assert_eq!(d1["r"], d2["r"], "FORGE_DETERMINISTIC=1 honours it");
    assert_eq!(d1["year"], 2025);
    std::fs::remove_dir_all(dir).ok();
    std::fs::remove_dir_all(root).ok();
}
