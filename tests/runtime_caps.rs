//! The sandbox boundary: `server.capabilities` and `security.allowEval` are enforced by the
//! engine and its host ops, not by the JS wrappers, so app code cannot talk its way around them.

mod common;

use std::{collections::HashMap, sync::Arc, time::Duration};

use axum::http::StatusCode;
use common::*;
use nextrs::{
    config::{Capability, Mode, Project, Target},
    runtime::{Limits, Pool, Shared},
};

const PROBE: &str = r#"
import { get } from "forge:cache";
import { publish } from "forge:realtime";

const attempt = async (f) => {
  try {
    await f();
    return "ok";
  } catch (e) {
    return `${e.name}: ${e.message}`;
  }
};

export async function GET(request, ctx) {
  return {
    fetch: await attempt(() => fetch("https://api.test/")),
    cache: await attempt(() => get("k")),
    realtime: await attempt(() => publish("t", "x")),
    env: await attempt(() => ctx.env.SECRET),
    random: await attempt(() => crypto.randomUUID()),
    math: await attempt(() => Math.random()),
    timers: await attempt(() => new Promise((r) => setTimeout(r, 1))),
    interval: await attempt(() => clearInterval(setInterval(() => {}, 1))),
    zeroDelay: await attempt(() => new Promise((r) => setTimeout(r, 0))),
  };
}
"#;

