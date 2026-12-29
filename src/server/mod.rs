//! The HTTP front end. One fallback handler routes everything; there is no middleware stack.
//!
//! ```text
//! /health/live, /health/ready     probes
//! /_forge/static/*                hashed client assets (immutable, precompressed)
//! /_forge/data?path=/x            loader data for client navigation (JSON, ETag)
//! /_forge/live, /_forge/live.js   dev live reload
//! /<file with extension>          public/ files
//! page routes                     SSR (streamed) with optional page cache
//! api routes                      any method, streamed responses
//! ```

pub mod dev;
mod files;
pub(crate) use files::mime;
pub mod single;
mod socket;

use std::{
    collections::HashMap,
    net::SocketAddr,
    sync::{Arc, Mutex, MutexGuard, PoisonError, RwLock, RwLockReadGuard, RwLockWriteGuard},
    time::{Duration, Instant},
};

use anyhow::{Context, Result};
use axum::{
    Router,
    body::Body,
    extract::{Request, State},
    http::{HeaderMap, HeaderName, HeaderValue, Method, StatusCode, Uri, header, request::Parts},
    response::{IntoResponse, Response},
};
use base64::Engine as _;
use bytes::Bytes;
use futures_util::FutureExt as _;
use tokio::sync::broadcast;

use crate::{
    build::{
        html,
        manifest::{Manifest, RouteEntry},
    },
    config::Project,
    render::{self, Rendered},
    routes::{self, RouteKind},
    runtime::{DispatchError, Limits, Pool, Shared, lock},
};

// A request that panicked while holding one of these must not fail every later request: each
// value is replaced whole (never left half updated), so the one in the lock is still sound.
fn read<T>(l: &RwLock<T>) -> RwLockReadGuard<'_, T> {
    l.read().unwrap_or_else(PoisonError::into_inner)
}
fn write<T>(l: &RwLock<T>) -> RwLockWriteGuard<'_, T> {
    l.write().unwrap_or_else(PoisonError::into_inner)
}

/// A loaded build: manifest + JS workers + page cache.
pub struct App {
    pub project: Project,
    pub manifest: Manifest,
    pub pool: Pool,
    pages: Arc<PageCache>,
}

impl App {
    pub async fn new(project: Project, manifest: Manifest, server_code: Arc<str>) -> Result<Self> {
        let s = &project.config.server;
        let limits = Limits::from_config(s);
        let mut shared =
            Shared::new(server_code, limits, project.server_env(), s.allow_fetch.clone(), project.mode.is_dev());
        shared.configure(&project, !project.mode.is_dev())?;
        let shared = Arc::new(shared);
        let pages = Arc::new(PageCache::new(s.page_cache_entries));
        let hook_pages = pages.clone();
        *lock(&shared.on_invalidate) = Some(Box::new(move |key: &str| hook_pages.invalidate(key)));
        let pool = Pool::start(shared, s.worker_count()).await?;
        Ok(Self { project, manifest, pool, pages })
    }

    /// Load a production build from `.forge/`.
    pub async fn load(project: Project) -> Result<Self> {
        let out = project.out_dir();
        let manifest = Manifest::load(&out)?;
        if manifest.target != crate::config::Target::Server {
            anyhow::bail!(
                "{} holds a `{}` build; `forge start` serves `server` builds",
                out.display(),
                manifest.target
            );
        }
        let capsule: crate::build::manifest::Capsule =
            serde_json::from_slice(&std::fs::read(out.join("capsule.json")).context("capsule.json missing")?)?;
        if capsule.build_id != manifest.build_id {
            anyhow::bail!("capsule.json and manifest.json are from different builds");
        }
        capsule.verify(&out)?;
        let code = std::fs::read_to_string(out.join(&manifest.server_entry))?;
        Self::new(project, manifest, code.into()).await
    }
}

/// Rendered pages for routes that export `revalidate`, served stale-while-revalidate.
struct PageCache {
    max: usize,
    entries: Mutex<HashMap<String, CachedPage>>,
    refreshing: Mutex<std::collections::HashSet<String>>,
    /// Bumped by every invalidation: a render that started before one must not be stored.
    epoch: std::sync::atomic::AtomicU64,
}

#[derive(Clone)]
struct CachedPage {
    status: u16,
    /// The HTML cut at every occurrence of the nonce it was rendered with. A hit joins the
    /// pieces with a fresh nonce, so no two responses share one.
    body: Vec<Bytes>,
    /// The CSP header cut the same way.
    csp: Option<Vec<String>>,
    stored: Instant,
    ttl: Duration,
}

impl CachedPage {
    fn new(status: u16, body: &Bytes, csp: Option<&str>, nonce: &str, ttl: Duration) -> Self {
        Self {
            status,
            body: split_bytes(body, nonce.as_bytes()),
            csp: csp.map(|c| c.split(nonce).map(str::to_string).collect()),
            stored: Instant::now(),
            ttl,
        }
    }

    fn body(&self, nonce: &str) -> Bytes {
        if let [only] = self.body.as_slice() {
            return only.clone();
        }
        let len = self.body.iter().map(Bytes::len).sum::<usize>() + nonce.len() * (self.body.len() - 1);
        let mut out = Vec::with_capacity(len);
        for (i, piece) in self.body.iter().enumerate() {
            if i > 0 {
                out.extend_from_slice(nonce.as_bytes());
            }
            out.extend_from_slice(piece);
        }
        out.into()
    }

