//! One worker: a QuickJS engine, the `__host` ops it calls, and the event loop that drives it.
//!
//! Every entry into JS is attributed to an owner (a request, or nothing for module and socket
//! code) and its microtasks run to completion before the next entry, so each async op the code
//! starts belongs to whoever was running. When a request ends, the work it still owns stops.

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    panic::AssertUnwindSafe,
    rc::Rc,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, Instant},
};

use bytes::Bytes;
use futures_util::FutureExt as _;
use rquickjs::{
    Context, Ctx, Exception, Function, Module, Object, Persistent, Promise, Runtime, TypedArray, Value,
    context::intrinsic, module::WriteOptions, promise::PromiseState,
};
use tokio::sync::{mpsc, oneshot};

#[cfg(feature = "fetch")]
use super::handles::Gone;
use super::{Event, Job, Shared, Sink, SocketJob, WsData, WsOut, handles::Slab, lock};
use crate::config::Capability;

pub const HOST_JS: &str = include_str!("js/host.js");

/// The engine without `eval` and the Function constructors (`security.allowEval: false`).
type NoEval = (
    intrinsic::Date,
    intrinsic::RegExpCompiler,
    intrinsic::RegExp,
    intrinsic::Json,
    intrinsic::Proxy,
    intrinsic::MapSet,
    intrinsic::TypedArrays,
    intrinsic::Promise,
    intrinsic::Performance,
    intrinsic::WeakRef,
);

#[cfg_attr(not(feature = "fetch"), allow(dead_code))]
enum OpValue {
    Unit,
    Null,
    Text(String),
    Bytes(Vec<u8>),
}

/// Who a piece of running JS works for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(super) enum Owner {
    /// Module top level, sockets, or `server.requestScope: false`.
    Unowned,
    Request(u64),
    /// A request that ended while others ran: cancelled once the worker has no live request.
    Orphan,
}

impl Owner {
    fn tag(self) -> f64 {
        match self {
            Owner::Unowned => 0.0,
            Owner::Request(id) => id as f64,
            Owner::Orphan => -1.0,
        }
    }
    fn from_tag(tag: f64) -> Self {
        match op_id(tag) {
            Some(id) => Owner::Request(id),
            None if tag < 0.0 => Owner::Orphan,
            None => Owner::Unowned,
        }
    }
}