async fn probe(config: &str) -> serde_json::Value {
    let root = project("caps", &[("app/api/probe/route.js", PROBE), ("forge.config.json", config)]);
    let app = serve(&root).await;
    let res = get(&app, "/api/probe").await;
    std::fs::remove_dir_all(root).ok();
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    serde_json::from_str(&res.body).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn undeclared_capabilities_throw_and_declared_ones_work() {
    let denied = |family: &str| format!("CapabilityError: {family} is not declared in server.capabilities");
    let only_cache = probe(r#"{"server":{"capabilities":["cache"]}}"#).await;
    assert_eq!(only_cache["cache"], "ok");
    assert_eq!(only_cache["zeroDelay"], "ok", "zero-delay timers are macrotasks, not timers");
    for (key, family) in [
        ("fetch", "fetch"),
        ("realtime", "realtime"),
        ("env", "env"),
        ("random", "random"),
        ("math", "random"),
        ("timers", "timers"),
        ("interval", "timers"),
    ] {
        assert_eq!(only_cache[key], denied(family), "{key}: {only_cache}");
    }

    let all = probe(r#"{"server":{"capabilities":["fetch","cache","realtime","env","random","timers"]}}"#).await;
    for key in ["cache", "realtime", "env", "random", "math", "timers", "interval"] {
        assert_eq!(all[key], "ok", "{key}: {all}");
    }
    assert!(all["fetch"].as_str().unwrap().contains("server.allowFetch"), "fetch reaches the allowlist: {all}");

    // No `server.capabilities`: everything is allowed, as before.
    let absent = probe(r#"{"server":{}}"#).await;
    for key in ["cache", "realtime", "env", "random", "math", "timers", "interval", "zeroDelay"] {
        assert_eq!(absent[key], "ok", "{key}: {absent}");
    }

    let root = project("caps-typo", &[("forge.config.json", r#"{"server":{"capabilities":["network"]}}"#)]);
    let err = Project::load(&root, Target::Server, Mode::Prod).unwrap_err();
    assert!(format!("{err:#}").contains("unknown variant `network`"), "{err:#}");
    std::fs::remove_dir_all(root).ok();
}

/// A server bundle that grabbed the raw host ops itself, as code that ran before the runtime would.
const CAPTURED: &str = r#"
const host = globalThis.__forge_take_host();
globalThis.__forge_abort = () => {};
globalThis.__forge_socket = () => {};
const attempt = (f) => {
  try {
    f();
    return "ran";
  } catch (e) {
    return `${e.name}: ${e.message}`;
  }
};
globalThis.__forge_dispatch = (id) => {
  const out = {
    fetch: attempt(() => host.fetch(9001, JSON.stringify({ url: "https://x.test/", method: "GET", headers: [] }), null)),
    timer: attempt(() => host.timer(9002, 10)),
    wait: attempt(() => host.wait(9003, 10)),
    cache: attempt(() => host.cacheSet("k", "1", 1000, "")),
    env: attempt(() => host.env("HOME")),
    random: attempt(() => host.random(4)),
    publish: attempt(() => host.publish("t", "x", null)),
    subscribe: attempt(() => host.subscribe(1, "t")),
    wsSend: attempt(() => host.wsSend(1, "x")),
    math: attempt(() => Math.random()),
    forgedOp: attempt(() => host.drain(1.5, id)),
    reusedOp: attempt(() => { host.drain(77, id); host.drain(77, id); }),
  };
  host.head(id, JSON.stringify({ status: 200 }));
  host.write(id, JSON.stringify(out));
  host.end(id);
};
"#;

async fn captured(capabilities: Option<Vec<Capability>>) -> serde_json::Value {
    let limits = Limits {
        memory_bytes: 64 << 20,
        cpu: Duration::from_secs(2),
        timeout: Duration::from_secs(5),
        stack_bytes: 8 << 20,
    };
    let mut shared = Shared::new(CAPTURED, limits, HashMap::new(), vec!["*".into()], false);
    shared.policy.capabilities = capabilities;
    let pool = Pool::start(Arc::new(shared), 1).await.unwrap();
    let reply = pool.dispatch("{}".into(), None).await.unwrap();
    serde_json::from_slice(&reply.body.collect().await).unwrap()
}

#[tokio::test]
async fn the_host_ops_refuse_on_their_own() {
    let none = captured(Some(Vec::new())).await;
    for (key, family) in [
        ("fetch", "fetch"),
        ("timer", "timers"),
        ("wait", "timers"),
        ("cache", "cache"),
        ("env", "env"),
        ("random", "random"),
        ("publish", "realtime"),
        ("subscribe", "realtime"),
        ("wsSend", "realtime"),
        ("math", "random"),
    ] {
        assert_eq!(
            none[key],
            format!("CapabilityError: {family} is not declared in server.capabilities"),
            "{key}: {none}"
        );
    }
    // Op ids are exact integers, used once.
    assert_eq!(none["forgedOp"], "TypeError: invalid op id");
    assert_eq!(none["reusedOp"], "TypeError: op id already in use");

    let cache_only = captured(Some(vec![Capability::Cache])).await;
    assert_eq!(cache_only["cache"], "ran");
    assert_eq!(cache_only["wait"], "ran", "forge:cache's lease back-off comes with the cache family");
    assert!(cache_only["timer"].as_str().unwrap().starts_with("CapabilityError"));

    let all = captured(None).await;
    for key in ["fetch", "timer", "wait", "cache", "env", "random", "publish", "math"] {
        assert_eq!(all[key], "ran", "{key}: {all}");
    }
}

const EVAL: &str = r#"
const attempt = (f) => {
  try {
    return String(f());
  } catch (e) {
    return `${e.name}: ${e.message}`;
  }
};
const name = "ev" + "al";
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const GeneratorFunction = Object.getPrototypeOf(function* () {}).constructor;
const AsyncGeneratorFunction = Object.getPrototypeOf(async function* () {}).constructor;

// Prototype tampering: a replaced global Promise must not see the host's op promises.
const spied = () => {
  const Real = globalThis.Promise;
  let seen = 0;
  globalThis.Promise = class extends Real {
    constructor(executor) {
      super(executor);
      seen++;
    }
  };
  try {
    clearTimeout(setTimeout(() => {}, 5));
  } finally {
    globalThis.Promise = Real;
  }
  return seen;
};

export function GET() {
  return {
    promiseSpy: spied(),
    indirect: attempt(() => globalThis[name]("1 + 1")),
    descriptor: attempt(() => Object.getOwnPropertyDescriptor(globalThis, name).value("2")),
    ctor: attempt(() => (function () {}).constructor("return 3")()),
    reflect: attempt(() => Reflect.construct(Function, ["return 4"])()),
    apply: attempt(() => Reflect.apply(Function.prototype.constructor, null, ["return 5"])()),
    async: attempt(() => typeof AsyncFunction("return 6")),
    generator: attempt(() => typeof GeneratorFunction("yield 7")),
    asyncGenerator: attempt(() => typeof AsyncGeneratorFunction("yield 8")),
    hidden: [globalThis.__host, globalThis.__forge_take_host, globalThis.__forge_resolve, globalThis.__forge_tick, globalThis.__forge_forget].map((v) => typeof v).join(","),
  };
}
"#;

async fn eval_probe(allow_eval: bool) -> serde_json::Value {
    let config = format!(r#"{{"security":{{"allowEval":{allow_eval}}}}}"#);
    let root = project("eval", &[("app/api/eval/route.js", EVAL), ("forge.config.json", &config)]);
    let app = serve(&root).await;
    let res = get(&app, "/api/eval").await;
    std::fs::remove_dir_all(root).ok();
    assert_eq!(res.status, StatusCode::OK, "{}", res.body);
    serde_json::from_str(&res.body).unwrap()
}

#[tokio::test(flavor = "multi_thread")]
async fn eval_and_function_constructors_do_not_exist_at_runtime_unless_allowed() {
    let denied = eval_probe(false).await;
    for key in ["indirect", "descriptor", "ctor", "reflect", "apply", "async", "generator", "asyncGenerator"] {
        assert_eq!(denied[key], "TypeError: eval is not supported", "{key}: {denied}");
    }
    assert_eq!(denied["hidden"], "undefined,undefined,undefined,undefined,undefined", "raw host ops stay out of reach");
    assert_eq!(denied["promiseSpy"], 0, "op promises use the engine's own Promise");

    let allowed = eval_probe(true).await;
    let expect = [
        ("indirect", "2"),
        ("descriptor", "2"),
        ("ctor", "3"),
        ("reflect", "4"),
        ("apply", "5"),
        ("async", "function"),
        ("generator", "function"),
        ("asyncGenerator", "function"),
    ];
    for (key, value) in expect {
        assert_eq!(allowed[key], value, "{key}: {allowed}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn forge_check_reports_undeclared_capabilities() {
    let root = project(
        "caps-check",
        &[
            (
                "app/api/x/route.js",
                "import { cache } from 'forge:cache';\nexport async function GET(req, { env }) { await new Promise((r) => setTimeout(r, 5)); return cache('k', () => fetch('https://a.test/').then((r) => r.json())); }",
            ),
            ("app/page.js", "export const render = () => `<p>${crypto.randomUUID()}</p>`;"),
            ("forge.config.json", r#"{"server":{"capabilities":["cache","fetch"],"allowFetch":["a.test"]}}"#),
        ],
    );
    let project = Project::load(&root, Target::Server, Mode::Prod).unwrap();
    let (_, warnings) = nextrs::build::check(&project).await.unwrap();
    let text = warnings.join("\n");
    assert!(
        text.contains("server.capabilities: uses cache, env, fetch, random, timers; declares cache, fetch"),
        "{text}"
    );
    for family in ["env", "random", "timers"] {
        assert!(
            text.contains(&format!(
                "server code appears to use `{family}`, which server.capabilities does not declare"
            )),
            "{family}: {text}"
        );
    }
    assert!(!text.contains("use `cache`") && !text.contains("use `fetch`"), "{text}");

    // Without `server.capabilities` there is nothing to report.
    std::fs::write(root.join("forge.config.json"), r#"{"server":{"allowFetch":["a.test"]}}"#).unwrap();
    let project = Project::load(&root, Target::Server, Mode::Prod).unwrap();
    let (_, warnings) = nextrs::build::check(&project).await.unwrap();
    assert!(!warnings.iter().any(|w| w.contains("capabilities")), "{warnings:?}");
    std::fs::remove_dir_all(root).ok();
}