    fn csp(&self, nonce: &str) -> Option<String> {
        self.csp.as_ref().map(|pieces| pieces.join(nonce))
    }
}

/// `hay` cut at every occurrence of `needle` (which is dropped). Pieces share `hay`'s buffer.
fn split_bytes(hay: &Bytes, needle: &[u8]) -> Vec<Bytes> {
    let mut out = Vec::new();
    let (mut start, mut i) = (0, 0);
    if !needle.is_empty() {
        while i + needle.len() <= hay.len() {
            if &hay[i..i + needle.len()] == needle {
                out.push(hay.slice(start..i));
                i += needle.len();
                start = i;
            } else {
                i += 1;
            }
        }
    }
    out.push(hay.slice(start..));
    out
}

/// The only request headers a `revalidate` page sees: what it needs to know its own URL.
/// Its HTML is stored and served to every visitor, so it must not depend on who asked first:
/// cookies, `Authorization`, language and the rest are dropped, in dev too so that a page
/// that relies on them breaks there rather than leaking in production.
const SHARED_PAGE_HEADERS: [&str; 2] = ["host", "x-forwarded-proto"];

fn shared_page_headers(headers: &HeaderMap) -> HeaderMap {
    let mut out = HeaderMap::new();
    for name in SHARED_PAGE_HEADERS {
        let name = HeaderName::from_static(name);
        for v in headers.get_all(&name) {
            out.append(name.clone(), v.clone());
        }
    }
    out
}

impl PageCache {
    fn new(max: usize) -> Self {
        Self {
            max,
            entries: Mutex::new(HashMap::new()),
            refreshing: Mutex::new(Default::default()),
            epoch: Default::default(),
        }
    }
    /// The entries. After a panic mid-update they are dropped rather than trusted, and renders
    /// that started before it are not stored: the cache only ever costs a re-render.
    fn entries(&self) -> MutexGuard<'_, HashMap<String, CachedPage>> {
        self.entries.lock().unwrap_or_else(|poisoned| {
            self.epoch.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
            let mut entries = poisoned.into_inner();
            entries.clear();
            self.entries.clear_poison();
            entries
        })
    }
    /// Keys being refreshed. After a panic the set is cleared: at worst a page refreshes twice,
    /// never not at all.
    fn refreshing(&self) -> MutexGuard<'_, std::collections::HashSet<String>> {
        self.refreshing.lock().unwrap_or_else(|poisoned| {
            let mut keys = poisoned.into_inner();
            keys.clear();
            self.refreshing.clear_poison();
            keys
        })
    }
    fn get(&self, key: &str) -> Option<CachedPage> {
        self.entries().get(key).cloned()
    }
    fn epoch(&self) -> u64 {
        self.epoch.load(std::sync::atomic::Ordering::Acquire)
    }
    /// Store a page rendered when the cache was at `epoch`, unless something was invalidated since.
    fn put(&self, key: String, page: CachedPage, epoch: u64) {
        if self.max == 0 {
            return;
        }
        let mut entries = self.entries();
        if self.epoch() != epoch {
            return;
        }
        if entries.len() >= self.max && !entries.contains_key(&key) {
            if let Some(oldest) = entries.iter().min_by_key(|(_, p)| p.stored).map(|(k, _)| k.clone()) {
                entries.remove(&oldest);
            }
        }
        entries.insert(key, page);
    }
    /// Mark `key` as being refreshed; false if a refresh is already running.
    fn begin_refresh(&self, key: &str) -> bool {
        self.refreshing().insert(key.to_string())
    }
    fn end_refresh(&self, key: &str) {
        self.refreshing().remove(key);
    }
    /// `"/blog/x"` drops that path (any query, any origin), `"/blog/*"` a subtree, `"*"` everything.
    fn invalidate(&self, key: &str) {
        let mut entries = self.entries();
        self.epoch.fetch_add(1, std::sync::atomic::Ordering::AcqRel);
        if key == "*" {
            entries.clear();
        } else if let Some(prefix) = key.strip_suffix("/*") {
            entries.retain(|k, _| {
                let p = key_path(k);
                !(p.starts_with(prefix) && p[prefix.len()..].starts_with(['/', '?'])) && p != prefix
            });
        } else if key.starts_with('/') {
            entries.retain(|k, _| key_path(k).split('?').next() != Some(key));
        }
    }
}

/// A page's `revalidate` seconds (positive, maybe huge or infinite), clamped like cache TTLs.
fn page_ttl(secs: f64) -> Duration {
    Duration::try_from_secs_f64(secs).map_or(crate::runtime::MAX_TTL, |d| d.min(crate::runtime::MAX_TTL))
}

/// A cached page's key: path and query, then a NUL (which a URI can't contain), then the
/// origin the page was rendered for. The origin is part of the key because the page sees the
/// `Host` header (absolute URLs, canonical links): a request with a forged `Host` must not
/// write a page that visitors of the real host are then served.
fn page_key(uri: &Uri, headers: &HeaderMap) -> String {
    let pq = uri.path_and_query().map(|p| p.as_str()).unwrap_or("/");
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("localhost");
    let proto = headers.get("x-forwarded-proto").and_then(|h| h.to_str().ok()).unwrap_or("http");
    format!("{pq}\0{}://{}", proto.to_ascii_lowercase(), host.to_ascii_lowercase())
}

/// The path-and-query part of a [`page_key`].
fn key_path(key: &str) -> &str {
    key.split('\0').next().unwrap_or(key)
}