/// A positive integer id that a JS number holds exactly; anything else is forged.
fn op_id(v: f64) -> Option<u64> {
    (v.fract() == 0.0 && (1.0..9_007_199_254_740_992.0).contains(&v)).then_some(v as u64)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum OpKind {
    Timer,
    Fetch,
    Read,
    Drain,
}

struct OpEntry {
    owner: Owner,
    kind: OpKind,
    task: Option<tokio::task::AbortHandle>,
    begun: Instant,
}

struct Completion {
    id: u64,
    owner: Owner,
    begun: Instant,
    result: Result<OpValue, String>,
}

#[cfg(feature = "fetch")]
enum Source {
    Network(reqwest::Response),
    /// A `server.provide` fixture; `None` once read.
    Fixture(Option<Bytes>),
}

/// Orphaned ops and bodies a worker keeps before cancelling them all, even under load.
const MAX_ORPHANS: usize = 4096;

/// What [`HostState::release`] found still running for an owner.
#[derive(Debug, Default)]
struct Released {
    ops: Vec<u64>,
    timers: usize,
    fetches: usize,
}

/// Counts for tests: what a worker still holds.
#[cfg(test)]
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct DebugCounts {
    pub ops: usize,
    pub timer_tasks: usize,
    pub bodies: usize,
    pub paths: usize,
}

/// Tracks how long JS has been running so the interrupt handler can stop runaway code.
struct Clock {
    slice: Cell<Option<Instant>>,
    pump: Cell<Option<Instant>>,
    cpu: Duration,
    pump_budget: Duration,
    tripped: Cell<bool>,
}

impl Clock {
    fn begin_slice(&self) {
        self.slice.set(Some(Instant::now()));
    }
    fn over(&self) -> bool {
        let now = Instant::now();
        let slice = self.slice.get().is_some_and(|t| now - t > self.cpu);
        let pump = self.pump.get().is_some_and(|t| now - t > self.pump_budget);
        if slice || pump {
            self.tripped.set(true);
        }
        slice || pump
    }
}

struct HostState {
    shared: Arc<Shared>,
    inflight: Arc<AtomicUsize>,
    /// This worker's index in the pool (owns the sockets routed to it).
    worker: usize,
    requests: RefCell<HashMap<u64, Sink>>,
    /// Request paths, for the dev log of leaked work.
    paths: RefCell<HashMap<u64, String>>,
    /// Requests whose response ended since the last settle.
    ended: RefCell<Vec<u64>>,
    /// Who the JS running now works for.
    owner: Cell<Owner>,
    /// Async ops in flight, by id. A completion whose entry is gone is dropped.
    ops: RefCell<HashMap<u64, OpEntry>>,
    /// Live timer sleeps (tasks not yet finished or aborted).
    timer_tasks: Cell<usize>,
    #[cfg(feature = "fetch")]
    bodies: RefCell<Slab<Owner, Source>>,
    #[cfg(not(feature = "fetch"))]
    bodies: RefCell<Slab<Owner, ()>>,
    rng: Cell<u64>,
    /// JS hit the heap limit and survived: rebuild the engine after this step.
    oom: Cell<bool>,
    /// When orphaned work was first seen since the last purge of it.
    orphaned_at: Cell<Option<Instant>>,
    /// When orphaned work was last cancelled.
    purged_at: Cell<Option<Instant>>,
    comp: mpsc::UnboundedSender<Completion>,
    started: Instant,
}

/// Counts a timer task as alive until it finishes or is aborted.
struct TimerTask(Rc<HostState>);

impl TimerTask {
    fn new(s: &Rc<HostState>) -> Self {
        s.timer_tasks.set(s.timer_tasks.get() + 1);
        Self(s.clone())
    }
}

impl Drop for TimerTask {
    fn drop(&mut self) {
        self.0.timer_tasks.set(self.0.timer_tasks.get() - 1);
    }
}

fn splitmix(state: &Cell<u64>) -> u64 {
    let s = state.get().wrapping_add(0x9E37_79B9_7F4A_7C15);
    state.set(s);
    let mut z = s;
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

/// A TTL in milliseconds from JS. NaN and negatives are 0; at most [`super::MAX_TTL`].
fn ttl(ms: f64) -> Duration {
    if ms.is_nan() || ms <= 0.0 {
        return Duration::ZERO;
    }
    Duration::try_from_secs_f64(ms / 1000.0).map_or(super::MAX_TTL, |d| d.min(super::MAX_TTL))
}

/// `CapabilityError: <family> is not declared in server.capabilities`.
fn capability_error(ctx: &Ctx<'_>, cap: Capability) -> rquickjs::Error {
    named_error(ctx, "CapabilityError", &format!("{} is not declared in server.capabilities", cap.as_str()))
}

/// Throw an `Error` whose `name` is `name`.
fn named_error(ctx: &Ctx<'_>, name: &str, msg: &str) -> rquickjs::Error {
    match Exception::from_message(ctx.clone(), msg) {
        Ok(e) => match e.as_object().set("name", name) {
            Ok(()) => ctx.throw(e.into_value()),
            Err(err) => err,
        },
        Err(err) => err,
    }
}

impl HostState {
    fn send(&self, id: u64, op: &OpEntry, result: Result<OpValue, String>) {
        let _ = self.comp.send(Completion { id, owner: op.owner, begun: op.begun, result });
    }
    /// Finish op `id`; nothing happens if it was cancelled or released.
    fn complete(&self, id: u64, result: Result<OpValue, String>) {
        let entry = self.ops.borrow_mut().remove(&id);
        if let Some(e) = entry {
            self.send(id, &e, result);
        }
    }
    fn sink(&self, req: f64) -> Option<Sink> {
        self.requests.borrow().get(&op_id(req)?).cloned()
    }
    fn need(&self, ctx: &Ctx<'_>, cap: Capability) -> rquickjs::Result<()> {
        if self.shared.policy.allows(cap) { Ok(()) } else { Err(capability_error(ctx, cap)) }
    }
    /// The owner new work belongs to: a request that already ended hands it to `Orphan`.
    fn current(&self) -> Owner {
        if !self.shared.policy.request_scope {
            return Owner::Unowned;
        }
        match self.owner.get() {
            Owner::Request(id) if !self.requests.borrow().contains_key(&id) => Owner::Orphan,
            o => o,
        }
    }
    /// Register async op `id` for the current owner. Rejects forged and reused ids.
    fn begin(&self, ctx: &Ctx<'_>, id: f64, kind: OpKind) -> rquickjs::Result<u64> {
        let Some(id) = op_id(id) else { return Err(Exception::throw_type(ctx, "invalid op id")) };
        let mut ops = self.ops.borrow_mut();
        if ops.contains_key(&id) {
            return Err(Exception::throw_type(ctx, "op id already in use"));
        }
        ops.insert(id, OpEntry { owner: self.current(), kind, task: None, begun: Instant::now() });
        Ok(id)
    }
    fn attach(&self, id: u64, task: tokio::task::JoinHandle<()>) {
        match self.ops.borrow_mut().get_mut(&id) {
            Some(e) => e.task = Some(task.abort_handle()),
            None => task.abort(),
        }
    }
    /// May the code running now use work tagged `tag`? Module-level work is shared; a request's
    /// is its own (an ended request's, once orphaned, is shared by ended requests until cancelled).
    fn may_use(&self, tag: Owner) -> bool {
        tag == Owner::Unowned || tag == self.current()
    }
    /// Cancel op `id`: 1 cancelled, 0 refused (another request's), 2 no such op.
    fn cancel(&self, id: u64) -> u8 {
        let mut ops = self.ops.borrow_mut();
        let Some(owner) = ops.get(&id).map(|e| e.owner) else { return 2 };
        if !self.may_use(owner) {
            return 0;
        }
        if let Some(t) = ops.remove(&id).and_then(|e| e.task) {
            t.abort();
        }
        1
    }
    /// The response for request `id` ended: no more output, and its work is released.
    fn finish(&self, id: u64) {
        if self.requests.borrow_mut().remove(&id).is_some() {
            self.inflight.fetch_sub(1, Ordering::AcqRel);
            self.ended.borrow_mut().push(id);
        }
    }
    fn random(&self, buf: &mut [u8]) -> Result<(), String> {
        if self.shared.policy.seed.is_none() {
            return getrandom::fill(buf).map_err(|e| e.to_string());
        }
        for chunk in buf.chunks_mut(8) {
            chunk.copy_from_slice(&splitmix(&self.rng).to_le_bytes()[..chunk.len()]);
        }
        Ok(())
    }
    /// End `owner`'s work: cancel it (`cancel`), or hand it to `Orphan` while other requests run.
    fn release(&self, owner: Owner, cancel: bool) -> Released {
        let mut out = Released::default();
        let mut ops = self.ops.borrow_mut();
        let ids: Vec<u64> = ops.iter().filter(|(_, e)| e.owner == owner).map(|(id, _)| *id).collect();
        for id in ids {
            let kind = ops[&id].kind;
            match kind {
                OpKind::Timer => out.timers += 1,
                OpKind::Fetch | OpKind::Read => out.fetches += 1,
                OpKind::Drain => {}
            }
            if cancel {
                if let Some(t) = ops.remove(&id).and_then(|e| e.task) {
                    t.abort();
                }
                out.ops.push(id);
            } else if let Some(e) = ops.get_mut(&id) {
                e.owner = Owner::Orphan;
            }
        }
        drop(ops);
        let mut bodies = self.bodies.borrow_mut();
        out.fetches += if cancel { bodies.revoke(owner) } else { bodies.retag(owner, Owner::Orphan) };
        if cancel && owner == Owner::Orphan {
            self.orphaned_at.set(None);
            self.purged_at.set(Some(Instant::now()));
        }
        out
    }
    /// Ops and bodies left by requests that ended while others ran.
    fn orphans(&self) -> usize {
        self.ops.borrow().values().filter(|e| e.owner == Owner::Orphan).count()
            + self.bodies.borrow().count(Owner::Orphan)
    }
    /// Orphans are cancelled once the worker is idle, once the oldest is `timeoutMs` old, or
    /// once there are too many, so steady load cannot keep leaked work alive.
    fn orphans_due(&self, quiet: bool) -> bool {
        let n = self.orphans();
        if n == 0 {
            return false;
        }
        let since = *self.orphaned_at.get().get_or_insert_with(Instant::now);
        self.orphaned_at.set(Some(since));
        quiet || since.elapsed() >= self.shared.limits.timeout || n > MAX_ORPHANS
    }
    /// An orphan's completion for an op started before the last orphan purge: drop it, since
    /// the code it would resume was cancelled with the rest.
    fn purged(&self, c: &Completion) -> bool {
        c.owner == Owner::Orphan && self.purged_at.get().is_some_and(|p| c.begun <= p)
    }
    /// Request ids still in flight, as the tags of their queued tasks.
    fn live_tags(&self) -> Vec<f64> {
        self.requests.borrow().keys().map(|id| Owner::Request(*id).tag()).collect()
    }
    #[cfg(test)]
    fn counts(&self) -> DebugCounts {
        DebugCounts {
            ops: self.ops.borrow().len(),
            timer_tasks: self.timer_tasks.get(),
            bodies: self.bodies.borrow().len(),
            paths: self.paths.borrow().len(),
        }
    }
}

pub(super) fn run_worker(
    index: usize,
    shared: Arc<Shared>,
    jobs: mpsc::UnboundedReceiver<Job>,
    inflight: Arc<AtomicUsize>,
    ready: oneshot::Sender<Result<(), String>>,
) {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build().expect("worker event loop");
    let local = tokio::task::LocalSet::new();
    local.block_on(&rt, worker_loop(index, shared, jobs, inflight, ready));
}

async fn worker_loop(
    index: usize,
    shared: Arc<Shared>,
    mut jobs: mpsc::UnboundedReceiver<Job>,
    inflight: Arc<AtomicUsize>,
    ready: oneshot::Sender<Result<(), String>>,
) {
    let mut ready = Some(ready);
    loop {
        // A panic in a host op unwinds out of the engine: drop it and build a new one, so one
        // bad request never takes the worker (and every request routed to it) down for good.
        let turn = AssertUnwindSafe(async {
            let mut engine = match Engine::new(index, shared.clone(), inflight.clone()).await {
                Ok(engine) => engine,
                Err(e) => return Turn::Failed(e),
            };
            if let Some(r) = ready.take() {
                let _ = r.send(Ok(()));
            }
            match engine.run(&mut jobs).await {
                None => Turn::Stop,
                Some(reason) => Turn::Recycle(reason),
            }
        })
        .catch_unwind()
        .await;
        match turn {
            Ok(Turn::Stop) => return,
            Ok(Turn::Recycle(reason)) => eprintln!("[forge] recycling JS worker: {reason}"),
            Ok(Turn::Failed(e)) => {
                if let Some(r) = ready.take() {
                    let _ = r.send(Err(e));
                    return;
                }
                eprintln!("[forge] JS worker failed to restart: {e}");
                tokio::time::sleep(Duration::from_secs(1)).await;
            }
            Err(_) => eprintln!("[forge] recycling JS worker: a host op panicked"),
        }
    }
}

enum Turn {
    Stop,
    Recycle(String),
    Failed(String),
}

/// Prelude functions Rust calls, taken off the global object before app code runs.
struct Hooks {
    resolve: Persistent<Function<'static>>,
    peek: Persistent<Function<'static>>,
    run: Persistent<Function<'static>>,
    forget: Persistent<Function<'static>>,
    /// `(kind, …)`: the dispatch, abort and socket handlers the runtime registered.
    entry: Persistent<Function<'static>>,
}

struct Engine {
    // Field order matters: JS values, then the context, drop before the runtime.
    hooks: Hooks,
    ctx: Context,
    rt: Runtime,
    st: Rc<HostState>,
    clock: Rc<Clock>,
    comp_rx: mpsc::UnboundedReceiver<Completion>,
}

impl Drop for Engine {
    fn drop(&mut self) {
        // Pending responses on this engine end now (their clients see a 500 or a cut stream).
        let n = self.st.requests.borrow_mut().drain().count();
        self.st.inflight.fetch_sub(n, Ordering::AcqRel);
        // Timers die with the engine.
        for (_, e) in self.st.ops.borrow_mut().drain() {
            if let Some(t) = e.task {
                t.abort();
            }
        }
        // Socket state lived in this engine; clients reconnect to the replacement.
        self.st.shared.sockets.close_all(Some(self.st.worker), 1012, "worker restarted");
    }
}

/// Compile `code` as a module in a throwaway full context, for a context that cannot parse.
fn compile(rt: &Runtime, name: &str, code: &str) -> Result<Vec<u8>, String> {
    let full = Context::full(rt).map_err(|e| e.to_string())?;
    full.with(|ctx| {
        let m = Module::declare(ctx.clone(), name, code).map_err(|e| describe(&ctx, e))?;
        m.write(WriteOptions::default()).map_err(|e| describe(&ctx, e))
    })
}

/// The prelude and the server bundle, compiled once per [`Shared`] and loaded by every worker.
pub(super) struct Bytecode {
    host: Vec<u8>,
    server: Vec<u8>,
}

/// The shared bytecode. The first worker parses; the others, and every worker rebuilt after a
/// crash, only load. A failure is not remembered: the next worker reports its own.
fn compiled(rt: &Runtime, shared: &Shared) -> Result<Arc<Bytecode>, String> {
    let mut slot = lock(&shared.bytecode);
    if let Some(bytecode) = &*slot {
        return Ok(bytecode.clone());
    }
    let bytecode = Arc::new(Bytecode {
        host: compile(rt, "forge:host", HOST_JS)?,
        server: compile(rt, "forge:server", &shared.code)?,
    });
    *slot = Some(bytecode.clone());
    Ok(bytecode)
}

/// Evaluate a compiled module; the promise settles when its top-level await does.
fn load<'js>(ctx: &Ctx<'js>, bytes: &[u8]) -> Result<Promise<'js>, String> {
    // SAFETY: the bytes come from `compile` in this process (same engine build); they are
    // private to `Shared` and never read from disk or app code.
    let m = unsafe { Module::load(ctx.clone(), bytes) }.map_err(|e| describe(ctx, e))?;
    m.eval().map(|(_, p)| p).map_err(|e| describe(ctx, e))
}

