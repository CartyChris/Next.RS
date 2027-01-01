//! The embedded JavaScript runtime: a pool of QuickJS workers that run the server bundle.
//!
//! Each worker is one OS thread that owns one engine plus a single-threaded Tokio event
//! loop, so a worker interleaves many in-flight requests (await fetch, timers, streaming)
//! without ever sharing an engine across threads. Requests go to the least-loaded worker.
//!
//! Limits: a per-worker heap cap, a CPU budget per uninterrupted JS slice, and a wall-clock
//! timeout per request. A worker that hits a hard limit is torn down and rebuilt.

mod handles;
mod host;

use std::{
    collections::{HashMap, HashSet},
    sync::{
        Arc, Mutex, MutexGuard, PoisonError,
        atomic::{AtomicU64, AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use std::hash::{Hash, Hasher};

use anyhow::{Context as _, Result, anyhow, bail};
use bytes::Bytes;
use serde::Deserialize;
use tokio::sync::{Notify, mpsc, oneshot};

use crate::config::{Capability, Fault, Project, Provided};

pub use host::HOST_JS;

/// Stop feeding a response body from JS once this much is queued and unsent.
pub const HIGH_WATER: usize = 1 << 20;
const LOW_WATER: usize = HIGH_WATER / 4;

#[derive(Debug, Clone)]
pub struct Limits {
    pub memory_bytes: usize,
    pub cpu: Duration,
    pub timeout: Duration,
    /// QuickJS stack limit (`server.stackLimitKb`).
    pub stack_bytes: usize,
}

impl Limits {
    pub fn from_config(s: &crate::config::ServerConfig) -> Self {
        Self {
            memory_bytes: s.memory_limit_mb << 20,
            cpu: Duration::from_millis(s.cpu_ms),
            timeout: Duration::from_millis(s.timeout_ms),
            stack_bytes: s.stack_limit_kb << 10,
        }
    }
}

/// What server code may do, enforced by the host ops themselves.
#[derive(Debug, Clone)]
pub struct Policy {
    /// `None`: every op family (no `server.capabilities`).
    pub capabilities: Option<Vec<Capability>>,
    /// Cancel a request's timers and fetches when its response ends.
    pub request_scope: bool,
    /// `eval` and the Function constructors exist at runtime.
    pub allow_eval: bool,
    /// `FORGE_SEED`: seeded randomness and a fixed clock epoch.
    pub seed: Option<u64>,
    /// `server.provide.fetch`, longest prefix first.
    pub provide: Vec<(String, Fake)>,
}

impl Default for Policy {
    fn default() -> Self {
        Self { capabilities: None, request_scope: true, allow_eval: false, seed: None, provide: Vec::new() }
    }
}

impl Policy {
    pub fn allows(&self, cap: Capability) -> bool {
        self.capabilities.as_ref().is_none_or(|c| c.contains(&cap))
    }

    /// The canned answer for `url`, if a `server.provide.fetch` prefix matches it.
    pub fn provided(&self, url: &str) -> Option<&Fake> {
        self.provide.iter().find(|(prefix, _)| url.starts_with(prefix.as_str())).map(|(_, f)| f)
    }
}

/// A canned `fetch()` answer (`server.provide.fetch`).
#[derive(Debug, Clone)]
pub enum Fake {
    Body { bytes: Bytes, content_type: &'static str },
    Status(u16),
    Reset,
}

/// Clock epoch of deterministic runs: 2025-01-01T00:00:00Z.
pub const SEEDED_EPOCH_MS: f64 = 1_735_689_600_000.0;

pub type InvalidateHook = Box<dyn Fn(&str) + Send + Sync>;

/// Everything a worker needs that outlives a single engine.
pub struct Shared {
    pub code: Arc<str>,
    /// `code` as engine bytecode, filled by the first worker that needs it.
    bytecode: Mutex<Option<Arc<host::Bytecode>>>,
    pub limits: Limits,
    pub env: HashMap<String, String>,
    pub allow_fetch: Vec<String>,
    pub dev: bool,
    pub policy: Policy,
    pub cache: Mutex<KvCache>,
    #[cfg(feature = "fetch")]
    pub http: reqwest::Client,
    /// Called with every key/tag passed to `invalidate()` (the server evicts cached pages).
    pub on_invalidate: Mutex<Option<InvalidateHook>>,
    /// Open WebSockets and their topic subscriptions, across all workers.
    pub sockets: Sockets,
}

impl Shared {
    pub fn new(
        code: impl Into<Arc<str>>,
        limits: Limits,
        env: HashMap<String, String>,
        allow_fetch: Vec<String>,
        dev: bool,
    ) -> Self {
        Self {
            #[cfg(feature = "fetch")]
            http: http_client(allow_fetch.clone()),
            code: code.into(),
            bytecode: Mutex::new(None),
            limits,
            env,
            allow_fetch,
            dev,
            policy: Policy::default(),
            cache: Mutex::new(KvCache::default()),
            sockets: Sockets::default(),
            on_invalidate: Mutex::new(None),
        }
    }

    /// Apply the project's runtime policy. `production` is `forge start` (a prod-mode server):
    /// it refuses `server.provide` and ignores `FORGE_SEED` unless `FORGE_DETERMINISTIC=1`.
    pub fn configure(&mut self, project: &Project, production: bool) -> Result<()> {
        let s = &project.config.server;
        self.policy.capabilities = s.capabilities.clone();
        self.policy.request_scope = s.request_scope;
        self.policy.allow_eval = project.config.security.allow_eval;
        self.policy.seed = seed_from_env(production)?;
        self.policy.provide = resolve_provide(project, production)?;
        Ok(())
    }

    /// May server code fetch this host? Patterns: exact host, `*.suffix`, or `*`.
    pub fn fetch_allowed(&self, host: &str) -> bool {
        host_allowed(&self.allow_fetch, host)
    }
}

fn seed_from_env(production: bool) -> Result<Option<u64>> {
    let Ok(raw) = std::env::var("FORGE_SEED") else { return Ok(None) };
    let seed: u64 = raw.trim().parse().map_err(|_| anyhow!("FORGE_SEED must be an unsigned integer (got {raw:?})"))?;
    if production && std::env::var("FORGE_DETERMINISTIC").as_deref() != Ok("1") {
        eprintln!("[forge] FORGE_SEED is ignored in production; set FORGE_DETERMINISTIC=1 to honour it");
        return Ok(None);
    }
    Ok(Some(seed))
}

/// Read `server.provide.fetch` fixtures. Production refuses fake services outright.
pub fn resolve_provide(project: &Project, production: bool) -> Result<Vec<(String, Fake)>> {
    let Some(provide) = project.config.server.provide.as_ref().filter(|p| !p.fetch.is_empty()) else {
        return Ok(Vec::new());
    };
    if production {
        bail!(
            "server.provide is for `forge dev` and `forge test` only; production builds and `forge start` refuse it (remove it from forge.config.json)"
        );
    }
    let mut out = Vec::new();
    for (prefix, entry) in &provide.fetch {
        let fake = match entry {
            Provided::Fixture(rel) => {
                let path = project.root.join(rel);
                let real = path
                    .canonicalize()
                    .with_context(|| format!("server.provide.fetch {prefix:?}: fixture {rel} not found"))?;
                if !real.starts_with(&project.root) {
                    bail!("server.provide.fetch {prefix:?}: fixture {rel} is outside the project");
                }
                let bytes = std::fs::read(&real).with_context(|| format!("reading fixture {rel}"))?;
                Fake::Body { bytes: bytes.into(), content_type: crate::server::mime(&real) }
            }
            Provided::Fault(Fault { status: Some(s), .. }) => Fake::Status(*s),
            Provided::Fault(_) => Fake::Reset,
        };
        out.push((prefix.clone(), fake));
    }
    out.sort_by_key(|(prefix, _)| std::cmp::Reverse(prefix.len()));
    Ok(out)
}

/// Redirects are re-checked against the allowlist so a 30x cannot escape it.
#[cfg(feature = "fetch")]
fn http_client(allow: Vec<String>) -> reqwest::Client {
    let policy = reqwest::redirect::Policy::custom(move |attempt| {
        let host = attempt.url().host_str().unwrap_or_default().to_string();
        if attempt.previous().len() >= 10 {
            attempt.error("too many redirects")
        } else if host_allowed(&allow, &host) {
            attempt.follow()
        } else {
            attempt.error(format!("redirect to `{host}` is not in server.allowFetch"))
        }
    });
    // App `fetch()` sees bodies exactly as served (no transparent decompression).
    reqwest::Client::builder().user_agent("forge").redirect(policy).no_gzip().build().expect("http client")
}

fn host_allowed(allow: &[String], host: &str) -> bool {
    let host = host.to_ascii_lowercase();
    allow.iter().any(|p| {
        let p = p.to_ascii_lowercase();
        p == "*" || p == host || p.strip_prefix("*.").is_some_and(|s| host.ends_with(&format!(".{s}")))
    })
}

/// Lock a process-wide mutex. A panic elsewhere while it was held must not take every worker down.
pub(crate) fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(PoisonError::into_inner)
}

/// Longest TTL the cache keeps (100 years): longer ones, `Infinity` included, are clamped.
pub const MAX_TTL: Duration = Duration::from_secs(100 * 365 * 86_400);

/// `now + ttl`, clamped so a huge TTL cannot overflow `Instant`.
fn until(ttl: Duration) -> Instant {
    let now = Instant::now();
    now.checked_add(ttl.min(MAX_TTL)).unwrap_or(now)
}

/// Process-wide TTL cache behind `forge:cache`, with tag invalidation.
#[derive(Debug, Default)]
pub struct KvCache {
    entries: HashMap<String, (String, Instant, Vec<String>)>,
    tags: HashMap<String, HashSet<String>>,
    /// `cache()` misses being computed, by key, until when (any worker).
    leases: HashMap<String, Instant>,
}

impl KvCache {
    const MAX_ENTRIES: usize = 10_000;

    pub fn get(&mut self, key: &str) -> Option<String> {
        match self.entries.get(key) {
            Some((v, until, _)) if *until > Instant::now() => Some(v.clone()),
            Some(_) => {
                self.remove(key);
                None
            }
            None => None,
        }
    }

    pub fn set(&mut self, key: String, value: String, ttl: Duration, tags: Vec<String>) {
        if self.entries.len() >= Self::MAX_ENTRIES && !self.entries.contains_key(&key) {
            let now = Instant::now();
            let expired: Vec<String> =
                self.entries.iter().filter(|(_, e)| e.1 <= now).map(|(k, _)| k.clone()).collect();
            for k in expired {
                self.remove(&k);
            }
            if self.entries.len() >= Self::MAX_ENTRIES
                && let Some(k) = self.entries.keys().next().cloned()
            {
                self.remove(&k);
            }
        }
        self.remove(&key);
        self.leases.remove(&key);
        for t in &tags {
            self.tags.entry(t.clone()).or_default().insert(key.clone());
        }
        self.entries.insert(key, (value, until(ttl), tags));
    }

    /// Claim the right to compute `key` for up to `ttl`. False while another caller (on any
    /// worker) holds it; it ends when the value is set, the holder releases it, or it expires.
    pub fn lease(&mut self, key: &str, ttl: Duration) -> bool {
        let now = Instant::now();
        if self.leases.get(key).is_some_and(|until| *until > now) {
            return false;
        }
        if self.leases.len() >= Self::MAX_ENTRIES {
            self.leases.retain(|_, until| *until > now);
        }
        self.leases.insert(key.to_string(), until(ttl));
        true
    }

    pub fn release(&mut self, key: &str) {
        self.leases.remove(key);
    }

    /// Live keys starting with `prefix`, sorted.
    pub fn keys(&self, prefix: &str) -> Vec<String> {
        let now = Instant::now();
        let mut keys: Vec<String> =
            self.entries.iter().filter(|(k, e)| k.starts_with(prefix) && e.1 > now).map(|(k, _)| k.clone()).collect();
        keys.sort();
        keys
    }

    /// Remove `key` and every entry tagged `key`.
    pub fn invalidate(&mut self, key_or_tag: &str) {
        self.remove(key_or_tag);
        for k in self.tags.remove(key_or_tag).unwrap_or_default() {
            self.remove(&k);
        }
    }

    fn remove(&mut self, key: &str) {
        if let Some((_, _, tags)) = self.entries.remove(key) {
            for t in tags {
                if let Some(set) = self.tags.get_mut(&t) {
                    set.remove(key);
                    if set.is_empty() {
                        self.tags.remove(&t);
                    }
                }
            }
        }
    }
}

/// First message of every response.
#[derive(Debug, Clone, Deserialize)]
pub struct Head {
    pub status: u16,
    #[serde(default)]
    pub headers: Vec<(String, String)>,
    /// Present for rendered pages: the body is the app markup, the host wraps it in a document.
    #[serde(default)]
    pub page: Option<PageHead>,
    /// `"not-found"` when the app has no not-found page.
    #[serde(default)]
    pub builtin: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct PageHead {
    #[serde(default)]
    pub meta: serde_json::Map<String, serde_json::Value>,
    /// JSON for the `__FORGE_DATA__` script, already safe to inline.
    pub boot: String,
    /// The route that rendered (the not-found page when the loader said so).
    pub route: String,
    #[serde(default = "yes")]
    pub ssr: bool,
}

fn yes() -> bool {
    true
}

pub(crate) enum Event {
    Head(String),
    Data(Bytes),
}

/// The write side of one response, held by the worker.
#[derive(Clone)]
pub(crate) struct Sink {
    tx: mpsc::UnboundedSender<Event>,
    queued: Arc<AtomicUsize>,
    drained: Arc<Notify>,
}

impl Sink {
    /// 0 = accepted, 1 = accepted but over the high-water mark, 2 = client gone.
    pub(crate) fn send(&self, event: Event) -> u8 {
        let len = match &event {
            Event::Data(b) => b.len(),
            Event::Head(_) => 0,
        };
        let total = self.queued.fetch_add(len, Ordering::AcqRel) + len;
        if self.tx.send(event).is_err() {
            return 2;
        }
        u8::from(total > HIGH_WATER)
    }

    pub(crate) async fn drained(&self) {
        loop {
            let wait = self.drained.notified();
            if self.queued.load(Ordering::Acquire) <= LOW_WATER || self.tx.is_closed() {
                return;
            }
            wait.await;
        }
    }
}

/// The read side: a streaming response body.
pub struct Body {
    rx: mpsc::UnboundedReceiver<Event>,
    queued: Arc<AtomicUsize>,
    drained: Arc<Notify>,
    /// Dropping the body before the response ends aborts the request in JS.
    guard: Option<AbortGuard>,
}

impl Body {
    pub async fn next(&mut self) -> Option<Bytes> {
        loop {
            let Some(event) = self.rx.recv().await else {
                if let Some(g) = &mut self.guard {
                    g.armed = false;
                }
                return None;
            };
            match event {
                Event::Data(b) => {
                    self.queued.fetch_sub(b.len(), Ordering::AcqRel);
                    self.drained.notify_waiters();
                    if !b.is_empty() {
                        return Some(b);
                    }
                }
                Event::Head(_) => {}
            }
        }
    }

    pub async fn collect(mut self) -> Vec<u8> {
        let mut out = Vec::new();
        while let Some(b) = self.next().await {
            out.extend_from_slice(&b);
        }
        out
    }

    pub fn into_stream(self) -> impl futures_util::Stream<Item = Result<Bytes, std::io::Error>> + Send + 'static {
        futures_util::stream::unfold(self, |mut body| async move { body.next().await.map(|b| (Ok(b), body)) })
    }
}

pub struct Reply {
    pub head: Head,
    pub body: Body,
}

pub(crate) enum Job {
    Request {
        id: u64,
        request: String,
        body: Option<Bytes>,
        sink: Sink,
    },
    /// The client went away or the request timed out.
    Abort(u64),
    Socket(SocketJob),
    #[cfg(test)]
    Debug(oneshot::Sender<host::DebugCounts>),
}

pub(crate) enum SocketJob {
    Open { sid: u64, request: String },
    Message { sid: u64, data: WsData },
    Close { sid: u64, code: u16, reason: String },
}

#[derive(Debug, Clone)]
pub enum WsData {
    Text(String),
    Binary(Bytes),
}

#[derive(Debug)]
pub enum WsOut {
    Data(WsData),
    Close(u16, String),
}

/// Outgoing messages a client may have queued before it counts as too slow and is disconnected.
pub const SOCKET_QUEUE: usize = 1024;

struct SocketEntry {
    tx: mpsc::Sender<WsOut>,
    worker: usize,
    topics: HashSet<String>,
}

/// Every open WebSocket, so any worker (or any HTTP request) can reach any socket.
#[derive(Default)]
pub struct Sockets {
    entries: Mutex<HashMap<u64, SocketEntry>>,
    topics: Mutex<HashMap<String, HashSet<u64>>>,
}

impl Sockets {
    pub fn register(&self, sid: u64, worker: usize, tx: mpsc::Sender<WsOut>) {
        lock(&self.entries).insert(sid, SocketEntry { tx, worker, topics: HashSet::new() });
    }

    pub fn unregister(&self, sid: u64) {
        let Some(entry) = lock(&self.entries).remove(&sid) else { return };
        let mut topics = lock(&self.topics);
        for t in entry.topics {
            if let Some(set) = topics.get_mut(&t) {
                set.remove(&sid);
                if set.is_empty() {
                    topics.remove(&t);
                }
            }
        }
    }

    /// Queue a message. A client whose queue is full is too slow and gets disconnected.
    pub fn send(&self, sid: u64, out: WsOut) -> bool {
        let entries = lock(&self.entries);
        let Some(entry) = entries.get(&sid) else { return false };
        match entry.tx.try_send(out) {
            Ok(()) => true,
            Err(mpsc::error::TrySendError::Full(_)) => {
                let tx = entry.tx.clone();
                tokio::spawn(async move {
                    let _ = tx.send(WsOut::Close(1008, "client too slow".into())).await;
                });
                false
            }
            Err(_) => false,
        }
    }

    pub fn subscribe(&self, sid: u64, topic: &str) {
        let mut entries = lock(&self.entries);
        let Some(entry) = entries.get_mut(&sid) else { return };
        entry.topics.insert(topic.to_string());
        lock(&self.topics).entry(topic.to_string()).or_default().insert(sid);
    }

    pub fn unsubscribe(&self, sid: u64, topic: &str) {
        if let Some(entry) = lock(&self.entries).get_mut(&sid) {
            entry.topics.remove(topic);
        }
        let mut topics = lock(&self.topics);
        if let Some(set) = topics.get_mut(topic) {
            set.remove(&sid);
            if set.is_empty() {
                topics.remove(topic);
            }
        }
    }

    /// Send to every subscriber of `topic` (optionally except one). Returns how many were reached.
    pub fn publish(&self, topic: &str, data: WsData, except: Option<u64>) -> usize {
        let targets: Vec<u64> = match lock(&self.topics).get(topic) {
            Some(set) => set.iter().copied().filter(|s| Some(*s) != except).collect(),
            None => return 0,
        };
        targets.into_iter().filter(|sid| self.send(*sid, WsOut::Data(data.clone()))).count()
    }

    pub fn subscribers(&self, topic: &str) -> usize {
        lock(&self.topics).get(topic).map_or(0, HashSet::len)
    }

    pub fn count(&self) -> usize {
        lock(&self.entries).len()
    }

    /// Close every socket, or every socket owned by one worker.
    pub fn close_all(&self, worker: Option<usize>, code: u16, reason: &str) {
        for entry in lock(&self.entries).values() {
            if worker.is_none_or(|w| w == entry.worker) {
                let _ = entry.tx.try_send(WsOut::Close(code, reason.to_string()));
            }
        }
    }
}

/// Aborts the request in JS if the response is dropped before it finished.
struct AbortGuard {
    tx: mpsc::UnboundedSender<Job>,
    id: u64,
    armed: bool,
}

impl Drop for AbortGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = self.tx.send(Job::Abort(self.id));
        }
    }
}