enum Current {
    Starting,
    Ready(Arc<App>),
    Failed(Arc<str>),
}

#[derive(Clone)]
pub struct Server {
    inner: Arc<Inner>,
}

struct Inner {
    current: RwLock<Current>,
    /// Dev only: build ids for live reload.
    live: Option<broadcast::Sender<String>>,
    build_id: Mutex<String>,
}

impl Server {
    pub fn new(dev: bool) -> Self {
        Self {
            inner: Arc::new(Inner {
                current: RwLock::new(Current::Starting),
                live: dev.then(|| broadcast::channel(16).0),
                build_id: Mutex::new(String::new()),
            }),
        }
    }

    pub fn set_app(&self, app: App) {
        let id = app.manifest.build_id.clone();
        let old = std::mem::replace(&mut *write(&self.inner.current), Current::Ready(Arc::new(app)));
        if let Current::Ready(old) = old {
            // Sockets hold the old code; clients reconnect to the new build.
            old.pool.shared.sockets.close_all(None, 1012, "server reloaded");
        }
        self.announce(id);
    }

    fn close_sockets(&self) {
        if let Current::Ready(app) = &*read(&self.inner.current) {
            app.pool.shared.sockets.close_all(None, 1001, "server shutting down");
        }
    }

    pub fn set_error(&self, message: String) {
        let id = format!("error-{}", crate::build::bundle::content_hash(message.as_bytes()));
        *write(&self.inner.current) = Current::Failed(message.into());
        self.announce(id);
    }

    pub fn build_id(&self) -> String {
        lock(&self.inner.build_id).clone()
    }

    pub(crate) fn subscribe(&self) -> Option<broadcast::Receiver<String>> {
        self.inner.live.as_ref().map(|tx| tx.subscribe())
    }

    fn announce(&self, id: String) {
        *lock(&self.inner.build_id) = id.clone();
        if let Some(tx) = &self.inner.live {
            let _ = tx.send(id);
        }
    }

    pub fn router(&self) -> Router {
        Router::new().fallback(handle).with_state(self.clone())
    }

    pub async fn serve(&self, addr: SocketAddr) -> Result<()> {
        let listener = tokio::net::TcpListener::bind(addr).await.with_context(|| format!("binding {addr}"))?;
        self.serve_on(listener).await
    }

    pub async fn serve_on(&self, listener: tokio::net::TcpListener) -> Result<()> {
        let me = self.clone();
        let shutdown = async move {
            shutdown_signal().await;
            me.close_sockets();
        };
        axum::serve(listener, self.router().into_make_service_with_connect_info::<SocketAddr>())
            .with_graceful_shutdown(shutdown)
            .await?;
        Ok(())
    }
}

/// The TCP peer's IP, when the server was started with connect info (never a forwarded header).
pub(crate) fn peer_address(parts: &axum::http::request::Parts) -> Option<String> {
    parts.extensions.get::<axum::extract::ConnectInfo<SocketAddr>>().map(|c| c.0.ip().to_canonical().to_string())
}

async fn shutdown_signal() {
    let ctrl_c = async {
        let _ = tokio::signal::ctrl_c().await;
    };
    #[cfg(unix)]
    let term = async {
        if let Ok(mut s) = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()) {
            s.recv().await;
        }
    };
    #[cfg(not(unix))]
    let term = std::future::pending::<()>();
    tokio::select! { _ = ctrl_c => {}, _ = term => {} }
}

/// Times every request: a `Server-Timing` header for devtools and an optional access log line.
async fn handle(State(server): State<Server>, req: Request) -> Response {
    let started = Instant::now();
    let method = req.method().clone();
    let path = req.uri().path().to_string();
    let log = server.inner.live.is_some()
        || matches!(&*read(&server.inner.current), Current::Ready(app) if app.project.config.server.access_log);
    // A panic in one request answers that request 500; without this hyper drops the connection.
    let mut response = match std::panic::AssertUnwindSafe(route(server, req)).catch_unwind().await {
        Ok(response) => response,
        Err(_) => {
            eprintln!("[forge] {method} {path}: the request handler panicked");
            text(StatusCode::INTERNAL_SERVER_ERROR, "Internal Server Error")
        }
    };
    let elapsed = started.elapsed();
    if let Ok(v) = HeaderValue::from_str(&format!("app;dur={:.1}", elapsed.as_secs_f64() * 1000.0)) {
        response.headers_mut().insert("server-timing", v);
    }
    if log && !path.starts_with("/_forge/live") {
        let status = response.status().as_u16();
        let color = match status {
            500.. => "31",
            400.. => "33",
            300.. => "36",
            _ => "32",
        };
        println!(
            "  \x1b[2m{method:<6}\x1b[0m {path} \x1b[{color}m{status}\x1b[0m \x1b[2m{:.1}ms\x1b[0m",
            elapsed.as_secs_f64() * 1000.0
        );
    }
    response
}

