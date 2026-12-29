//! A panic while serving one request must not take the connection, the server or later
//! requests with it.

mod common;

use std::time::Duration;

use common::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};

/// One HTTP/1.1 exchange on `stream`: the response head and body, or what came before EOF.
async fn exchange(stream: &mut tokio::net::TcpStream, path: &str) -> String {
    stream.write_all(format!("GET {path} HTTP/1.1\r\nHost: localhost\r\n\r\n").as_bytes()).await.unwrap();
    let mut buf = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let text = String::from_utf8_lossy(&buf).to_string();
        if let Some(end) = text.find("\r\n\r\n") {
            let len = text[..end]
                .lines()
                .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(|v| v.trim().to_string()))
                .and_then(|v| v.parse::<usize>().ok())
                .unwrap_or(0);
            if buf.len() >= end + 4 + len {
                return text;
            }
        }
        match tokio::time::timeout(Duration::from_secs(10), stream.read(&mut chunk)).await {
            Ok(Ok(n)) if n > 0 => buf.extend_from_slice(&chunk[..n]),
            _ => return String::from_utf8_lossy(&buf).to_string(),
        }
    }
}

/// `export const revalidate = 1e20` (or a literal that overflows to Infinity) used to panic
/// while storing the page, which dropped the connection with no response at all.
#[tokio::test(flavor = "multi_thread")]
async fn a_huge_revalidate_is_served_and_cached() {
    let root = project(
        "panics-revalidate",
        &[
            ("app/big/page.js", "export const revalidate = 1e20;\nexport const render = () => '<p>big page</p>';"),
            ("app/inf/page.js", "export const revalidate = 1e400;\nexport const render = () => '<p>inf page</p>';"),
        ],
    );
    let base = listen(&root).await;
    let addr = base.trim_start_matches("http://");
    let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
    for path in ["/big", "/inf"] {
        let first = exchange(&mut stream, path).await;
        assert!(first.starts_with("HTTP/1.1 200"), "{path}: {first:?}");
        assert!(first.contains("page</p>") && first.to_ascii_lowercase().contains("x-forge-cache: miss"), "{first}");
        let second = exchange(&mut stream, path).await;
        assert!(second.to_ascii_lowercase().contains("x-forge-cache: hit"), "{path}: {second}");
    }
    assert!(exchange(&mut stream, "/health/live").await.ends_with("ok"), "the connection still serves");
    std::fs::remove_dir_all(root).ok();
}