struct Worker {
    tx: mpsc::UnboundedSender<Job>,
    inflight: Arc<AtomicUsize>,
}

pub struct Pool {
    workers: Vec<Worker>,
    pub shared: Arc<Shared>,
    next_id: AtomicU64,
}

#[derive(Debug)]
pub enum DispatchError {
    Timeout(Duration),
    NoResponse,
    BadHead(String),
}

impl std::error::Error for DispatchError {}

impl std::fmt::Display for DispatchError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            DispatchError::Timeout(d) => write!(f, "request timed out after {d:?}"),
            DispatchError::NoResponse => f.write_str("the JS worker ended the request without a response"),
            DispatchError::BadHead(e) => write!(f, "invalid response head: {e}"),
        }
    }
}

impl Pool {
    /// Start `workers` engines and wait until each has loaded the bundle.
    /// Fails with the bundle's top-level error if it cannot load.
    pub async fn start(shared: Arc<Shared>, workers: usize) -> Result<Self> {
        let mut pool =
            Pool { workers: Vec::with_capacity(workers), shared: shared.clone(), next_id: AtomicU64::new(1) };
        let mut ready = Vec::new();
        for i in 0..workers.max(1) {
            let (tx, rx) = mpsc::unbounded_channel();
            let (ready_tx, ready_rx) = oneshot::channel();
            let inflight = Arc::new(AtomicUsize::new(0));
            let (s, f) = (shared.clone(), inflight.clone());
            std::thread::Builder::new()
                .name(format!("forge-js-{i}"))
                // Room for QuickJS's own limit plus the Rust frames below it.
                .stack_size((16 << 20).max(shared.limits.stack_bytes + (8 << 20)))
                .spawn(move || host::run_worker(i, s, rx, f, ready_tx))
                .context("spawning JS worker")?;
            pool.workers.push(Worker { tx, inflight });
            ready.push(ready_rx);
        }
        for r in ready {
            r.await.map_err(|_| anyhow!("JS worker exited during startup"))?.map_err(|e| anyhow!("{e}"))?;
        }
        Ok(pool)
    }