async fn route(server: Server, req: Request) -> Response {
    let path = req.uri().path().to_string();
    let dev = server.inner.live.is_some();
    match path.as_str() {
        "/health/live" => return text(StatusCode::OK, "ok"),
        #[cfg(test)]
        "/_forge/test-panic" => panic!("a request handler panicked (test)"),
        "/_forge/live" if dev => return dev::live_events(&server),
        "/_forge/live.js" if dev => return dev::live_script(),
        _ => {}
    }
    let app = match &*read(&server.inner.current) {
        Current::Ready(app) => app.clone(),
        Current::Starting => return text(StatusCode::SERVICE_UNAVAILABLE, "starting"),
        Current::Failed(msg) => {
            if path == "/health/ready" {
                return text(StatusCode::SERVICE_UNAVAILABLE, "build failed");
            }
            let body = render::simple_page(
                "Build failed",
                &format!(
                    "<pre>{}</pre><script type=\"module\" src=\"{}\"></script>",
                    html::escape_html(msg),
                    html::LIVE_RELOAD_PATH
                ),
            );
            return html_response(StatusCode::INTERNAL_SERVER_ERROR, body.into(), None);
        }
    };
    if path == "/health/ready" {
        let body = serde_json::json!({
            "ok": true,
            "buildId": app.manifest.build_id,
            "workers": app.pool.len(),
            "inflight": app.pool.inflight(),
            "sockets": app.pool.shared.sockets.count(),
        });
        return json_response(StatusCode::OK, body.to_string().into(), None);
    }
    if let Some(rest) = path.strip_prefix(crate::build::bundle::STATIC_PREFIX) {
        return files::serve(&app.project.out_dir().join("client"), rest, req.headers(), !dev).await;
    }
    let method = req.method().clone();
    let last = path.rsplit('/').next().unwrap_or_default();
    if last.contains('.') && matches!(method, Method::GET | Method::HEAD) {
        if let Some(resp) = files::serve_public(&app.project.public_dir(), &path, req.headers()).await {
            return resp;
        }
    }
    if path == "/_forge/data" {
        return data(&app, req.into_parts().0).await;
    }
    let Some(parts) = routes::split_path(&path) else {
        return text(StatusCode::BAD_REQUEST, "bad path");
    };
    for route in &app.manifest.routes {
        if let Some(params) = routes::match_segments(&route.segments, &parts) {
            return match route.kind {
                RouteKind::Api if route.socket && socket::is_upgrade(req.headers()) => {
                    socket::upgrade(app.clone(), route, params, req).await
                }
                RouteKind::Api => api(&app, route, params, req).await,
                RouteKind::Page if matches!(method, Method::GET | Method::HEAD) => {
                    page(&app, route, params, req.into_parts().0, dev).await
                }
                RouteKind::Page => {
                    let mut r = text(StatusCode::METHOD_NOT_ALLOWED, "method not allowed");
                    r.headers_mut().insert(header::ALLOW, HeaderValue::from_static("GET, HEAD"));
                    r
                }
            };
        }
    }
    not_found(&app, req.into_parts().0, dev).await
}

pub(crate) fn request_url(uri: &Uri, headers: &HeaderMap) -> String {
    let host = headers.get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("localhost");
    let proto = headers.get("x-forwarded-proto").and_then(|h| h.to_str().ok()).unwrap_or("http");
    let pq = uri.path_and_query().map(|p| p.as_str()).unwrap_or("/");
    format!("{proto}://{host}{pq}")
}

pub(crate) fn header_list(headers: &HeaderMap) -> Vec<(String, String)> {
    headers.iter().filter_map(|(k, v)| v.to_str().ok().map(|v| (k.as_str().to_string(), v.to_string()))).collect()
}

fn nonce() -> String {
    let mut b = [0u8; 16];
    let _ = getrandom::fill(&mut b);
    base64::engine::general_purpose::STANDARD.encode(b)
}

fn is_bot(headers: &HeaderMap) -> bool {
    let ua = headers.get(header::USER_AGENT).and_then(|v| v.to_str().ok()).unwrap_or("").to_ascii_lowercase();
    ["bot", "crawl", "spider", "slurp", "facebookexternalhit", "embedly", "preview", "lighthouse"]
        .iter()
        .any(|s| ua.contains(s))
}

fn secure(resp: &mut Response) {
    let h = resp.headers_mut();
    h.insert(header::X_CONTENT_TYPE_OPTIONS, HeaderValue::from_static("nosniff"));
    h.insert(header::REFERRER_POLICY, HeaderValue::from_static("strict-origin-when-cross-origin"));
}

fn text(status: StatusCode, body: &'static str) -> Response {
    let mut r = (status, [(header::CONTENT_TYPE, "text/plain; charset=utf-8")], body).into_response();
    secure(&mut r);
    r
}

fn json_response(status: StatusCode, body: Bytes, etag: Option<&str>) -> Response {
    let mut r = Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .header(header::CACHE_CONTROL, "no-cache")
        .body(Body::from(body))
        .unwrap();
    if let Some(e) = etag.and_then(|e| HeaderValue::from_str(e).ok()) {
        r.headers_mut().insert(header::ETAG, e);
    }
    secure(&mut r);
    r
}

fn html_response(status: StatusCode, body: Body, csp: Option<&str>) -> Response {
    let mut r =
        Response::builder().status(status).header(header::CONTENT_TYPE, "text/html; charset=utf-8").body(body).unwrap();
    if let Some(v) = csp.and_then(|c| HeaderValue::from_str(c).ok()) {
        r.headers_mut().insert(header::CONTENT_SECURITY_POLICY, v);
    }
    secure(&mut r);
    r
}

