//! Socket-room pinning keys on the decoded, normalized path, so URL aliases that route to
//! the same room also land on the same worker (and see the same module state).

mod common;

use common::*;
use nextrs::routes::pin_key;

const ALIASES: [&str; 4] = ["/api/x/relay", "/api/x/%72elay", "//api/x/relay", "/api/x/relay/"];

#[test]
fn pin_key_normalizes_aliases() {
    for alias in ALIASES {
        assert_eq!(pin_key(alias), "/api/x/relay", "{alias}");
    }
    assert_ne!(pin_key("/api/x/relay"), pin_key("/api/x/other"));
}

#[tokio::test(flavor = "multi_thread")]
async fn url_aliases_of_a_room_share_one_worker() {
    let root = project(
        "pinning",
        &[
            ("app/page.js", "export const render = () => '';"),
            (
                "app/api/x/[room]/route.js",
                "const worker = Math.random().toString(36).slice(2);\n\
                 export const socket = { open(ws) { ws.send(worker); } };\n\
                 export function GET(request, { params }) { return { worker, room: params.room }; }\n",
            ),
            ("forge.config.json", r#"{"server":{"workers":8}}"#),
        ],
    );
    let app = serve(&root).await;
    let mut seen = std::collections::BTreeSet::new();
    for alias in ALIASES {
        for _ in 0..20 {
            let res = get(&app, alias).await;
            assert_eq!(res.status, 200, "{alias}: {}", res.body);
            let v: serde_json::Value = serde_json::from_str(&res.body).unwrap();
            assert_eq!(v["room"], "relay");
            seen.insert(v["worker"].as_str().unwrap().to_string());
        }
    }
    assert_eq!(seen.len(), 1, "all aliases must hit one worker, saw {seen:?}");
    std::fs::remove_dir_all(root).ok();
}