impl Engine {
    async fn new(worker: usize, shared: Arc<Shared>, inflight: Arc<AtomicUsize>) -> Result<Self, String> {
        let rt = Runtime::new().map_err(|e| e.to_string())?;
        if shared.limits.memory_bytes > 0 {
            rt.set_memory_limit(shared.limits.memory_bytes);
        }
        rt.set_max_stack_size(shared.limits.stack_bytes);
        let clock = Rc::new(Clock {
            slice: Cell::new(None),
            pump: Cell::new(None),
            cpu: shared.limits.cpu.max(Duration::from_millis(10)),
            pump_budget: (shared.limits.cpu * 5).max(shared.limits.timeout),
            tripped: Cell::new(false),
        });
        let c = clock.clone();
        rt.set_interrupt_handler(Some(Box::new(move || c.over())));
        let allow_eval = shared.policy.allow_eval;
        // Without eval the engine cannot parse: the prelude and bundle arrive as bytecode.
        let compiled = if allow_eval { None } else { Some(compiled(&rt, &shared)?) };
        let ctx =
            if allow_eval { Context::full(&rt) } else { Context::custom::<NoEval>(&rt) }.map_err(|e| e.to_string())?;
        let (comp, comp_rx) = mpsc::unbounded_channel();
        let seed = match shared.policy.seed {
            Some(s) => s ^ (worker as u64).wrapping_mul(0x9E37_79B9_7F4A_7C15),
            None => {
                let mut b = [0u8; 8];
                getrandom::fill(&mut b).map_err(|e| e.to_string())?;
                u64::from_le_bytes(b)
            }
        };
        let st = Rc::new(HostState {
            shared: shared.clone(),
            inflight,
            worker,
            requests: RefCell::new(HashMap::new()),
            paths: RefCell::new(HashMap::new()),
            ended: RefCell::new(Vec::new()),
            owner: Cell::new(Owner::Unowned),
            ops: RefCell::new(HashMap::new()),
            timer_tasks: Cell::new(0),
            bodies: RefCell::new(Slab::default()),
            rng: Cell::new(seed),
            oom: Cell::new(false),
            orphaned_at: Cell::new(None),
            purged_at: Cell::new(None),
            comp,
            started: Instant::now(),
        });

        clock.begin_slice();
        let installed = ctx.with(|ctx| {
            install(&ctx, &st).map_err(|e| describe(&ctx, e))?;
            match &compiled {
                None => ctx.eval::<(), _>(HOST_JS).map_err(|e| describe(&ctx, e))?,
                Some(bytecode) => {
                    let p = load(&ctx, &bytecode.host)?;
                    if let Some(Err(e)) = p.result::<Value>() {
                        return Err(describe(&ctx, e));
                    }
                }
            }
            let g = ctx.globals();
            let take = |name: &str| -> Result<Persistent<Function<'static>>, String> {
                let f: Function = g.get(name).map_err(|e| describe(&ctx, e))?;
                g.remove(name).map_err(|e| describe(&ctx, e))?;
                Ok(Persistent::save(&ctx, f))
            };
            let hooks = Hooks {
                resolve: take("__forge_resolve")?,
                peek: take("__forge_tick")?,
                run: take("__forge_run")?,
                forget: take("__forge_forget")?,
                entry: take("__forge_entry")?,
            };
            let p = match &compiled {
                None => Module::evaluate(ctx.clone(), "forge:server", shared.code.as_bytes())
                    .map_err(|e| describe(&ctx, e))?,
                Some(bytecode) => load(&ctx, &bytecode.server)?,
            };
            Ok::<_, String>((hooks, Persistent::save(&ctx, p)))
        });
        clock.slice.set(None);
        if clock.tripped.get() {
            return Err(format!("JS ran longer than the CPU budget ({:?})", clock.cpu));
        }
        let (hooks, promise) = installed?;
        let mut engine = Engine { hooks, ctx, rt, st, clock, comp_rx };