    /// Send one request (a JSON object understood by `runtime/server.js`) and wait for its head.
    /// Dropping the returned future or the reply body before the response ends aborts the
    /// request in JS (its `ctx.signal` fires).
    pub async fn dispatch(&self, request: String, body: Option<Bytes>) -> Result<Reply, DispatchError> {
        self.dispatch_on(None, request, body).await
    }

    /// Like [`Pool::dispatch`], on a specific worker (`None`: the least loaded).
    pub async fn dispatch_on(
        &self,
        worker: Option<usize>,
        request: String,
        body: Option<Bytes>,
    ) -> Result<Reply, DispatchError> {
        let (tx, mut rx) = mpsc::unbounded_channel();
        let queued = Arc::new(AtomicUsize::new(0));
        let drained = Arc::new(Notify::new());
        let sink = Sink { tx, queued: queued.clone(), drained: drained.clone() };
        let worker = match worker {
            Some(i) => &self.workers[i % self.workers.len()],
            // A worker whose thread has ended cannot answer: never pick it.
            None => match self
                .workers
                .iter()
                .filter(|w| !w.tx.is_closed())
                .min_by_key(|w| w.inflight.load(Ordering::Relaxed))
            {
                Some(w) => w,
                None => return Err(DispatchError::NoResponse),
            },
        };
        let id = self.next_id();
        if worker.tx.send(Job::Request { id, request, body, sink }).is_err() {
            return Err(DispatchError::NoResponse);
        }
        let mut guard = AbortGuard { tx: worker.tx.clone(), id, armed: true };
        let timeout = self.shared.limits.timeout;
        let head = match tokio::time::timeout(timeout, rx.recv()).await {
            Err(_) => return Err(DispatchError::Timeout(timeout)),
            Ok(None) => {
                guard.armed = false;
                return Err(DispatchError::NoResponse);
            }
            Ok(Some(Event::Head(h))) => h,
            Ok(Some(Event::Data(_))) => return Err(DispatchError::BadHead("body before head".into())),
        };
        let head: Head = serde_json::from_str(&head).map_err(|e| DispatchError::BadHead(e.to_string()))?;
        Ok(Reply { head, body: Body { rx, queued, drained, guard: Some(guard) } })
    }