fn dispatch_error(e: DispatchError, dev: bool) -> Response {
    let status = match e {
        DispatchError::Timeout(_) => StatusCode::GATEWAY_TIMEOUT,
        _ => StatusCode::INTERNAL_SERVER_ERROR,
    };
    eprintln!("[forge] {e}");
    let detail = if dev { format!("<pre>{}</pre>", html::escape_html(&e.to_string())) } else { String::new() };
    html_response(status, render::simple_page(status.canonical_reason().unwrap_or("Error"), &detail).into(), None)
}

fn page_body(open: String, body: crate::runtime::Body) -> Body {
    use futures_util::StreamExt;
    let head = futures_util::stream::once(async move { Ok::<_, std::io::Error>(Bytes::from(open)) });
    let tail = futures_util::stream::once(async { Ok(Bytes::from_static(html::Document::close().as_bytes())) });
    Body::from_stream(head.chain(body.into_stream()).chain(tail))
}

enum PageOut {
    Html { status: StatusCode, body: Body, csp: Option<String>, nonce: String },
    Raw { status: StatusCode, body: Body, headers: Vec<(String, String)> },
}

async fn render_page(
    app: &App,
    route_id: &str,
    params: &routes::Params,
    uri: &Uri,
    headers: &HeaderMap,
    stream: bool,
    dev: bool,
) -> Result<PageOut, Box<Response>> {
    let nonce = nonce();
    let url = request_url(uri, headers);
    let headers = header_list(headers);
    let request = render::Request {
        kind: "page",
        route: route_id,
        params: render::params_json(params),
        pathname: uri.path(),
        url: &url,
        method: "GET",
        headers: &headers,
        nonce: &nonce,
        stream,
        remote_address: None,
    };
    let opts = render::PageOptions { nonce: Some(&nonce), live_reload: dev };
    match render::page(&app.pool, &app.manifest, &request, &opts).await {
        Ok(Rendered::Page { status, open, body }) => Ok(PageOut::Html {
            status: StatusCode::from_u16(status).unwrap_or(StatusCode::OK),
            body: page_body(open, body),
            csp: html::csp(&app.project.config.security, &nonce, dev),
            nonce,
        }),
        Ok(Rendered::Raw { builtin_not_found: true, .. }) => Err(Box::new(builtin_not_found())),
        Ok(Rendered::Raw { status, headers, body, .. }) => Ok(PageOut::Raw {
            status: StatusCode::from_u16(status).unwrap_or(StatusCode::OK),
            body: Body::from_stream(body.into_stream()),
            headers,
        }),
        Err(e) => Err(Box::new(dispatch_error(e, dev))),
    }
}

async fn page(app: &Arc<App>, route: &RouteEntry, params: routes::Params, req: Parts, dev: bool) -> Response {
    let key = page_key(&req.uri, &req.headers);
    let shared = route.revalidate.is_some();
    let cacheable = shared && !dev;
    let render_headers = if shared { shared_page_headers(&req.headers) } else { req.headers.clone() };
    if cacheable {
        if let Some(hit) = app.pages.get(&key) {
            if hit.stored.elapsed() > hit.ttl {
                refresh_in_background(
                    app.clone(),
                    route.clone(),
                    params.clone(),
                    render_headers,
                    req.uri.clone(),
                    key.clone(),
                );
            }
            let fresh = nonce();
            let mut r = html_response(
                StatusCode::from_u16(hit.status).unwrap_or(StatusCode::OK),
                Body::from(hit.body(&fresh)),
                hit.csp(&fresh).as_deref(),
            );
            r.headers_mut().insert("x-forge-cache", HeaderValue::from_static("HIT"));
            return r;
        }
    }
    let stream = route.streaming && !cacheable && !is_bot(&req.headers);
    let epoch = app.pages.epoch();
    match render_page(app, &route.id, &params, &req.uri, &render_headers, stream, dev).await {
        Err(resp) => *resp,
        Ok(PageOut::Raw { status, body, headers }) => raw_response(status, body, headers),
        Ok(PageOut::Html { status, body, csp, nonce }) => {
            if cacheable && status == StatusCode::OK {
                let Ok(bytes) = axum::body::to_bytes(body, usize::MAX).await else {
                    return text(StatusCode::INTERNAL_SERVER_ERROR, "render failed");
                };
                let ttl = page_ttl(route.revalidate.unwrap_or(0.0));
                app.pages.put(key, CachedPage::new(200, &bytes, csp.as_deref(), &nonce, ttl), epoch);
                let mut r = html_response(status, Body::from(bytes), csp.as_deref());
                r.headers_mut().insert("x-forge-cache", HeaderValue::from_static("MISS"));
                return r;
            }
            html_response(status, body, csp.as_deref())
        }
    }
}

/// `headers` must already be [`shared_page_headers`]: the result is served to everyone.
fn refresh_in_background(
    app: Arc<App>,
    route: RouteEntry,
    params: routes::Params,
    headers: HeaderMap,
    uri: Uri,
    key: String,
) {
    if !app.pages.begin_refresh(&key) {
        return;
    }
    // Ends the refresh even if the render panics, so the page is not stuck on its stale copy.
    struct Refreshing(Arc<App>, String);
    impl Drop for Refreshing {
        fn drop(&mut self) {
            self.0.pages.end_refresh(&self.1);
        }
    }
    tokio::spawn(async move {
        let _refreshing = Refreshing(app.clone(), key.clone());
        let epoch = app.pages.epoch();
        if let Ok(PageOut::Html { status: StatusCode::OK, body, csp, nonce }) =
            render_page(&app, &route.id, &params, &uri, &headers, false, false).await
        {
            if let Ok(bytes) = axum::body::to_bytes(body, usize::MAX).await {
                let ttl = page_ttl(route.revalidate.unwrap_or(0.0));
                app.pages.put(key, CachedPage::new(200, &bytes, csp.as_deref(), &nonce, ttl), epoch);
            }
        }
    });
}