        let deadline = Instant::now() + shared.limits.timeout.max(Duration::from_secs(5));
        loop {
            engine.pump()?;
            let state = engine.ctx.with(|ctx| {
                let p: Promise = promise.clone().restore(&ctx).map_err(|e| e.to_string())?;
                Ok::<_, String>(match p.state() {
                    PromiseState::Pending => None,
                    PromiseState::Resolved => Some(Ok(())),
                    PromiseState::Rejected => Some(Err(match p.result::<Value>() {
                        Some(Err(e)) => describe(&ctx, e),
                        _ => "server bundle failed to load".to_string(),
                    })),
                })
            })?;
            match state {
                Some(Ok(())) => break,
                Some(Err(e)) => return Err(e),
                None => match tokio::time::timeout_at(deadline.into(), engine.comp_rx.recv()).await {
                    Ok(Some(c)) => engine.resolve(c)?,
                    _ => return Err("server bundle did not finish loading (top-level await never settled)".into()),
                },
            }
        }
        drop(promise);
        let entry = engine.hooks.entry.clone();
        let ok = engine.ctx.with(|ctx| {
            entry.restore(&ctx).and_then(|f| f.call::<_, bool>(("ready",))).map_err(|e| describe(&ctx, e))
        })?;
        if !ok {
            return Err("server bundle did not register a request handler".into());
        }
        Ok(engine)
    }

    /// Run JS with the CPU clock armed.
    fn enter<R>(&self, f: impl FnOnce(Ctx<'_>, &Rc<HostState>) -> Result<R, String>) -> Result<R, String> {
        self.clock.begin_slice();
        let out = self.ctx.with(|ctx| f(ctx, &self.st));
        self.clock.slice.set(None);
        if self.clock.tripped.get() {
            return Err(format!("JS ran longer than the CPU budget ({:?})", self.clock.cpu));
        }
        out
    }

    /// Run every pending microtask. `Err` only for limits that end the engine.
    fn run_jobs(&mut self) -> Result<(), String> {
        let outer = self.clock.pump.get().is_some();
        if !outer {
            self.clock.pump.set(Some(Instant::now()));
        }
        let result = loop {
            self.clock.begin_slice();
            match self.rt.execute_pending_job() {
                Ok(true) => {}
                Ok(false) => break Ok(()),
                Err(e) => {
                    let msg = e.0.with(|ctx| describe_value(&ctx, ctx.catch()));
                    if self.clock.tripped.get() || msg.contains("out of memory") {
                        break Err(msg);
                    }
                    eprintln!("[forge] uncaught: {msg}");
                }
            }
        };
        self.clock.slice.set(None);
        if !outer {
            self.clock.pump.set(None);
        }
        result
    }

    /// One entry into JS for `owner`, with the microtasks it queued. The outer `Err` is fatal
    /// (CPU or heap limit); the inner one is what `f` returned.
    fn call<R>(
        &mut self,
        owner: Owner,
        f: impl FnOnce(Ctx<'_>, &Rc<HostState>) -> Result<R, String>,
    ) -> Result<Result<R, String>, String> {
        self.st.owner.set(owner);
        let out = self.enter(f);
        let tripped = self.clock.tripped.get();
        let jobs = if tripped { Ok(()) } else { self.run_jobs() };
        self.st.owner.set(Owner::Unowned);
        if tripped {
            return Err(out
                .err()
                .unwrap_or_else(|| format!("JS ran longer than the CPU budget ({:?})", self.clock.cpu)));
        }
        jobs?;
        Ok(out)
    }

    /// [`Engine::call`], then end the work of requests that finished meanwhile.
    fn window<R>(
        &mut self,
        owner: Owner,
        f: impl FnOnce(Ctx<'_>, &Rc<HostState>) -> Result<R, String>,
    ) -> Result<Result<R, String>, String> {
        let out = self.call(owner, f)?;
        self.settle()?;
        Ok(out)
    }

    /// Release ended requests: cancel their work when no other request runs, else orphan it.
    /// Orphans go once the worker is quiet, too old or too many ([`HostState::orphans_due`]).
    fn settle(&mut self) -> Result<(), String> {
        for _ in 0..8 {
            let ended = std::mem::take(&mut *self.st.ended.borrow_mut());
            let quiet = self.st.requests.borrow().is_empty();
            if !self.st.shared.policy.request_scope {
                // Nothing is owned: just forget the paths kept for the dev log.
                let mut paths = self.st.paths.borrow_mut();
                for id in ended {
                    paths.remove(&id);
                }
                return Ok(());
            }
            let due = self.st.orphans_due(quiet);
            if ended.is_empty() && !due {
                return Ok(());
            }
            for id in ended {
                let gone = self.st.release(Owner::Request(id), quiet);
                let path = self.st.paths.borrow_mut().remove(&id);
                if let (true, Some(path)) = (self.st.shared.dev && gone.timers + gone.fetches > 0, path) {
                    let when = if quiet {
                        "cancelled"
                    } else {
                        "cancelled once no other request is running, or within timeoutMs"
                    };
                    eprintln!(
                        "forge: request {path} ended with {} timers, {} fetch bodies still pending ({when})",
                        gone.timers, gone.fetches
                    );
                }
                self.forget(Owner::Request(id), gone.ops, quiet.then(Vec::new))?;
            }
            if quiet || self.st.orphans_due(quiet) {
                let gone = self.st.release(Owner::Orphan, true);
                if self.st.shared.dev && gone.timers + gone.fetches > 0 {
                    eprintln!(
                        "forge: cancelled {} timers, {} fetch bodies left by requests that ended",
                        gone.timers, gone.fetches
                    );
                }
                let keep = self.st.live_tags();
                self.forget(Owner::Orphan, gone.ops, Some(keep))?;
            }
        }
        Ok(())
    }

    /// Tell the prelude which ops will never complete. With `keep`, it also drops queued tasks
    /// of every request not listed (module-level tasks stay).
    fn forget(&mut self, owner: Owner, ops: Vec<u64>, keep: Option<Vec<f64>>) -> Result<(), String> {
        if ops.is_empty() && keep.is_none() {
            return Ok(());
        }
        let hook = self.hooks.forget.clone();
        let ids: Vec<f64> = ops.into_iter().map(|id| id as f64).collect();
        if let Err(e) = self.call(owner, move |ctx, _| {
            let f = hook.restore(&ctx).map_err(|e| describe(&ctx, e))?;
            f.call::<_, ()>((ids, keep)).map_err(|e| describe(&ctx, e))
        })? {
            eprintln!("[forge] {e}");
        }
        Ok(())
    }

    /// `None` when the pool shuts down, `Some(reason)` when this engine must be replaced.
    async fn run(&mut self, jobs: &mut mpsc::UnboundedReceiver<Job>) -> Option<String> {
        loop {
            let step = tokio::select! {
                biased;
                Some(c) = self.comp_rx.recv() => self.resolve(c),
                job = jobs.recv() => match job {
                    Some(job) => self.dispatch(job),
                    None => return None,
                },
            };
            let step = step.and_then(|_| {
                while let Ok(c) = self.comp_rx.try_recv() {
                    self.resolve(c)?;
                }
                self.pump()
            });
            if let Err(reason) = step {
                return Some(reason);
            }
            if self.st.oom.get() {
                return Some("JS ran out of heap (memoryLimitMb)".into());
            }
            if self.st.requests.borrow().is_empty() {
                let usage = self.rt.memory_usage();
                let limit = self.st.shared.limits.memory_bytes as i64;
                if limit > 0 && usage.malloc_size > limit / 2 {
                    self.rt.run_gc();
                    if self.rt.memory_usage().malloc_size > limit * 3 / 4 {
                        return Some("heap stayed above 75% of memoryLimitMb while idle".into());
                    }
                }
            }
        }
    }

    fn dispatch(&mut self, job: Job) -> Result<(), String> {
        match job {
            Job::Request { id, request, body, sink } => self.request(id, request, body, sink),
            Job::Abort(id) => {
                if !self.st.requests.borrow().contains_key(&id) {
                    return Ok(()); // already finished
                }
                self.st.finish(id);
                let entry = self.hooks.entry.clone();
                self.window(Owner::Request(id), move |ctx, _| {
                    let f = entry.restore(&ctx).map_err(|e| describe(&ctx, e))?;
                    f.call::<_, ()>(("abort", id as f64)).map_err(|e| describe(&ctx, e))
                })?
            }
            Job::Socket(job) => {
                let (kind, sid) = match &job {
                    SocketJob::Open { sid, .. } => ("open", *sid),
                    SocketJob::Message { sid, .. } => ("message", *sid),
                    SocketJob::Close { sid, .. } => ("close", *sid),
                };
                let entry = self.hooks.entry.clone();
                let result = self.window(Owner::Unowned, move |ctx, _| {
                    let f = entry.restore(&ctx).map_err(|e| describe(&ctx, e))?;
                    let text = |s: &str| rquickjs::String::from_str(ctx.clone(), s).map(|s| s.into_value());
                    let (a, b): (rquickjs::Result<Value>, rquickjs::Result<Value>) = match &job {
                        SocketJob::Open { request, .. } => (text(request), Ok(Value::new_undefined(ctx.clone()))),
                        SocketJob::Message { data: WsData::Text(t), .. } => {
                            (text(t), Ok(Value::new_bool(ctx.clone(), false)))
                        }
                        SocketJob::Message { data: WsData::Binary(b), .. } => (
                            TypedArray::<u8>::new(ctx.clone(), b.to_vec()).map(|a| a.into_value()),
                            Ok(Value::new_bool(ctx.clone(), true)),
                        ),
                        SocketJob::Close { code, reason, .. } => {
                            (Ok(Value::new_int(ctx.clone(), *code as i32)), text(reason))
                        }
                    };
                    let (a, b) = (a.map_err(|e| describe(&ctx, e))?, b.map_err(|e| describe(&ctx, e))?);
                    f.call::<_, ()>(("socket", kind, sid as f64, a, b)).map_err(|e| describe(&ctx, e))
                })?;
                if let Err(e) = result {
                    eprintln!("[forge] socket {kind} failed: {e}");
                    self.st.shared.sockets.send(sid, WsOut::Close(1011, "server error".into()));
                }
                Ok(())
            }
            #[cfg(test)]
            Job::Debug(reply) => {
                // Behind every task already queued, so aborted timers have been dropped.
                let st = self.st.clone();
                tokio::task::spawn_local(async move {
                    tokio::task::yield_now().await;
                    let _ = reply.send(st.counts());
                });
                Ok(())
            }
        }
    }

    fn request(&mut self, id: u64, request: String, body: Option<Bytes>, sink: Sink) -> Result<(), String> {
        if self.st.shared.dev {
            let path = serde_json::from_str::<serde_json::Value>(&request)
                .ok()
                .and_then(|v| v.get("pathname").and_then(|p| p.as_str()).map(str::to_string))
                .unwrap_or_else(|| "?".into());
            self.st.paths.borrow_mut().insert(id, path);
        }
        self.st.requests.borrow_mut().insert(id, sink);
        self.st.inflight.fetch_add(1, Ordering::AcqRel);
        let entry = self.hooks.entry.clone();
        let result = self.window(Owner::Request(id), move |ctx, _| {
            let f = entry.restore(&ctx).map_err(|e| describe(&ctx, e))?;
            let body: Value = match body {
                Some(b) => TypedArray::<u8>::new(ctx.clone(), b.to_vec()).map_err(|e| describe(&ctx, e))?.into_value(),
                None => Value::new_null(ctx.clone()),
            };
            f.call::<_, ()>(("dispatch", id as f64, request, body)).map_err(|e| describe(&ctx, e))
        })?;
        if let Err(e) = result {
            eprintln!("[forge] dispatch failed: {e}");
            self.st.finish(id);
            self.settle()?;
        }
        Ok(())
    }

    fn resolve(&mut self, c: Completion) -> Result<(), String> {
        if self.st.purged(&c) {
            return self.forget(Owner::Orphan, vec![c.id], None);
        }
        let hook = self.hooks.resolve.clone();
        self.window(c.owner, move |ctx, _| {
            let f = hook.restore(&ctx).map_err(|e| describe(&ctx, e))?;
            let (ok, value): (bool, Value) = match c.result {
                Ok(OpValue::Unit) => (true, Value::new_undefined(ctx.clone())),
                Ok(OpValue::Null) => (true, Value::new_null(ctx.clone())),
                Ok(OpValue::Text(s)) => {
                    (true, rquickjs::String::from_str(ctx.clone(), &s).map_err(|e| describe(&ctx, e))?.into_value())
                }
                Ok(OpValue::Bytes(b)) => {
                    (true, TypedArray::<u8>::new(ctx.clone(), b).map_err(|e| describe(&ctx, e))?.into_value())
                }
                Err(e) => {
                    (false, rquickjs::String::from_str(ctx.clone(), &e).map_err(|e| describe(&ctx, e))?.into_value())
                }
            };
            f.call::<_, ()>((c.id as f64, ok, value)).map_err(|e| describe(&ctx, e))
        })?
    }

    /// Run microtasks and macrotasks until JS is idle. Each macrotask runs for the owner that
    /// queued it, followed by its microtasks.
    fn pump(&mut self) -> Result<(), String> {
        self.clock.pump.set(Some(Instant::now()));
        let result = (|| loop {
            self.run_jobs()?;
            let peek = self.hooks.peek.clone();
            let next = self.enter(|ctx, _| {
                let f = peek.restore(&ctx).map_err(|e| describe(&ctx, e))?;
                f.call::<_, Option<f64>>(()).map_err(|e| describe(&ctx, e))
            });
            if self.clock.tripped.get() {
                return Err(format!("JS ran longer than the CPU budget ({:?})", self.clock.cpu));
            }
            let owner = match next {
                Ok(Some(tag)) => Owner::from_tag(tag),
                Ok(None) => return Ok(()),
                Err(e) if e.contains("out of memory") => return Err(e),
                Err(e) => {
                    eprintln!("[forge] {e}");
                    return Ok(());
                }
            };
            let run = self.hooks.run.clone();
            match self.window(owner, move |ctx, _| {
                let f = run.restore(&ctx).map_err(|e| describe(&ctx, e))?;
                f.call::<_, ()>(()).map_err(|e| describe(&ctx, e))
            })? {
                Err(e) if e.contains("out of memory") => return Err(e),
                Err(e) => eprintln!("[forge] {e}"),
                Ok(()) => {}
            }
        })();
        self.clock.slice.set(None);
        self.clock.pump.set(None);
        result
    }
}

fn describe(ctx: &Ctx<'_>, e: rquickjs::Error) -> String {
    match e {
        rquickjs::Error::Exception => describe_value(ctx, ctx.catch()),
        other => other.to_string(),
    }
}

fn describe_value(_ctx: &Ctx<'_>, v: Value<'_>) -> String {
    if let Some(ex) = v.as_exception() {
        let msg = ex.message().unwrap_or_default();
        let stack = ex.stack().unwrap_or_default();
        return if stack.is_empty() { msg } else { format!("{msg}\n{}", stack.trim_end()) };
    }
    if let Some(s) = v.as_string() {
        return s.to_string().unwrap_or_default();
    }
    format!("{v:?}")
}

fn is_nullish(v: &Value<'_>) -> bool {
    v.is_null() || v.is_undefined()
}

fn bytes_of(v: &Value<'_>) -> Option<Vec<u8>> {
    if let Some(s) = v.as_string() {
        return s.to_string().ok().map(String::into_bytes);
    }
    let arr = TypedArray::<u8>::from_value(v.clone()).ok()?;
    // SAFETY: copied out immediately, before any JS can run.
    unsafe { arr.as_bytes() }.map(<[u8]>::to_vec)
}

fn new_bytes<'js>(ctx: &Ctx<'js>, bytes: Vec<u8>) -> rquickjs::Result<TypedArray<'js, u8>> {
    TypedArray::new(ctx.clone(), bytes)
}