    pub fn next_id(&self) -> u64 {
        self.next_id.fetch_add(1, Ordering::Relaxed)
    }

    /// The worker that owns every socket for `key` (the URL path): same path, same worker,
    /// so module-level state in a socket route is one consistent room.
    pub fn socket_worker(&self, key: &str) -> usize {
        let mut h = std::collections::hash_map::DefaultHasher::new();
        key.hash(&mut h);
        (h.finish() % self.workers.len() as u64) as usize
    }

    pub(crate) fn send_socket(&self, worker: usize, job: SocketJob) -> bool {
        self.workers[worker].tx.send(Job::Socket(job)).is_ok()
    }

    pub fn len(&self) -> usize {
        self.workers.len()
    }

    pub fn is_empty(&self) -> bool {
        self.workers.is_empty()
    }

    pub fn inflight(&self) -> usize {
        self.workers.iter().map(|w| w.inflight.load(Ordering::Relaxed)).sum()
    }

    /// What worker `i` still holds: ops in flight, live timer tasks, response bodies.
    #[cfg(test)]
    async fn debug_counts(&self, i: usize) -> host::DebugCounts {
        let (tx, rx) = oneshot::channel();
        self.workers[i].tx.send(Job::Debug(tx)).expect("worker alive");
        rx.await.expect("worker answers")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn kv_cache_ttl_and_tags() {
        let mut c = KvCache::default();
        c.set("a".into(), "1".into(), Duration::from_secs(60), vec!["posts".into()]);
        c.set("b".into(), "2".into(), Duration::from_secs(60), vec!["posts".into(), "x".into()]);
        c.set("c".into(), "3".into(), Duration::ZERO, vec![]);
        assert_eq!(c.get("a").as_deref(), Some("1"));
        assert_eq!(c.get("c"), None);
        assert_eq!(c.keys(""), ["a", "b"]);
        assert_eq!(c.keys("b"), ["b"]);
        c.invalidate("posts");
        assert_eq!(c.get("a"), None);
        assert_eq!(c.get("b"), None);
        assert!(c.tags.is_empty());
    }

    /// A raw server bundle: `kind` picks a handler, the reply is its return value as text.
    const BUNDLE: &str = r#"
const host = globalThis.__forge_take_host();
const handlers = {
  cycles() {
    for (let i = 0; i < 10000; i++) clearTimeout(setTimeout(() => {}, 60000));
    return "ok";
  },
  leak() {
    setInterval(() => {}, 5);
    setTimeout(() => {}, 60000);
    return "leaked";
  },
  idle: () => "idle",
  cache: () => String(host.cacheGet("k") ?? null),
  panic: () => host.panic(),
};
host.serve((id, json) => {
  const { kind } = JSON.parse(json);
  host.head(id, JSON.stringify({ status: 200 }));
  host.write(id, String(handlers[kind]()));
  host.end(id);
});
setInterval(() => {}, 1000);
"#;

    fn raw_limits() -> Limits {
        Limits {
            memory_bytes: 64 << 20,
            cpu: Duration::from_secs(2),
            timeout: Duration::from_secs(5),
            stack_bytes: 8 << 20,
        }
    }

    async fn raw_pool_with(request_scope: bool, dev: bool) -> Pool {
        let mut shared = Shared::new(BUNDLE, raw_limits(), HashMap::new(), Vec::new(), dev);
        shared.policy.request_scope = request_scope;
        Pool::start(Arc::new(shared), 1).await.unwrap()
    }

    async fn raw_pool(request_scope: bool) -> Pool {
        raw_pool_with(request_scope, false).await
    }

    async fn call(pool: &Pool, kind: &str) -> String {
        let reply = pool.dispatch(format!(r#"{{"kind":"{kind}"}}"#), None).await.unwrap();
        String::from_utf8(reply.body.collect().await).unwrap()
    }

    #[tokio::test]
    async fn cleared_timers_free_their_rust_task_and_op_entry() {
        let pool = raw_pool(true).await;
        let base = pool.debug_counts(0).await;
        assert_eq!(base.timer_tasks, 1, "the module-level interval");
        assert_eq!(call(&pool, "cycles").await, "ok");
        let after = pool.debug_counts(0).await;
        assert_eq!(after, base, "10k setTimeout/clearTimeout cycles leave nothing behind");
    }

    /// Worker 0's counts once `done` holds, or the last ones after 2 s. An interval's timer
    /// task ends before JS re-arms it, so one sample can land in that gap.
    async fn counts_until(pool: &Pool, done: impl Fn(&host::DebugCounts) -> bool) -> host::DebugCounts {
        let deadline = tokio::time::Instant::now() + Duration::from_secs(2);
        loop {
            let c = pool.debug_counts(0).await;
            if done(&c) || tokio::time::Instant::now() >= deadline {
                return c;
            }
            tokio::time::sleep(Duration::from_millis(1)).await;
        }
    }

    #[tokio::test]
    async fn a_finished_request_leaves_no_timer_task() {
        let pool = raw_pool(true).await;
        assert_eq!(call(&pool, "leak").await, "leaked");
        tokio::time::sleep(Duration::from_millis(30)).await;
        let c = counts_until(&pool, |c| (c.ops, c.timer_tasks) == (1, 1)).await;
        assert_eq!((c.ops, c.timer_tasks), (1, 1), "only the module-level interval remains: {c:?}");

        // Opt-out: the request's timers outlive it, as before. After 30 ms the 5 ms interval has
        // re-armed several times since the request ended.
        let pool = raw_pool(false).await;
        call(&pool, "leak").await;
        tokio::time::sleep(Duration::from_millis(30)).await;
        let c = counts_until(&pool, |c| c.timer_tasks == 3).await;
        assert_eq!(c.timer_tasks, 3, "the module interval and both request timers: {c:?}");
    }

    #[tokio::test]
    async fn a_panicking_worker_is_rebuilt() {
        let pool = raw_pool(true).await;
        if let Ok(reply) = pool.dispatch(r#"{"kind":"panic"}"#.into(), None).await {
            reply.body.collect().await;
        }
        assert_eq!(call(&pool, "idle").await, "idle", "a fresh engine answers");
    }

    #[tokio::test]
    async fn workers_share_one_compiled_bundle() {
        let shared = Arc::new(Shared::new(BUNDLE, raw_limits(), HashMap::new(), Vec::new(), false));
        let pool = Pool::start(shared.clone(), 3).await.unwrap();
        let first = lock(&shared.bytecode).clone().expect("compiled by the first worker");
        if let Ok(reply) = pool.dispatch_on(Some(1), r#"{"kind":"panic"}"#.into(), None).await {
            reply.body.collect().await;
        }
        for i in 0..3 {
            let reply = pool.dispatch_on(Some(i), r#"{"kind":"idle"}"#.into(), None).await.unwrap();
            assert_eq!(reply.body.collect().await, b"idle", "worker {i}");
        }
        let after = lock(&shared.bytecode).clone().unwrap();
        assert!(Arc::ptr_eq(&first, &after), "the rebuilt worker did not parse again");
    }

    #[tokio::test]
    async fn a_bundle_that_does_not_parse_reports_the_error() {
        let shared = Arc::new(Shared::new("let = ;", raw_limits(), HashMap::new(), Vec::new(), false));
        let e = Pool::start(shared.clone(), 2).await.err().expect("a syntax error").to_string();
        assert!(e.contains("forge:server:1:5"), "{e}");
        assert!(lock(&shared.bytecode).is_none());
    }

    #[tokio::test]
    async fn a_poisoned_shared_lock_does_not_take_workers_down() {
        let pool = raw_pool(true).await;
        let shared = pool.shared.clone();
        let _ = std::thread::spawn(move || {
            let _held = shared.cache.lock().unwrap();
            panic!("poison the cache lock");
        })
        .join();
        assert!(pool.shared.cache.is_poisoned());
        assert_eq!(call(&pool, "cache").await, "null");
        assert_eq!(call(&pool, "idle").await, "idle");
    }

    #[tokio::test]
    async fn the_dev_path_log_forgets_requests_without_request_scope() {
        let pool = raw_pool_with(false, true).await;
        for _ in 0..3 {
            assert_eq!(call(&pool, "idle").await, "idle");
        }
        assert_eq!(pool.debug_counts(0).await.paths, 0);
    }

    /// Raw host ops, as code holding them would call them: another request's body is off limits.
    #[cfg(feature = "fetch")]
    const OWNERS: &str = r#"
const host = globalThis.__forge_take_host();
let victim = null;
const meta = JSON.stringify({ url: "https://api.test/x", method: "GET", headers: [] });
const text = (b) => (b == null ? "null" : host.decode(b));
const fetched = async () => JSON.parse(await host.op((o) => host.fetch(o, meta, null)))[3];
const handlers = {
  async victim() {
    victim = await fetched();
    await host.op((o) => host.timer(o, 300));
    return text(await host.op((o) => host.read(o, victim)));
  },
  async thief(id) {
    while (victim == null) await host.op((o) => host.timer(o, 5));
    const read = await host.op((o) => host.read(o, victim)).then(text, (e) => e.message);
    host.drop(victim);
    host.head(id, JSON.stringify({ status: 200 }));
    host.write(id, `${read}|`);
    host.pipe(id, victim);
    return null;
  },
  async mine(id) {
    const h = await fetched();
    host.head(id, JSON.stringify({ status: 200 }));
    host.pipe(id, h);
    return null;
  },
};
host.serve((id, json) => {
  (async () => {
    const out = await handlers[JSON.parse(json).kind](id);
    if (out !== null) {
      host.head(id, JSON.stringify({ status: 200 }));
      host.write(id, out);
    }
    host.end(id);
  })();
});
"#;

    #[cfg(feature = "fetch")]
    #[tokio::test]
    async fn body_ops_refuse_another_requests_body() {
        let mut shared = Shared::new(OWNERS, raw_limits(), HashMap::new(), vec!["api.test".into()], false);
        let body = Fake::Body { bytes: Bytes::from_static(b"secret"), content_type: "text/plain" };
        shared.policy.provide = vec![("https://api.test/".into(), body)];
        let pool = Pool::start(Arc::new(shared), 1).await.unwrap();
        let (victim, thief) = tokio::join!(call(&pool, "victim"), call(&pool, "thief"));
        assert!(!thief.contains("secret"), "read, drop or pipe reached the victim's body: {thief}");
        assert!(thief.contains("belongs to another request"), "{thief}");
        assert_eq!(victim, "secret");
        assert_eq!(call(&pool, "mine").await, "secret", "a request still pipes its own body");
    }

    #[test]
    fn fetch_allowlist() {
        let s = Shared::new(
            "",
            Limits { memory_bytes: 0, cpu: Duration::ZERO, timeout: Duration::ZERO, stack_bytes: 8 << 20 },
            HashMap::new(),
            vec!["api.example.com".into(), "*.openai.com".into()],
            false,
        );
        assert!(s.fetch_allowed("api.example.com"));
        assert!(s.fetch_allowed("API.openai.com"));
        assert!(!s.fetch_allowed("openai.com.evil.net"));
        assert!(!s.fetch_allowed("example.com"));
    }
}