fn raw_response(status: StatusCode, body: Body, headers: Vec<(String, String)>) -> Response {
    let mut r = Response::builder().status(status).body(body).unwrap();
    for (k, v) in headers {
        let lower = k.to_ascii_lowercase();
        if matches!(lower.as_str(), "content-length" | "transfer-encoding" | "connection" | "keep-alive") {
            continue;
        }
        if let (Ok(k), Ok(v)) = (HeaderName::from_bytes(lower.as_bytes()), HeaderValue::from_str(&v)) {
            r.headers_mut().append(k, v);
        }
    }
    secure(&mut r);
    r
}

fn builtin_not_found() -> Response {
    html_response(
        StatusCode::NOT_FOUND,
        render::simple_page("404", "<p>This page could not be found.</p>").into(),
        None,
    )
}

async fn not_found(app: &Arc<App>, req: Parts, dev: bool) -> Response {
    if app.manifest.not_found.is_none() || !matches!(req.method, Method::GET | Method::HEAD) {
        return builtin_not_found();
    }
    match render_page(app, crate::build::generated::NOT_FOUND_ID, &Vec::new(), &req.uri, &req.headers, false, dev).await
    {
        Ok(PageOut::Html { body, csp, .. }) => html_response(StatusCode::NOT_FOUND, body, csp.as_deref()),
        Ok(PageOut::Raw { status, body, headers }) => raw_response(status, body, headers),
        Err(resp) => *resp,
    }
}