/// `[href, protocol, username, password, host, hostname, port, pathname, search, hash, origin]`
fn parse_url(input: &str, base: Option<&str>) -> Option<Vec<String>> {
    let url = match base {
        Some(b) => url::Url::parse(b).ok()?.join(input).ok()?,
        None => url::Url::parse(input).ok()?,
    };
    let host = url.host_str().map(|h| match url.port() {
        Some(p) => format!("{h}:{p}"),
        None => h.to_string(),
    });
    Some(vec![
        url.as_str().to_string(),
        format!("{}:", url.scheme()),
        url.username().to_string(),
        url.password().unwrap_or_default().to_string(),
        host.unwrap_or_default(),
        url.host_str().unwrap_or_default().to_string(),
        url.port().map(|p| p.to_string()).unwrap_or_default(),
        url.path().to_string(),
        url.query().map(|q| format!("?{q}")).unwrap_or_default(),
        url.fragment().map(|f| format!("#{f}")).unwrap_or_default(),
        url.origin().ascii_serialization(),
    ])
}

fn install<'js>(ctx: &Ctx<'js>, st: &Rc<HostState>) -> rquickjs::Result<()> {
    let host = Object::new(ctx.clone())?;

    host.set(
        "log",
        Function::new(ctx.clone(), move |level: i32, msg: String| match level {
            0 => println!("{msg}"),
            1 => eprintln!("warn: {msg}"),
            _ => eprintln!("error: {msg}"),
        })?,
    )?;
    let s = st.clone();
    host.set("now", Function::new(ctx.clone(), move || s.started.elapsed().as_secs_f64() * 1000.0)?)?;
    // Deterministic runs start the wall clock at a fixed epoch.
    let epoch = st.shared.policy.seed.map(|_| super::SEEDED_EPOCH_MS);
    host.set("epoch", Function::new(ctx.clone(), move || epoch)?)?;
    let s = st.clone();
    host.set(
        "random",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, n: f64| {
            s.need(&ctx, Capability::Random)?;
            // Like browsers: more than 64 KiB at once is refused, never half filled.
            if !(n.fract() == 0.0 && (0.0..=65_536.0).contains(&n)) {
                let msg = format!("getRandomValues: {n} bytes exceeds the 65536 bytes of entropy one call may ask for");
                return Err(named_error(&ctx, "QuotaExceededError", &msg));
            }
            let mut buf = vec![0u8; n as usize];
            s.random(&mut buf).map_err(|e| rquickjs::Exception::throw_internal(&ctx, &e))?;
            new_bytes(&ctx, buf)
        })?,
    )?;
    // Math.random goes through the host when it is seeded or the random family can be denied.
    if st.shared.policy.seed.is_some() || st.shared.policy.capabilities.is_some() {
        let s = st.clone();
        let math: Object = ctx.globals().get("Math")?;
        math.set(
            "random",
            Function::new(ctx.clone(), move |ctx: Ctx<'js>| -> rquickjs::Result<f64> {
                s.need(&ctx, Capability::Random)?;
                let mut b = [0u8; 8];
                s.random(&mut b).map_err(|e| rquickjs::Exception::throw_internal(&ctx, &e))?;
                Ok((u64::from_le_bytes(b) >> 11) as f64 / (1u64 << 53) as f64)
            })?,
        )?;
    }
    host.set("encode", Function::new(ctx.clone(), move |ctx: Ctx<'js>, s: String| new_bytes(&ctx, s.into_bytes()))?)?;
    host.set(
        "decode",
        Function::new(ctx.clone(), move |v: Value<'js>| {
            String::from_utf8_lossy(&bytes_of(&v).unwrap_or_default()).into_owned()
        })?,
    )?;
    host.set(
        "url",
        Function::new(ctx.clone(), move |input: String, base: Value<'js>| {
            let base = if is_nullish(&base) { None } else { base.as_string().and_then(|s| s.to_string().ok()) };
            parse_url(&input, base.as_deref())
        })?,
    )?;
    let s = st.clone();
    host.set(
        "env",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, key: String| -> rquickjs::Result<Option<String>> {
            s.need(&ctx, Capability::Env)?;
            Ok(s.shared.env.get(&key).cloned())
        })?,
    )?;
    let s = st.clone();
    host.set("oom", Function::new(ctx.clone(), move || s.oom.set(true))?)?;
    // The owner a queued macrotask runs for.
    let s = st.clone();
    host.set(
        "owner",
        Function::new(ctx.clone(), move || if s.shared.policy.request_scope { s.owner.get().tag() } else { 0.0 })?,
    )?;

    // `timer` backs setTimeout/setInterval; `wait` is forge:cache's lease back-off.
    for (name, caps) in [("timer", &[Capability::Timers][..]), ("wait", &[Capability::Timers, Capability::Cache][..])] {
        let s = st.clone();
        host.set(
            name,
            Function::new(ctx.clone(), move |ctx: Ctx<'js>, id: f64, ms: f64| -> rquickjs::Result<()> {
                if !caps.iter().any(|c| s.shared.policy.allows(*c)) {
                    return Err(capability_error(&ctx, caps[0]));
                }
                let id = s.begin(&ctx, id, OpKind::Timer)?;
                let guard = TimerTask::new(&s);
                let delay = Duration::from_secs_f64(if ms.is_finite() { ms.clamp(0.0, 1e12) } else { 0.0 } / 1000.0);
                let task = tokio::task::spawn_local(async move {
                    tokio::time::sleep(delay).await;
                    guard.0.complete(id, Ok(OpValue::Unit));
                });
                s.attach(id, task);
                Ok(())
            })?,
        )?;
    }

    // ---- response sinks ----
    let s = st.clone();
    host.set(
        "head",
        Function::new(ctx.clone(), move |req: f64, json: String| s.sink(req).map_or(2, |k| k.send(Event::Head(json))))?,
    )?;
    let s = st.clone();
    host.set(
        "write",
        Function::new(ctx.clone(), move |req: f64, chunk: Value<'js>| {
            let Some(sink) = s.sink(req) else { return 2 };
            match bytes_of(&chunk) {
                Some(b) => sink.send(Event::Data(Bytes::from(b))),
                None => 0,
            }
        })?,
    )?;
    let s = st.clone();
    host.set(
        "drain",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, id: f64, req: f64| -> rquickjs::Result<()> {
            let id = s.begin(&ctx, id, OpKind::Drain)?;
            match s.sink(req) {
                None => s.complete(id, Ok(OpValue::Unit)),
                Some(sink) => {
                    let s2 = s.clone();
                    let task = tokio::task::spawn_local(async move {
                        sink.drained().await;
                        s2.complete(id, Ok(OpValue::Unit));
                    });
                    s.attach(id, task);
                }
            }
            Ok(())
        })?,
    )?;
    let s = st.clone();
    host.set(
        "end",
        Function::new(ctx.clone(), move |req: f64| {
            if let Some(id) = op_id(req) {
                s.finish(id);
            }
        })?,
    )?;

    // ---- shared cache ----
    let s = st.clone();
    host.set(
        "cacheGet",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, key: String| -> rquickjs::Result<Option<String>> {
            s.need(&ctx, Capability::Cache)?;
            Ok(lock(&s.shared.cache).get(&key))
        })?,
    )?;
    let s = st.clone();
    host.set(
        "cacheKeys",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, prefix: String| -> rquickjs::Result<Vec<String>> {
            s.need(&ctx, Capability::Cache)?;
            Ok(lock(&s.shared.cache).keys(&prefix))
        })?,
    )?;
    let s = st.clone();
    host.set(
        "cacheSet",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, key: String, value: String, ttl_ms: f64, tags: String| -> rquickjs::Result<()> {
                s.need(&ctx, Capability::Cache)?;
                let tags = tags.split(',').filter(|t| !t.is_empty()).map(str::to_string).collect();
                lock(&s.shared.cache).set(key, value, ttl(ttl_ms), tags);
                Ok(())
            },
        )?,
    )?;
    let s = st.clone();
    host.set(
        "cacheLease",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, key: String, ttl_ms: f64| -> rquickjs::Result<bool> {
            s.need(&ctx, Capability::Cache)?;
            Ok(lock(&s.shared.cache).lease(&key, ttl(ttl_ms)))
        })?,
    )?;
    let s = st.clone();
    host.set(
        "cacheRelease",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, key: String| -> rquickjs::Result<()> {
            s.need(&ctx, Capability::Cache)?;
            lock(&s.shared.cache).release(&key);
            Ok(())
        })?,
    )?;
    let s = st.clone();
    host.set(
        "cacheDelete",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, key: String| -> rquickjs::Result<()> {
            s.need(&ctx, Capability::Cache)?;
            lock(&s.shared.cache).invalidate(&key);
            if let Some(hook) = lock(&s.shared.on_invalidate).as_ref() {
                hook(&key);
            }
            Ok(())
        })?,
    )?;

    // ---- WebSockets and pub/sub ----
    fn ws_data(v: &Value<'_>) -> Option<WsData> {
        if let Some(s) = v.as_string() {
            return s.to_string().ok().map(WsData::Text);
        }
        bytes_of(v).map(|b| WsData::Binary(Bytes::from(b)))
    }
    let s = st.clone();
    host.set(
        "wsSend",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, sid: f64, data: Value<'js>| -> rquickjs::Result<bool> {
            s.need(&ctx, Capability::Realtime)?;
            Ok(match ws_data(&data) {
                Some(d) => s.shared.sockets.send(sid as u64, WsOut::Data(d)),
                None => false,
            })
        })?,
    )?;
    // Closing is always allowed: the runtime closes sockets it cannot serve.
    let s = st.clone();
    host.set(
        "wsClose",
        Function::new(ctx.clone(), move |sid: f64, code: f64, reason: String| {
            s.shared.sockets.send(sid as u64, WsOut::Close(code as u16, reason))
        })?,
    )?;
    let s = st.clone();
    host.set(
        "subscribe",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, sid: f64, topic: String| -> rquickjs::Result<()> {
            s.need(&ctx, Capability::Realtime)?;
            s.shared.sockets.subscribe(sid as u64, &topic);
            Ok(())
        })?,
    )?;
    let s = st.clone();
    host.set(
        "unsubscribe",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, sid: f64, topic: String| -> rquickjs::Result<()> {
            s.need(&ctx, Capability::Realtime)?;
            s.shared.sockets.unsubscribe(sid as u64, &topic);
            Ok(())
        })?,
    )?;
    let s = st.clone();
    host.set(
        "publish",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, topic: String, data: Value<'js>, except: Value<'js>| -> rquickjs::Result<usize> {
                s.need(&ctx, Capability::Realtime)?;
                let except = except.as_number().map(|n| n as u64);
                Ok(ws_data(&data).map_or(0, |d| s.shared.sockets.publish(&topic, d, except)))
            },
        )?,
    )?;
    let s = st.clone();
    host.set(
        "subscribers",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, topic: String| -> rquickjs::Result<usize> {
            s.need(&ctx, Capability::Realtime)?;
            Ok(s.shared.sockets.subscribers(&topic))
        })?,
    )?;
    let s = st.clone();
    host.set("cancel", Function::new(ctx.clone(), move |op: f64| op_id(op).map_or(2, |id| s.cancel(id)))?)?;

    #[cfg(test)]
    host.set("panic", Function::new(ctx.clone(), || -> () { panic!("host op panicked (test)") })?)?;

    install_fetch(ctx, &host, st)?;
    ctx.globals().set("__host", host)?;
    Ok(())
}

