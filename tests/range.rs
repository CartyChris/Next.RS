//! HTTP single-range requests and conditional/encoding negotiation for static files.

mod common;

use std::io::Write;

use axum::http::{Method, StatusCode};
use common::*;

const TEXT: &str = "0123456789abcdefghijklmnopqrstuvwxyz";

async fn app() -> (std::path::PathBuf, axum::Router) {
    let root = project(
        "range",
        &[
            ("app/page.js", "export const render = () => '<p>hi</p>';"),
            ("public/a.txt", TEXT),
            ("public/empty.txt", ""),
            ("public/plain.txt", "no variants here"),
        ],
    );
    let mut gz = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::default());
    gz.write_all(TEXT.as_bytes()).unwrap();
    std::fs::write(root.join("public/a.txt.gz"), gz.finish().unwrap()).unwrap();
    let big: String = (0..400_000).map(|i| char::from(b'a' + (i % 26) as u8)).collect();
    std::fs::write(root.join("public/big.txt"), big).unwrap();
    let app = serve(&root).await;
    (root, app)
}

async fn range(app: &axum::Router, uri: &str, extra: &[(&str, &str)]) -> Res {
    request(app, Method::GET, uri, extra, "").await
}

#[tokio::test(flavor = "multi_thread")]
async fn single_ranges_and_negotiation() {
    let (root, app) = app().await;
    let len = TEXT.len();

    let full = get(&app, "/a.txt").await;
    assert_eq!(full.status, StatusCode::OK);
    assert_eq!(full.headers["accept-ranges"], "bytes");
    assert_eq!(full.body, TEXT);
    let etag = full.headers["etag"].to_str().unwrap().to_string();
    let modified = full.headers["last-modified"].to_str().unwrap().to_string();

    for (spec, want, cr) in [
        ("bytes=0-4", "01234", format!("bytes 0-4/{len}")),
        ("bytes=10-", &TEXT[10..], format!("bytes 10-{}/{len}", len - 1)),
        ("bytes=-3", "xyz", format!("bytes {}-{}/{len}", len - 3, len - 1)),
        ("bytes=30-999", &TEXT[30..], format!("bytes 30-{}/{len}", len - 1)),
        ("Bytes=1-1", "1", format!("bytes 1-1/{len}")),
    ] {
        let r = range(&app, "/a.txt", &[("range", spec)]).await;
        assert_eq!(r.status, StatusCode::PARTIAL_CONTENT, "{spec}");
        assert_eq!(r.body, want, "{spec}");
        assert_eq!(r.headers["content-range"], cr.as_str(), "{spec}");
        assert_eq!(r.headers["content-length"], want.len().to_string().as_str(), "{spec}");
        assert_eq!(r.headers["accept-ranges"], "bytes");
    }

    // Unsatisfiable.
    for (uri, spec, total) in [
        ("/a.txt", "bytes=36-", len),
        ("/a.txt", "bytes=100-200", len),
        ("/a.txt", "bytes=-0", len),
        ("/empty.txt", "bytes=0-", 0),
        ("/empty.txt", "bytes=-5", 0),
    ] {
        let r = range(&app, uri, &[("range", spec)]).await;
        assert_eq!(r.status, StatusCode::RANGE_NOT_SATISFIABLE, "{uri} {spec}");
        assert_eq!(r.headers["content-range"], format!("bytes */{total}").as_str());
        assert!(r.body.is_empty());
    }

    // Multiple, malformed or unknown-unit ranges are ignored.
    for spec in ["bytes=0-1,5-6", "bytes=5-2", "bytes=abc", "items=0-1", "bytes=", "bytes=-", "bytes=1-2-3"] {
        let r = range(&app, "/a.txt", &[("range", spec)]).await;
        assert_eq!(r.status, StatusCode::OK, "{spec}");
        assert_eq!(r.body, TEXT, "{spec}");
    }

    // If-Range.
    for (validator, want) in [
        (etag.as_str(), StatusCode::PARTIAL_CONTENT),
        (modified.as_str(), StatusCode::PARTIAL_CONTENT),
        ("\"nope\"", StatusCode::OK),
        ("W/\"weak\"", StatusCode::OK),
        ("Sun, 06 Nov 1994 08:49:37 GMT", StatusCode::OK),
    ] {
        let r = range(&app, "/a.txt", &[("range", "bytes=0-1"), ("if-range", validator)]).await;
        assert_eq!(r.status, want, "{validator}");
    }
    let weak = format!("W/{etag}");
    assert_eq!(
        range(&app, "/a.txt", &[("range", "bytes=0-1"), ("if-range", &weak)]).await.status,
        StatusCode::OK,
        "If-Range uses the strong comparison"
    );

    // Conditionals win over Range; 304 keeps ETag and Vary when a compressed variant exists.
    let r = range(&app, "/a.txt", &[("range", "bytes=0-1"), ("if-none-match", &etag)]).await;
    assert_eq!(r.status, StatusCode::NOT_MODIFIED);
    assert_eq!(r.headers["etag"], etag.as_str());
    assert_eq!(r.headers["vary"], "accept-encoding");
    let r = range(&app, "/a.txt", &[("range", "bytes=0-1"), ("if-modified-since", &modified)]).await;
    assert_eq!(r.status, StatusCode::NOT_MODIFIED);
    let r = range(&app, "/a.txt", &[("if-modified-since", "Sun, 06 Nov 1994 08:49:37 GMT")]).await;
    assert_eq!(r.status, StatusCode::OK);
    let plain = get(&app, "/plain.txt").await;
    let plain_tag = plain.headers["etag"].to_str().unwrap().to_string();
    let r = range(&app, "/plain.txt", &[("if-none-match", &plain_tag)]).await;
    assert_eq!(r.status, StatusCode::NOT_MODIFIED);
    assert!(!r.headers.contains_key("vary"), "no variants, no Vary on 304");

    // Range forces identity even if the client accepts gzip.
    let r = range(&app, "/a.txt", &[("range", "bytes=0-4"), ("accept-encoding", "gzip, br")]).await;
    assert_eq!(r.status, StatusCode::PARTIAL_CONTENT);
    assert!(!r.headers.contains_key("content-encoding"));
    assert_eq!(r.body, "01234");

    // q-values: q>0 accepts, q=0 refuses; whitespace and case tolerated.
    for (ae, gz) in [
        ("gzip;q=0.5", true),
        ("GZIP ; Q=0.001", true),
        ("gzip;q=1.0", true),
        ("gzip;q=0", false),
        ("gzip; q=0.000", false),
        ("br, gzip;q=0", false),
        ("deflate", false),
    ] {
        let r = range(&app, "/a.txt", &[("accept-encoding", ae)]).await;
        assert_eq!(r.status, StatusCode::OK);
        assert_eq!(r.headers.get("content-encoding").is_some_and(|v| v == "gzip"), gz, "{ae}");
        assert_eq!(r.headers.contains_key("accept-ranges"), !gz, "{ae}: Accept-Ranges only for identity");
    }

    // Large files: ranges are seeked, not read whole.
    let r = range(&app, "/big.txt", &[("range", "bytes=300000-300009")]).await;
    assert_eq!(r.status, StatusCode::PARTIAL_CONTENT);
    let want: String = (300_000..300_010).map(|i| char::from(b'a' + (i % 26) as u8)).collect();
    assert_eq!(r.body, want);
    assert_eq!(r.headers["content-range"], "bytes 300000-300009/400000");
    let r = range(&app, "/big.txt", &[("range", "bytes=-262145")]).await;
    assert_eq!(r.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(r.body.len(), 262_145);
    assert_eq!(r.headers["content-length"], "262145");

    std::fs::remove_dir_all(root).ok();
}

#[tokio::test(flavor = "multi_thread")]
async fn head_range_has_headers_and_no_body() {
    let (root, app) = app().await;
    let r = request(&app, Method::HEAD, "/a.txt", &[("range", "bytes=2-5")], "").await;
    assert_eq!(r.status, StatusCode::PARTIAL_CONTENT);
    assert_eq!(r.headers["content-length"], "4");
    assert_eq!(r.headers["content-range"], format!("bytes 2-5/{}", TEXT.len()).as_str());
    assert!(r.body.is_empty());
    let r = request(&app, Method::HEAD, "/a.txt", &[], "").await;
    assert_eq!(r.status, StatusCode::OK);
    assert_eq!(r.headers["content-length"], TEXT.len().to_string().as_str());
    assert!(r.body.is_empty());
    std::fs::remove_dir_all(root).ok();
}