async fn data(app: &Arc<App>, req: Parts) -> Response {
    let query = req.uri.query().unwrap_or_default();
    let Some(target) =
        url::form_urlencoded::parse(query.as_bytes()).find(|(k, _)| k == "path").map(|(_, v)| v.into_owned())
    else {
        return text(StatusCode::BAD_REQUEST, "missing ?path=");
    };
    let (pathname, search) = target.split_once('?').map_or((target.as_str(), ""), |(p, q)| (p, q));
    let Some(parts) = routes::split_path(pathname).filter(|_| pathname.starts_with('/')) else {
        return text(StatusCode::BAD_REQUEST, "bad path");
    };
    let matched = app
        .manifest
        .routes
        .iter()
        .filter(|r| r.kind == RouteKind::Page)
        .find_map(|r| routes::match_segments(&r.segments, &parts).map(|p| (r, p)));
    let Some((route, params)) = matched else {
        return json_response(StatusCode::NOT_FOUND, Bytes::from_static(br#"{"notFound":true}"#), None);
    };
    if !route.loader {
        return json_response(StatusCode::OK, Bytes::from_static(br#"{"data":null}"#), None);
    }
    let host = req.headers.get(header::HOST).and_then(|h| h.to_str().ok()).unwrap_or("localhost");
    let proto = req.headers.get("x-forwarded-proto").and_then(|h| h.to_str().ok()).unwrap_or("http");
    let url = format!("{proto}://{host}{pathname}{}{search}", if search.is_empty() { "" } else { "?" });
    // A `revalidate` page's loader sees the same headers on client navigation as in the
    // shared render, so the two can't disagree (or leak through hydration).
    let headers = if route.revalidate.is_some() {
        header_list(&shared_page_headers(&req.headers))
    } else {
        header_list(&req.headers)
    };
    let request = render::Request {
        kind: "data",
        route: &route.id,
        params: render::params_json(&params),
        pathname,
        url: &url,
        method: "GET",
        headers: &headers,
        nonce: "",
        stream: false,
        remote_address: None,
    };
    let dev = app.project.mode.is_dev();
    let reply = match app.pool.dispatch(serde_json::to_string(&request).unwrap(), None).await {
        Ok(r) => r,
        Err(e) => return dispatch_error(e, dev),
    };
    let status = StatusCode::from_u16(reply.head.status).unwrap_or(StatusCode::OK);
    let body = Bytes::from(reply.body.collect().await);
    if !status.is_success() {
        return Response::builder()
            .status(status)
            .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
            .body(Body::from(body))
            .unwrap();
    }
    let etag = format!("\"{}\"", crate::build::bundle::content_hash(&body));
    if req.headers.get(header::IF_NONE_MATCH).and_then(|v| v.to_str().ok()) == Some(etag.as_str()) {
        return Response::builder()
            .status(StatusCode::NOT_MODIFIED)
            .header(header::ETAG, etag)
            .body(Body::empty())
            .unwrap();
    }
    json_response(StatusCode::OK, body, Some(&etag))
}

async fn api(app: &Arc<App>, route: &RouteEntry, params: routes::Params, req: Request) -> Response {
    let dev = app.project.mode.is_dev();
    let (parts, body) = req.into_parts();
    let url = request_url(&parts.uri, &parts.headers);
    let method = parts.method.as_str().to_string();
    let headers = header_list(&parts.headers);
    let pathname = parts.uri.path().to_string();
    let limit = app.project.config.server.max_body_bytes;
    let body = match axum::body::to_bytes(body, limit).await {
        Ok(b) if b.is_empty() => None,
        Ok(b) => Some(b),
        Err(_) => return text(StatusCode::PAYLOAD_TOO_LARGE, "request body too large"),
    };
    let request = render::Request {
        kind: "api",
        route: &route.id,
        params: render::params_json(&params),
        pathname: &pathname,
        url: &url,
        method: &method,
        headers: &headers,
        nonce: "",
        stream: false,
        remote_address: peer_address(&parts),
    };
    // Socket routes are rooms: their HTTP requests run on the room's worker too.
    let worker = route.socket.then(|| app.pool.socket_worker(&routes::pin_key(&pathname)));
    match app.pool.dispatch_on(worker, serde_json::to_string(&request).unwrap(), body).await {
        Ok(reply) => raw_response(
            StatusCode::from_u16(reply.head.status).unwrap_or(StatusCode::OK),
            Body::from_stream(reply.body.into_stream()),
            reply.head.headers,
        ),
        Err(e) => dispatch_error(e, dev),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn page(body: &str) -> CachedPage {
        CachedPage::new(200, &Bytes::copy_from_slice(body.as_bytes()), None, "n0nce", Duration::from_secs(60))
    }

    #[test]
    fn cached_pages_get_a_fresh_nonce_per_hit() {
        let old = nonce();
        let html = format!(r#"<script nonce="{old}">a</script><p>x</p><script nonce="{old}">b</script>"#);
        let csp = format!("script-src 'self' 'nonce-{old}'");
        let c = CachedPage::new(200, &Bytes::from(html), Some(&csp), &old, Duration::from_secs(60));
        let (a, b) = (nonce(), nonce());
        let (body_a, body_b) = (c.body(&a), c.body(&b));
        let (body_a, body_b) = (std::str::from_utf8(&body_a).unwrap(), std::str::from_utf8(&body_b).unwrap());
        assert_eq!(body_a, format!(r#"<script nonce="{a}">a</script><p>x</p><script nonce="{a}">b</script>"#));
        assert!(!body_a.contains(&old) && !body_b.contains(&old) && !body_b.contains(&a));
        assert_eq!(c.csp(&b).unwrap(), format!("script-src 'self' 'nonce-{b}'"));
        // A page without the nonce comes back unchanged.
        assert_eq!(&page("<p>plain</p>").body(&a)[..], b"<p>plain</p>");
    }

    #[test]
    fn split_bytes_edges() {
        let s = |h: &str, n: &str| -> Vec<String> {
            split_bytes(&Bytes::copy_from_slice(h.as_bytes()), n.as_bytes())
                .iter()
                .map(|b| String::from_utf8(b.to_vec()).unwrap())
                .collect()
        };
        assert_eq!(s("abc", "zz"), ["abc"]);
        assert_eq!(s("NabNcN", "N"), ["", "ab", "c", ""]);
        assert_eq!(s("aNNNb", "NN"), ["a", "Nb"]);
        assert_eq!(s("", "N"), [""]);
        assert_eq!(s("abc", ""), ["abc"]);
    }

    #[test]
    fn shared_pages_see_no_credentials() {
        let mut h = HeaderMap::new();
        h.insert(header::HOST, HeaderValue::from_static("example.com"));
        h.insert("x-forwarded-proto", HeaderValue::from_static("https"));
        h.insert(header::COOKIE, HeaderValue::from_static("session=alice"));
        h.insert(header::AUTHORIZATION, HeaderValue::from_static("Bearer alice"));
        h.insert(header::PROXY_AUTHORIZATION, HeaderValue::from_static("Basic x"));
        h.insert(header::ACCEPT_LANGUAGE, HeaderValue::from_static("de"));
        let shared = shared_page_headers(&h);
        assert_eq!(shared.len(), 2);
        assert_eq!(shared[header::HOST], "example.com");
        assert_eq!(shared["x-forwarded-proto"], "https");
    }

    #[test]
    fn page_cache_invalidation() {
        let c = PageCache::new(10);
        for k in ["/", "/blog", "/blog/a", "/blog/a?x=1", "/blogger"] {
            c.put(k.into(), page(k), c.epoch());
        }
        c.invalidate("/blog/a");
        assert!(c.get("/blog/a").is_none() && c.get("/blog/a?x=1").is_none() && c.get("/blog").is_some());
        c.invalidate("/blog/*");
        assert!(c.get("/blog").is_none() && c.get("/blogger").is_some() && c.get("/").is_some());
        c.invalidate("*");
        assert!(c.get("/").is_none());
    }

    #[test]
    fn renders_that_straddle_an_invalidation_are_not_stored() {
        let c = PageCache::new(10);
        let started = c.epoch();
        c.invalidate("/blog/a"); // a mutation lands while the render is in flight
        c.put("/blog/a".into(), page("stale"), started);
        assert!(c.get("/blog/a").is_none());
        c.put("/blog/a".into(), page("fresh"), c.epoch());
        assert!(c.get("/blog/a").is_some());
    }

    #[test]
    fn page_keys_separate_origins_and_invalidate_across_them() {
        let key = |uri: &str, host: &str, proto: Option<&str>| {
            let mut h = HeaderMap::new();
            h.insert(header::HOST, HeaderValue::from_str(host).unwrap());
            if let Some(p) = proto {
                h.insert("x-forwarded-proto", HeaderValue::from_str(p).unwrap());
            }
            page_key(&uri.parse().unwrap(), &h)
        };
        let real = key("/blog/a?x=1", "example.com", Some("https"));
        let forged = key("/blog/a?x=1", "evil.example", Some("https"));
        assert_ne!(real, forged);
        assert_ne!(real, key("/blog/a?x=1", "example.com", None), "http and https are separate pages");
        assert_eq!(real, key("/blog/a?x=1", "EXAMPLE.com", Some("HTTPS")), "origins compare case-insensitively");
        assert_eq!(key_path(&real), "/blog/a?x=1");

        let c = PageCache::new(10);
        for k in [&real, &forged, &key("/blog", "example.com", None), &key("/blogger", "example.com", None)] {
            c.put(k.clone(), page(k), c.epoch());
        }
        c.invalidate("/blog/a");
        assert!(c.get(&real).is_none() && c.get(&forged).is_none(), "a path is dropped for every origin");
        assert!(c.get(&key("/blog", "example.com", None)).is_some());
        c.invalidate("/blog/*");
        assert!(c.get(&key("/blog", "example.com", None)).is_none());
        assert!(c.get(&key("/blogger", "example.com", None)).is_some());
    }

    /// Poison `m` the way a panicking request would: panic on another thread while holding it.
    fn poison<T: Send>(m: &Mutex<T>) {
        std::thread::scope(|s| {
            let _ = s
                .spawn(|| {
                    let _held = m.lock().unwrap();
                    panic!("poison for the test");
                })
                .join();
        });
        assert!(m.is_poisoned());
    }

    #[test]
    fn a_poisoned_page_cache_is_emptied_not_served() {
        let c = PageCache::new(4);
        c.put("/a".into(), page("a"), c.epoch());
        let before = c.epoch();
        poison(&c.entries);
        assert!(c.get("/a").is_none(), "a page cached before the panic is dropped, not served");
        assert!(!c.entries.is_poisoned());
        assert_ne!(c.epoch(), before, "a render that started before the panic is not stored");
        c.put("/a".into(), page("b"), before);
        assert!(c.get("/a").is_none());
        c.put("/a".into(), page("b"), c.epoch());
        assert!(c.get("/a").is_some(), "the cache works again");
        c.invalidate("*");

        assert!(c.begin_refresh("/a"));
        poison(&c.refreshing);
        assert!(c.begin_refresh("/a"), "a refresh left marked by a panic does not block the page forever");
        assert!(!c.begin_refresh("/a"));
        c.end_refresh("/a");
        assert!(c.begin_refresh("/a"));
    }

    #[test]
    fn huge_revalidate_ttls_are_clamped() {
        assert_eq!(page_ttl(1.5), Duration::from_millis(1500));
        assert_eq!(page_ttl(1e20), crate::runtime::MAX_TTL);
        assert_eq!(page_ttl(f64::INFINITY), crate::runtime::MAX_TTL);
    }

    fn get(uri: &str) -> Request {
        Request::builder().uri(uri).header(header::HOST, "localhost").body(Body::empty()).unwrap()
    }

    #[tokio::test]
    async fn a_poisoned_server_lock_still_answers() {
        use tower::ServiceExt;
        let server = Server::new(false);
        let s = server.clone();
        let _ = std::thread::spawn(move || {
            let _current = s.inner.current.write().unwrap();
            let _id = s.inner.build_id.lock().unwrap();
            panic!("poison for the test");
        })
        .join();
        assert!(server.inner.current.is_poisoned() && server.inner.build_id.is_poisoned());
        let res = server.router().oneshot(get("/health/live")).await.unwrap();
        assert_eq!(res.status(), StatusCode::OK);
        let res = server.router().oneshot(get("/")).await.unwrap();
        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE, "still starting");
        server.set_error("boom".into());
        assert!(server.build_id().starts_with("error-"));
        let res = server.router().oneshot(get("/health/ready")).await.unwrap();
        assert_eq!(res.status(), StatusCode::SERVICE_UNAVAILABLE);
        server.close_sockets();
    }

    /// One HTTP/1.1 exchange on `stream`: the response head and body, or what came before EOF.
    async fn exchange(stream: &mut tokio::net::TcpStream, path: &str) -> String {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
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
            match tokio::time::timeout(Duration::from_secs(5), stream.read(&mut chunk)).await {
                Ok(Ok(n)) if n > 0 => buf.extend_from_slice(&chunk[..n]),
                _ => return String::from_utf8_lossy(&buf).to_string(),
            }
        }
    }

    #[tokio::test]
    async fn a_panicking_handler_answers_500_and_keeps_the_connection() {
        let server = Server::new(false);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let s = server.clone();
        tokio::spawn(async move { s.serve_on(listener).await });
        let mut stream = tokio::net::TcpStream::connect(addr).await.unwrap();
        let first = exchange(&mut stream, "/_forge/test-panic").await;
        assert!(first.starts_with("HTTP/1.1 500"), "a panic dropped the connection without a response: {first:?}");
        let second = exchange(&mut stream, "/health/live").await;
        assert!(second.starts_with("HTTP/1.1 200") && second.ends_with("ok"), "{second:?}");
    }

    #[test]
    fn page_cache_evicts_oldest() {
        let c = PageCache::new(2);
        c.put("/a".into(), page("a"), c.epoch());
        std::thread::sleep(Duration::from_millis(2));
        c.put("/b".into(), page("b"), c.epoch());
        c.put("/c".into(), page("c"), c.epoch());
        assert!(c.get("/a").is_none() && c.get("/b").is_some() && c.get("/c").is_some());
    }
}