#[cfg(not(feature = "fetch"))]
fn install_fetch<'js>(ctx: &Ctx<'js>, host: &Object<'js>, st: &Rc<HostState>) -> rquickjs::Result<()> {
    let s = st.clone();
    host.set(
        "fetch",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, id: f64, _meta: String, _body: Value<'js>| {
            s.need(&ctx, Capability::Fetch)?;
            let id = s.begin(&ctx, id, OpKind::Fetch)?;
            s.complete(id, Err("fetch is disabled (built without the `fetch` feature)".into()));
            Ok::<_, rquickjs::Error>(())
        })?,
    )?;
    for name in ["read", "drop", "pipe"] {
        host.set(name, Function::new(ctx.clone(), || ())?)?;
    }
    Ok(())
}

#[cfg(feature = "fetch")]
fn install_fetch<'js>(ctx: &Ctx<'js>, host: &Object<'js>, st: &Rc<HostState>) -> rquickjs::Result<()> {
    #[derive(serde::Deserialize)]
    struct Meta {
        url: String,
        method: String,
        headers: Vec<(String, String)>,
    }

    const ANOTHERS: &str = "fetch: this response body belongs to another request";

    /// Store the body under the op's owner and answer the op with the response head.
    fn respond(s: &HostState, id: u64, status: u16, headers: Vec<(String, String)>, url: &str, source: Source) {
        let Some(op) = s.ops.borrow_mut().remove(&id) else { return }; // cancelled meanwhile
        // A request that ended before its fetch answered leaves the body to nobody in particular.
        let owner = match op.owner {
            Owner::Request(r) if !s.requests.borrow().contains_key(&r) => Owner::Orphan,
            o => o,
        };
        let Some(handle) = s.bodies.borrow_mut().insert(owner, source) else {
            return s.send(id, &op, Err("fetch: too many open response bodies".into()));
        };
        let reason = reqwest::StatusCode::from_u16(status).ok().and_then(|c| c.canonical_reason()).unwrap_or("");
        let meta = serde_json::json!([status, reason, headers, handle, url]);
        s.send(id, &op, Ok(OpValue::Text(meta.to_string())));
    }

    let s = st.clone();
    host.set(
        "fetch",
        Function::new(
            ctx.clone(),
            move |ctx: Ctx<'js>, id: f64, meta: String, body: Value<'js>| -> rquickjs::Result<()> {
                s.need(&ctx, Capability::Fetch)?;
                let id = s.begin(&ctx, id, OpKind::Fetch)?;
                let body = if is_nullish(&body) { None } else { bytes_of(&body) };
                let prepared = (|| {
                    let meta: Meta = serde_json::from_str(&meta).map_err(|e| e.to_string())?;
                    let url = url::Url::parse(&meta.url).map_err(|e| format!("invalid URL {}: {e}", meta.url))?;
                    if !matches!(url.scheme(), "http" | "https") {
                        return Err(format!("fetch: unsupported scheme `{}`", url.scheme()));
                    }
                    let host = url.host_str().unwrap_or_default();
                    if !s.shared.fetch_allowed(host) {
                        return Err(format!(
                            "fetch to `{host}` is not allowed; add it to server.allowFetch in forge.config.json"
                        ));
                    }
                    if let Some(fake) = s.shared.policy.provided(url.as_str()) {
                        return Ok(Err((fake.clone(), url)));
                    }
                    let method = reqwest::Method::from_bytes(meta.method.as_bytes()).map_err(|e| e.to_string())?;
                    let mut req = s.shared.http.request(method, url);
                    for (k, v) in meta.headers {
                        req = req.header(k, v);
                    }
                    if let Some(b) = body {
                        req = req.body(b);
                    }
                    Ok(Ok(req))
                })();
                let req = match prepared {
                    Ok(Ok(r)) => r,
                    Ok(Err((fake, url))) => {
                        match fake {
                            super::Fake::Reset => {
                                s.complete(id, Err("fetch failed: connection reset (server.provide)".into()))
                            }
                            super::Fake::Status(status) => {
                                respond(&s, id, status, Vec::new(), url.as_str(), Source::Fixture(None))
                            }
                            super::Fake::Body { bytes, content_type } => respond(
                                &s,
                                id,
                                200,
                                vec![
                                    ("content-type".into(), content_type.into()),
                                    ("content-length".into(), bytes.len().to_string()),
                                ],
                                url.as_str(),
                                Source::Fixture(Some(bytes)),
                            ),
                        }
                        return Ok(());
                    }
                    Err(e) => {
                        s.complete(id, Err(e));
                        return Ok(());
                    }
                };
                let s2 = s.clone();
                let task = tokio::task::spawn_local(async move {
                    match req.send().await {
                        Ok(resp) => {
                            let headers: Vec<(String, String)> = resp
                                .headers()
                                .iter()
                                .map(|(k, v)| (k.to_string(), String::from_utf8_lossy(v.as_bytes()).into_owned()))
                                .collect();
                            let url = resp.url().to_string();
                            respond(&s2, id, resp.status().as_u16(), headers, &url, Source::Network(resp));
                        }
                        Err(e) => s2.complete(id, Err(format!("fetch failed: {e}"))),
                    }
                });
                s.attach(id, task);
                Ok(())
            },
        )?,
    )?;

    let s = st.clone();
    host.set(
        "read",
        Function::new(ctx.clone(), move |ctx: Ctx<'js>, id: f64, handle: f64| -> rquickjs::Result<()> {
            let id = s.begin(&ctx, id, OpKind::Read)?;
            if s.bodies.borrow_mut().tag(handle).is_ok_and(|t| !s.may_use(t)) {
                s.complete(id, Err(ANOTHERS.into()));
                return Ok(());
            }
            let taken = s.bodies.borrow_mut().take(handle);
            match taken {
                Err(Gone::Stale) => s.complete(id, Ok(OpValue::Null)),
                Err(Gone::Revoked) => {
                    s.complete(id, Err("this response body was dropped: the request that fetched it has ended".into()))
                }
                Ok((_, Source::Fixture(bytes))) => match bytes {
                    Some(b) => {
                        let _ = s.bodies.borrow_mut().put_back(handle, Source::Fixture(None));
                        s.complete(id, Ok(OpValue::Bytes(b.to_vec())));
                    }
                    None => {
                        s.bodies.borrow_mut().remove(handle);
                        s.complete(id, Ok(OpValue::Null));
                    }
                },
                Ok((_, Source::Network(mut resp))) => {
                    let s2 = s.clone();
                    let task = tokio::task::spawn_local(async move {
                        match resp.chunk().await {
                            Ok(Some(chunk)) => {
                                // Freed or revoked meanwhile: the response just drops.
                                let _ = s2.bodies.borrow_mut().put_back(handle, Source::Network(resp));
                                s2.complete(id, Ok(OpValue::Bytes(chunk.to_vec())));
                            }
                            Ok(None) => {
                                s2.bodies.borrow_mut().remove(handle);
                                s2.complete(id, Ok(OpValue::Null));
                            }
                            Err(e) => {
                                s2.bodies.borrow_mut().remove(handle);
                                s2.complete(id, Err(format!("reading response body: {e}")));
                            }
                        }
                    });
                    s.attach(id, task);
                }
            }
            Ok(())
        })?,
    )?;

    let s = st.clone();
    host.set(
        "drop",
        Function::new(ctx.clone(), move |handle: f64| {
            let mut bodies = s.bodies.borrow_mut();
            if bodies.tag(handle).is_ok_and(|t| s.may_use(t)) {
                bodies.remove(handle);
            }
        })?,
    )?;

    // Stream an untouched upstream body straight to the client, without entering JS per chunk.
    let s = st.clone();
    host.set(
        "pipe",
        Function::new(ctx.clone(), move |req: f64, handle: f64| {
            let Some(sink) = s.sink(req) else { return };
            // Only into the request that owns the body (or a module-level body into any).
            let target = op_id(req).map(Owner::Request);
            let mine = |t: Owner| s.may_use(t) && (t == Owner::Unowned || Some(t) == target);
            if !s.bodies.borrow_mut().tag(handle).is_ok_and(mine) {
                return;
            }
            let Some(source) = s.bodies.borrow_mut().remove(handle) else { return };
            match source {
                Source::Fixture(bytes) => {
                    if let Some(b) = bytes {
                        sink.send(Event::Data(b));
                    }
                }
                Source::Network(mut resp) => {
                    tokio::task::spawn_local(async move {
                        while let Ok(Some(chunk)) = resp.chunk().await {
                            match sink.send(Event::Data(chunk)) {
                                0 => {}
                                1 => sink.drained().await,
                                _ => break,
                            }
                        }
                    });
                }
            }
        })?,
    )?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn url_parts() {
        let p = parse_url("/a/b?x=1#h", Some("http://localhost:3000/z")).unwrap();
        assert_eq!(
            p,
            [
                "http://localhost:3000/a/b?x=1#h",
                "http:",
                "",
                "",
                "localhost:3000",
                "localhost",
                "3000",
                "/a/b",
                "?x=1",
                "#h",
                "http://localhost:3000"
            ]
        );
        assert!(parse_url("not a url", None).is_none());
    }
}
