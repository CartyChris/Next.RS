# Next.RS guide

Everything an app author needs. For how it works inside, see [ARCHITECTURE.md](ARCHITECTURE.md).

- [Project layout](#project-layout)
- [Routing](#routing)
- [Pages](#pages)
- [Layouts](#layouts)
- [Loaders (server data)](#loaders)
- [API routes](#api-routes)
- [Cancellation](#cancellation)
- [WebSockets and rooms](#websockets-and-rooms)
- [Web Workers, WASM and models](#web-workers-wasm-and-models)
- [AI: chat, tools and agents](#ai-chat-tools-and-agents)
- [Automation: n8n and webhooks](#automation-n8n-and-webhooks)
- [Interface: forge:ui](#interface-forgeui)
- [Scripts and tests](#scripts-and-tests)
- [Coding agents: docs, themes and MCP](#coding-agents-docs-themes-and-mcp)
- [Build targets](#build-targets)
- [Virtual modules](#virtual-modules)
- [Assets and CSS](#assets-and-css)
- [Configuration](#configuration)
- [Security model](#security-model)
- [Server JavaScript environment](#server-javascript-environment)
- [Deploying](#deploying)

## Project layout

```text
my-app/
  app/                 routes (pages, layouts, loaders, API routes)
  public/              files served as-is at the site root (server and static targets)
  forge.config.json    optional configuration
  package.json         npm dependencies (react, three, ...), installed with npm/pnpm/bun
  .env                 optional; only variables listed in server.env are exposed
  .forge/              build output (generated)
  dist/                static and single-html output (generated)
```

Run `forge new my-app --template <starter|react|jsx|vanilla|three|models|pixel|ai|arena|course|ai-harness>` to start from a working example. `starter` is an application shell built on `forge:ui`; `models` is a Rust/WASM procedural model editor. Every new project also gets an `AGENTS.md` (the [agent guide](AGENT_GUIDE.md)) and a `.mcp.json` that registers `forge mcp`, so a coding agent that opens the project knows the framework.

## Routing

Routes come from directories under `app/`. In each directory Forge looks for:

| File | Purpose |
|---|---|
| `page.tsx` / `.jsx` / `.ts` / `.js` | the page for this URL |
| `layout.tsx` / `.jsx` / `.ts` / `.js` | wraps every page in this directory and below |
| `loader.ts` / `.tsx` / `.js` / `.jsx` | server-only data for the page beside it |
| `route.ts` / `.tsx` / `.js` / `.jsx` | API endpoint (cannot share a directory with a page) |
| `not-found.*` (in `app/` only) | the 404 page |

When several extensions exist, the first in the order **tsx, jsx, ts, js** wins, so TypeScript is preferred and JavaScript is fully supported.

| Directory | URL |
|---|---|
| `app/` | `/` |
| `app/blog/` | `/blog` |
| `app/blog/[slug]/` | `/blog/:slug` (one segment) |
| `app/docs/[...path]/` | `/docs/*` (one or more segments, joined with `/`) |
| `app/(marketing)/about/` | `/about` (groups organise files without changing URLs) |
| `app/_lib/` | nothing (underscore directories are private: put shared code there) |

Static segments beat dynamic ones, and dynamic beat catch-alls, segment by segment. Two directories that match the same URLs are a build error.

## Pages

A page is either a **React component** (default export) or a **vanilla page** (`render` and/or `mount` exports). The build detects which.

```tsx
// app/page.tsx: React
import { useState } from "react";

export const meta = { title: "Home", description: "…" };

export default function Page() {
  const [n, setN] = useState(0);
  return <button onClick={() => setN(n + 1)}>{n}</button>;
}
```

```js
// app/page.js: vanilla (no framework, no dependencies)
export const render = ({ data, params }) => `<main><h1>Hello</h1><button>+</button></main>`; // SSR / prerender
export function mount(el, ctx) {                                                             // browser
  const onClick = () => {};
  el.querySelector("button").addEventListener("click", onClick);
  return () => el.querySelector("button").removeEventListener("click", onClick);          // cleanup on navigation
}
```

Optional page exports:

| Export | Meaning |
|---|---|
| `meta` | object or `({ params, data, pathname }) => object`: `title`, `description`, `themeColor`, `icon`, `image`, `robots`, `canonical` |
| `ssr = false` | client-only page: the server never imports the module (safe for `window`, WebGL, three.js at module scope) |
| `revalidate = <seconds>` | cache the rendered HTML per URL (path, query and origin) and serve it stale-while-revalidate. The cached copy is served to every visitor, so the page and its loader see no cookies, `Authorization` or other request headers apart from `host` and `x-forwarded-proto` (in dev too); personalise on the client or in a page without `revalidate`. Each response gets its own CSP nonce |
| `streaming = false` | wait for all Suspense boundaries before sending (default: stream) |
| `Loading` | React component used as the Suspense fallback around the page |
| `ErrorBoundary` | React component `({ error, reset })` shown if the page throws |

A vanilla page without `render` is client-only automatically. A vanilla page inside React layouts is hosted by the React adapter.

## Layouts

```tsx
// app/layout.tsx
import { Link } from "forge:navigation";
import "./globals.css";

export default function Layout({ children }) {
  return (<><nav><Link to="/">Home</Link></nav>{children}</>);
}
```

Layouts nest from `app/` down. Their state survives client-side navigation between pages that share them.

## Loaders

`loader.ts` beside a page runs **only on the server** (or at build time for static and single-html builds). Its return value must be JSON-serialisable.

```ts
// app/blog/[slug]/loader.ts
import { notFound, redirect } from "forge:navigation";

export async function loader({ params, url, searchParams, request, env }: ForgeContext<{ slug: string }>) {
  const post = await db(params.slug);
  if (!post) notFound();               // renders not-found, status 404
  if (post.moved) redirect(post.url);  // 302 (or pass a status)
  return post;
}

// For static and single-html builds: which params to prerender.
export const staticParams = async () => [{ slug: "hello" }, { slug: "world" }];
```

Read it in the page with `useData()` (React) or `ctx.data` (vanilla). On client-side navigation the browser fetches `/_forge/data?path=…` (or a prebuilt JSON file in static builds, or embedded data in single-html builds).

## API routes

```ts
// app/api/items/[id]/route.ts
export async function GET(request: Request, { params, searchParams, env }: ForgeContext) {
  return { id: params.id };                   // plain values become JSON
}

export async function POST(request: Request) {
  const body = await request.json();
  return Response.json(body, { status: 201 }); // or any Response, including streams
}
```

Unlisted methods answer `405` with an `Allow` header. `HEAD` falls back to `GET`. Request bodies are capped by `server.maxBodyBytes`.

`request.remoteAddress` (API and socket routes, read-only) is the IP of the TCP peer, or `null` when there is none (in-process tests). Forge never reads it from `x-forwarded-for`: behind a proxy it is the proxy's address, so trust a forwarded header only behind a proxy you run, and only its last hop.

Returning `new Response(upstream.body)` where `upstream` came from `fetch()` streams the upstream bytes to the client **in Rust** without passing them through JavaScript: the fast path for LLM and media proxies.

### Example: a synced document API with an offline queue

`examples/ui-showcase` (Relay) syncs its saved document through `app/api/docs`, in the server build only:

- `POST /api/docs/session` with `{"passcode": "..."}` sets a 30-minute session cookie (`HttpOnly; SameSite=Strict; Path=/api/docs`, plus `Secure` over https) when the passcode matches the server's `DOC_PASSCODE`. Wrong passcodes answer `401`. After 20 wrong passcodes or `DOC_API_TOKEN` bearer tokens from one client in a minute, that client gets `429` (others can still sign in). The client is `request.remoteAddress`; `x-forwarded-for` is ignored unless `DOC_TRUST_PROXY=1` says a proxy you run sits in front, and then its last hop counts. This is demo auth: put real sign-in in front of anything that matters.
- `GET /api/docs/:id` answers `{ v, data, etag }`. A document stored at an older version is upgraded on every read by `migrateState` from `forge:file`.
- `PUT /api/docs/:id` takes the envelope `encodeState()` writes, with `If-Match: <etag>`. It answers `200` with the new etag, or `412` with the server's copy when the etag is stale or missing. A document the server doesn't hold is created. Bodies over 256 KB get `413`, envelopes newer than the server's version `422`, and anything other than `application/json` `415`. A cross-site page can't send JSON without a CORS preflight, so this check also stops cross-site writes.
- Without a session the API answers `401`. Scripts can send `Authorization: Bearer $DOC_API_TOKEN`, which never leaves the server. With either variable unset, the API answers `503`. Both are listed in the example's `server.env` (with `DOC_TRUST_PROXY`). Make each at least 32 random bytes, for example `openssl rand -hex 32`: the brake slows one client, not a guesser with many addresses, so the secrets' length is what protects them. If a stored document cannot be upgraded, the API answers a generic `500` and the detail goes to the server log.
- Storage is `forge:cache`, because route handlers have no file system. Documents are shared by all workers but kept in memory, so they don't survive a restart, and the store holds at most 10,000 keys. The route exports `socket` only so that every request for one document runs on one worker, which keeps the If-Match check and the write together.

On the client, `app/_lib/doc-sync.ts` sends each change when it can. Offline (`navigator.onLine` false or a failed fetch), it keeps the latest state in `localStorage` and sends it with `If-Match` on the `online` event or the next change. On a `412` it keeps both copies, and Relay's banner offers **Keep mine** (overwrite the server copy) or **Use server**. It only ever uses the cookie. The page loads it through `import.meta.env.TARGET === "server" ? () => import("./doc-sync") : null`, so the single-html and static builds contain none of it.

## Cancellation

Every loader and API handler gets `ctx.signal` (also `request.signal`). It aborts when the client disconnects, at any point including mid-stream, or when the request exceeds `server.timeoutMs`. Pass it on so abandoned work stops:

```ts
export async function POST(request: Request, { signal, env }: ForgeContext) {
  const upstream = await fetch("https://api.openai.com/v1/chat/completions", { method: "POST", body: await request.text(), signal });
  return new Response(upstream.body); // a closed tab stops the upstream request (and its token bill)
}
```

`fetch()` rejects with an `AbortError` and late responses are dropped in Rust. Streaming React renders are aborted with the same signal.

## WebSockets and rooms

An API route that exports `socket` accepts WebSocket upgrades:

```ts
// app/api/room/[room]/route.ts
import { publish } from "forge:realtime";

const rooms = new Map<string, { members: number; log: string[] }>();

export const socket: ForgeSocketHandlers<{ room: string }> = {
  open(ws) {
    const room = rooms.get(ws.params.room) ?? { members: 0, log: [] };
    rooms.set(ws.params.room, room);
    room.members++;
    ws.subscribe(`room:${ws.params.room}`);
    ws.send({ type: "history", log: room.log });
  },
  message(ws, msg) {                       // JSON is parsed for you
    rooms.get(ws.params.room)!.log.push(msg.text);
    ws.publish(`room:${ws.params.room}`, { type: "say", text: msg.text }); // everyone else
  },
  close(ws) {
    rooms.get(ws.params.room)!.members--;
  },
};

// HTTP requests to a socket route run on the same worker as its sockets.
export const GET = (_req: Request, { params }: ForgeContext<{ room: string }>) => rooms.get(params.room) ?? { members: 0 };
```

**Rooms:** every socket for one URL path, and every HTTP request to it, runs on the same JS worker. The path is taken as routing sees it (decoded segments, so `/api/room/%72ed`, `//api/room/red` and `/api/room/red/` are the room `/api/room/red`). So module-level state (like `rooms` above) is one consistent room. Different paths spread across workers. If that worker is replaced (crash or limit), its sockets close with code 1012 and clients reconnect.

**Pub/sub:** `ws.subscribe(topic)`, `ws.publish(topic, msg)` (all subscribers except this socket), and `publish(topic, msg)` / `subscribers(topic)` from `forge:realtime` in *any* server code. Fan-out happens in Rust across all workers, so a room can broadcast 20 snapshots a second without JS cost per recipient.

**Limits:** messages up to `server.maxBodyBytes`; 120 incoming messages/s per socket (bursts of 240), beyond that the socket closes with 1008; a client that falls 1024 outgoing messages behind is disconnected; a handler that throws closes its socket with 1011; pings every 25 s.

**Browser:** `forge:realtime` gives a reconnecting JSON socket:

```tsx
import { connect, useSocket } from "forge:realtime";

const { status, send } = useSocket(`/api/room/${room}`, (msg) => setLog((l) => [...l, msg]));
// status: "connecting" | "open" | "reconnecting" | "closed" | "offline" (file:// builds)
```

## Web Workers, WASM and models

`new URL("./file", import.meta.url)` is bundled, Vite-style:

```ts
const worker = new Worker(new URL("./train.worker.ts", import.meta.url), { type: "module" });
const model = await fetch(new URL("./models/net.onnx", import.meta.url));
```

- Script targets (`.js .ts .jsx .tsx .mjs .mts`) become self-contained worker bundles (`/_forge/static/workers/<name>.<hash>.js`), scanned like app code. Workers may start workers.
- Anything else becomes a hashed asset (models, `.wasm`, data files).
- In single-html builds workers are inlined as Blob URLs and assets as data URLs. By default Forge bundles an inline worker as one classic script and adapts `{ type: "module" }` for you (classic Blob workers start on `file://` in every engine). The Arena example trains neural networks this way, offline.
- Module workers in single-html: a worker started with `new Worker(new URL("./w.js", import.meta.url), { type: "module" })` whose code needs a module, meaning top-level `await`, is bundled as one ES module (its `import()`s inlined; Rolldown keeps them lazy, so an imported module runs only when its `import()` does) and runs as a classic `blob:` worker, because Chromium and WebKit refuse module workers from `blob:` URLs on `file://` pages (WebKit: "Cannot load blob:null/… due to access control checks" for the worker's imports). The module body runs inside an async function: top-level `await` keeps its meaning, messages are not held back for the top-level `await` (they reach the listeners set by then), `importScripts` throws as in a module worker, and a rejected top-level `await` is reported as the worker's error. Code a classic script cannot hold (`import.meta`, an `import` left in the bundle) is a build error. A worker whose only module feature is an `import()` stays classic as before. The worker's code travels inside the page chunk that starts it, so that chunk's SHA-256 (or the CSP hash of a one-script page) covers it; the worker makes no blob URLs. It inherits the page's CSP (a `blob:` worker's policy container is cloned from the document that made the blob), so `worker-src blob:` and `script-src … 'wasm-unsafe-eval'` cover it and its WebAssembly. Other workers stay classic, byte for byte. A worker with top-level `await` started without `{ type: "module" }` is a build error.

For Rust source, declare `build.wasm` entries such as
`{ "name": "mesh", "manifestPath": "rust/mesh/Cargo.toml" }`. Forge compiles the
locked `cdylib` for `wasm32-unknown-unknown` before bundling. Import its URL from
`forge:wasm/mesh`; `forge:mesh` loads the example's versioned procedural mesh ABI
and returns owned typed arrays for Three.js or another renderer. The `models`
template includes the real Rust source, WebGPU/WebGL2 rendering and GLB export.
See [Rust models and mobile 3D](MODELS.md), also available as
`forge docs --read models`. This browser feature is separate from `wasm-host`.

## AI: chat, tools and agents

`forge:ai` speaks four wire protocols behind one interface, in the browser and in server routes:

```ts
import { chat, runAgent } from "forge:ai";

// Stream text from any provider.
for await (const ev of chat({ provider: "anthropic", model: "claude-…", apiKey, messages: [{ role: "user", content: "Hi" }] })) {
  if (ev.type === "text") process(ev.text);
}
const answer = await chat({ provider: "ollama", model: "llama3.2", messages }).text();

// Tool-calling agent loop.
for await (const ev of runAgent({
  provider: "openai", model: "gpt-4o-mini", apiKey, signal,
  messages: [{ role: "user", content: "Weather in Paris?" }],
  tools: {
    get_weather: {
      description: "Current weather for a city",
      parameters: { type: "object", properties: { city: { type: "string" } }, required: ["city"] },
      run: async ({ city }) => ({ city, tempC: 21 }),
    },
  },
})) {
  // ev: text | tool_call | tool_result | usage | done | final
}
```

| Provider | Default base URL | Notes |
|---|---|---|
| `openai` | `https://api.openai.com/v1` | any OpenAI-compatible API: OpenRouter, Groq, Together, vLLM, LM Studio, llama.cpp, Ollama's `/v1` (set `baseUrl`) |
| `anthropic` | `https://api.anthropic.com/v1` | Messages API; adds the browser-access header when run in a browser |
| `gemini` | `https://generativelanguage.googleapis.com/v1beta` | `streamGenerateContent` over SSE |
| `ollama` | `http://localhost:11434` | native `/api/chat` NDJSON |
| `mock` | | offline: echoes, and calls a tool when the message names it |

Events are normalized: tool-call arguments arrive fully assembled (streamed partial JSON is joined for you), `usage` reports input/output tokens, `done` reports why the model stopped. Pass `signal: ctx.signal` in server routes so a closed tab cancels generation. Server-side keys come from `ctx.env` (listed in `server.env`), and the provider's host must be in `server.allowFetch`.

### remainingBudget

`remainingBudget(capacity, usage, reserve)` returns the tokens left in a context window: `max(0, capacity - usage - reserve)` over unsigned 32-bit integers, computed as two saturating subtractions (never a sum of inputs). Any argument that is not an integer in [0, 2^32-1] throws a `RangeError` naming it. Rust has the same rule as `nextrs::budget::remaining_budget`; both are checked against the shared vectors in `tests/fixtures/budget-vectors.json` (regenerate with `cargo test --lib budget::tests::generate_fixture -- --ignored`). The Rattle proof (when run) covers the Rattle source only; these parity tests do not transfer the theorem to Rust/TS.

### Offline model in a worker: the document router example

[examples/ai-harness](../examples/ai-harness) is the fully offline counterpart to `forge:ai`: a small ONNX text classifier routes each paragraph of a local `.txt`/`.md` file to `search`, `summarize`, `calculate`, `schedule` or `code`, inside one HTML file with no network access.

- **Model**: `tools/train.py` trains a bag-of-words logistic regression on original data (`tools/data.jsonl`, MIT) with numpy and exports an opset-17 ONNX graph (`MatMul → Add → Softmax`) plus `vocab.json`, `labels.json`, `preprocess.json`, parity vectors and a sha256 manifest into `model/`.
- **Runtime**: `onnxruntime-web/wasm` in a worker (`new Worker(new URL("./router.worker.ts", import.meta.url), { type: "module" })`), CPU wasm, `numThreads = 1`, `proxy = false`. The wasm binary and model come from `new URL("../node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.wasm", import.meta.url)` and `new URL("../model/model.onnx", import.meta.url)`, which single-html builds inline as data URLs, and are passed as `env.wasm.wasmBinary` and session bytes, so ORT never fetches anything.
- **Parity**: `npm test` runs the same ORT bundle and files in Node against Python `onnxruntime` (within 1e-5), and, after `npm run build`, runs the worker extracted from `dist/index.html`.
- **Connected mode** (hosted chat through `forge:ai`) is behind a switch that is off by default and is only bundled when `import.meta.env.TARGET !== "single-html"`, so the offline file contains no provider code.

```bash
cd examples/ai-harness && npm install
python3 -m venv ~/venvs/ai && ~/venvs/ai/bin/pip install numpy==2.5.5 onnx==1.24.0 onnxruntime==1.32.0
~/venvs/ai/bin/python tools/train.py      # optional: model/ is committed
npm test && npm run typecheck && npm run build   # dist/index.html, ~6.7 MB (wasm is 14.8 MB of it, uncompressed)
```

### Effect workflows and LiveKit voice: the AI studio example

[examples/ai-studio](../examples/ai-studio) pairs an opt-in [Effect](https://effect.website) 4 workflow with an explicitly connected LiveKit voice page.

- **Workflow** (`app/_flow/workflow.ts`, pure Effect, no DOM or `forge:*` imports): summarises N documents with `Effect.forEach(…, { concurrency: 2 })`, a per-item `Effect.timeoutOrElse` that fails with a tagged `TimeoutError`, and `ProviderError` / `ValidationError` as `Data.TaggedError`s. Each provider stream is an `acquireUseRelease` resource, so interrupting the parent (`Effect.runPromiseExit(job, { signal })`) aborts in-flight streams and waits for them to close. After each item a versioned JSON checkpoint (`{ version: 1, done: { id: summary } }`) is written; passing it back skips completed items. Provider calls are never retried; only the pure validation step is (`Effect.retry({ times: 2 })`). The page streams through `chat({ provider: "mock" })`.
- **Voice** (`app/voice/page.tsx`): `import("livekit-client")` runs inside an effect behind `import.meta.env.SSR || import.meta.env.TARGET === "single-html" ? null : …`, so neither the server bundle nor the offline file contains it (the example's tests grep both). The microphone, Connect, Interrupt (mutes agent playback and publishes a `lk.agent.interrupt` data message) and Disconnect are explicit buttons, and unmount disconnects and stops local tracks. Camera, screen share and speech models stay off; the token only grants publishing from the microphone.
- **Token route** (`app/api/livekit/token/route.ts`): a 10-minute HS256 room token from `LIVEKIT_API_KEY` / `LIVEKIT_API_SECRET` (listed in `server.env`), only for a request that carries `STUDIO_SESSION_TOKEN` as a Bearer header or `studio_session` cookie, and 401 otherwise. Every granted room is prefixed `studio-` (asking for `foo` grants `studio-foo`, after the name is validated), so a token never reaches rooms outside the app. After 20 wrong session tokens from one client in a minute it answers 429 (per `request.remoteAddress`; `x-forwarded-for` only with `STUDIO_TRUST_PROXY=1`). Make `STUDIO_SESSION_TOKEN` at least 32 random bytes (`openssl rand -hex 32`). Forge's server runtime has `crypto.getRandomValues` but no `crypto.subtle`, so HMAC-SHA256 is pure JS, tested against RFC 4231 and `node:crypto`.
- **Offline**: `npm run build` produces the workflow page alone, `self-contained-offline`. The voice route shows a "needs a server" notice. `build.offlineAllow` lists `forge:ai`'s default provider URLs, which the mock provider never fetches and the offline CSP blocks anyway.

```bash
cd examples/ai-studio && npm install
npm run build && npm test && npm run typecheck   # tests also run `forge build` (server) and grep its bundle
LIVEKIT_API_KEY=… LIVEKIT_API_SECRET=… LIVEKIT_URL=wss://… STUDIO_SESSION_TOKEN=… forge dev
```

## Automation: n8n and webhooks

`forge:n8n` connects an app to [n8n](https://n8n.io) in both directions. It is plain HTTP, so it also fits Zapier, Make and any other webhook tool.

**App → workflow.** Call a workflow's Webhook node and use what it answers:

```ts
// app/api/signup/route.ts
import { trigger, WorkflowError } from "forge:n8n";

export async function POST(request: Request, { env, signal }: ForgeContext) {
  const form = await request.json();
  try {
    const result = await trigger<{ ticket: string }>(env.N8N_SIGNUP_URL, form, { secret: env.N8N_SECRET, signal });
    return { ok: true, ticket: result.ticket };
  } catch (error) {
    if (error instanceof WorkflowError) return Response.json({ ok: false, error: error.message }, { status: 502 });
    throw error;
  }
}
```

`trigger(url, data, options)` sends JSON with `POST` (or query parameters with `method: "GET"`) and resolves with the workflow's response, parsed. Options: `secret` with `secretHeader` (default `x-n8n-secret`, for the node's Header Auth), `basicAuth: { user, password }`, `headers`, `query`, `signal`, `timeoutMs` (default 30 s). A failure throws `WorkflowError` with `status` and `body`; a 404 says to check that the workflow is active and the Production URL is used, and a missing URL (an unset variable) says which setting to fix.

**Workflow → app.** Wrap an API route so n8n's HTTP Request node can call it:

```ts
// app/api/hooks/order/route.ts
import { webhook } from "forge:n8n";
import { publish } from "forge:realtime";

export const POST = webhook(
  async ({ body }) => {
    publish("orders", { type: "order", id: body.id });   // push it to every open browser
    return { received: body.id };
  },
  { secret: (ctx) => ctx.env.N8N_SECRET },
);
```

`webhook(handler, { secret, secretHeader })` checks the shared secret (in the header, or as `Authorization: Bearer …`) in constant time, parses JSON or form bodies, and answers JSON: what the handler returns, or `{ ok: true }`. The handler receives `{ body, query, headers, request, ctx }`. Throw `new WorkflowError("message", 422)` to answer with that status.

Settings both directions need, in `forge.config.json`:

```json
{ "server": { "env": ["N8N_SIGNUP_URL", "N8N_SECRET"], "allowFetch": ["n8n.example.com"] } }
```

**n8n as an agent host.** n8n's MCP Client node (and its AI Agent node) can use this framework's tools: run `forge mcp --http 3333` next to n8n and point the node at `http://127.0.0.1:3333/mcp` ([below](#coding-agents-docs-themes-and-mcp)).

## Interface: forge:ui

`forge:ui` is a component library inside the binary: 59 typed React components, a theme engine with named looks (including liquid glass), and game HUD parts. Import and use; there is nothing to install or configure.

```tsx
import { Button, Theme, toast } from "forge:ui";

<Theme preset="liquid-glass" accent="#ff5a36">
  <Button onClick={() => toast("Saved")}>Save</Button>
</Theme>
```

Components, looks and tokens are in [FORGE_UI.md](FORGE_UI.md); the rules for a professional result are in [DESIGN.md](DESIGN.md). The stylesheet is added only to apps that import the module.

## Scripts and tests

```bash
forge run scripts/seed.ts     # run one file in the embedded engine
forge test                    # every *.test.* and *.spec.* file
forge test loader             # only files whose path contains "loader"
forge test apps/shop cart     # another project directory, filtered
```

Both bundle with the app's settings and run in the same engine and sandbox as loaders and API routes, so `forge:*` modules, `fetch` (to `server.allowFetch` hosts) and TypeScript work, and a test exercises exactly what production runs. `forge run` calls a default-exported function, if there is one, and prints what it returns.

```ts
// app/_lib/price.test.ts
import { describe, expect, test } from "forge:test";
import { GET } from "../api/projects/route";
import { total } from "./price";

describe("total", () => {
  test("adds tax", () => {
    expect(total(100, 0.2)).toBe(120);
  });
});

// Loaders and API handlers are plain functions: import them and call them.
test("the projects API answers with a list", () => {
  expect(GET().projects).toHaveLength(4);
});
```

`forge:test` has `test` (alias `it`), `test.skip`, `describe`, `beforeEach`, `afterEach` and `expect` with `toBe`, `toEqual`, `toBeTruthy`, `toBeFalsy`, `toBeNull`, `toBeUndefined`, `toBeDefined`, the four number comparisons, `toBeCloseTo`, `toContain`, `toHaveLength`, `toHaveProperty`, `toMatch`, `toBeInstanceOf`, `toThrow`, `.not`, and `await expect(promise).rejects()`. `afterEach` hooks run even when the test fails, and hooks registered inside a `describe` apply to that group only. `toEqual` compares dates, maps, sets, regular expressions and typed arrays by content. Component rendering in a browser is not part of it; use Playwright for that.

## Coding agents: docs, themes and MCP

The binary carries its own documentation, so an agent can look things up without network access:

```bash
forge docs                       # list the documents
forge docs socket rooms          # search all of them; prints the best sections
forge docs --read agents         # the one-page agent guide
forge themes dense admin panel   # find a forge:ui look from a description
```

`forge mcp` serves the same over the [Model Context Protocol](https://modelcontextprotocol.io), with tools that act on projects:

| Tool | Does |
|---|---|
| `forge_docs_search`, `forge_docs_read` | Search the documents; read an outline or one section |
| `forge_ui_component` | Props and types of one `forge:ui` component, with the types it refers to |
| `forge_ui_themes` | Looks that match a description, with their settings |
| `forge_templates`, `forge_new` | List templates; create a project |
| `forge_routes`, `forge_check` | The route table; route validation, the security scan, and type files |
| `forge_test`, `forge_build`, `forge_pack` | Run tests; build a target; pack a page or component into one file |

It also offers the documents as resources (`forge://docs/<name>`, `forge://ui/types`) and two prompts, `forge_build_app` and `forge_build_game`. Errors come back as readable results that say what to do next.

```json
{ "mcpServers": { "forge": { "command": "forge", "args": ["mcp"] } } }
```

Clients that connect over the network use Streamable HTTP: `forge mcp --http 3333` answers `POST /mcp` on `127.0.0.1` (stateless, JSON responses). A web page must not be able to drive these tools, so the endpoint refuses what a browser could send on a page's behalf: an `Origin` that is not exactly a loopback origin, a `Host` that is not loopback while the server listens on loopback (DNS rebinding), and any body not sent as `application/json`. Put it behind your own authentication before exposing it with `--host`.

## Build targets

```bash
forge build                        # server: .forge/ for `forge start`
forge build --target static        # dist/: prerendered HTML + data JSON, any static host
forge build --target single-html   # dist/index.html: one self-contained file
```

| | server | static | single-html |
|---|:-:|:-:|:-:|
| SSR per request, streaming Suspense | ✓ | | |
| Loaders | per request | at build | at build (embedded) |
| API routes | ✓ | | |
| Client navigation | history | history | hash (`#/about`) |
| Page cache / `forge:cache` server side | ✓ | | |
| Works from `file://`, offline | | | ✓ |
| Code splitting | per route | per route | one script, or lazy chunks inside the file |
| Assets | hashed files | hashed files | data URLs |

Single-html details:
- `forge dev --lan` (also on `forge start` and `forge pack --watch`) serves phones on the same Wi-Fi and prints the address as a QR code to scan; saves live-reload there too. It listens on every interface, so anyone on that network can open the app.
- `forge dev --target single-html` develops against the real artifact: every save rebuilds the single file (uncompressed, unminified), `/` serves it with live reload, and build errors show in the page. Hash routing, embedded loader data and inlined assets behave exactly as in the shipped file.
- The `/` route is prerendered into the file, so content shows before the script runs.
- The script is compressed automatically once it is over 16 kB (`"build": { "compress": "auto" }`, the default; `true` / `false` force it). It is deflated and stored as base-122 text (7 bits per byte, against base64's 6), then inflated with `DecompressionStream` and imported as the same ES module. The examples' files come out 64–71% smaller: React 235 → 85 kB, three.js game 504 → 145 kB, Forge Arena 802 → 257 kB.
- Compression requires the browser's Compression Streams API; Safari added it in 16.4. Use `build.compress: false` when targeting a browser without that API. Graphics, WASM and other application APIs still need their own compatibility checks; see [the browser guidance](MODELS.md#ios-and-verification-limits).
- `public/` is not included; import assets from code so they are inlined.
- Dynamic `import()` of app code becomes a lazy chunk inside the same file (see [Lazy chunks in single HTML](#lazy-chunks-in-single-html)); without one, everything is one script, as before.
- `import.meta.env.TARGET` is `"single-html"` (or `"server"` / `"static"`), a build-time constant.
- Every single-html build writes `.forge/build-report.json`: total and gzip size, sections (CSS, boot data, script, unpacked JS), inlined `data:` payloads per MIME type and duplicates, workers, WASM, runtime URLs with context, the largest modules and their npm packages (version, license), and the budget result. `forge build` prints `Report: .forge/build-report.json · <classification> · N runtime URLs`.

### Strict offline single-HTML

```bash
forge build --target single-html --offline   # or "build": { "offline": true }
forge inspect dist/index.html                # the same analysis for any file; --json for machines
forge inspect page.html --allow https://api.example.com/   # extra allowed prefixes (repeatable)
```

- `forge inspect` unpacks a compressed script, then lists every `http(s)://` and `ws(s)://` URL in the code, styles and markup (XML namespaces on `www.w3.org` excepted, `data:` payloads skipped), each with a `class`:
  - `reference`: inert text, never fetched. URLs inside JavaScript/CSS comments (`//`, `/* */`) and HTML comments, inside comments of code held in a template literal (a shader's `// https://…` line; `'…'` and `"…"` strings don't count), and the built-in error-message prefixes `https://react.dev/errors/`, `https://reactjs.org/docs/error-decoder.html`, `https://web.dev/cross-origin-isolation-guide/` and `https://emscripten.org/docs/getting_started/FAQ.html` (React, onnxruntime-web and Emscripten loaders only paste these into error and warning text).
  - `allowed`: starts with a prefix in `build.offlineAllow` (e.g. `["https://api.example.com/"]`) or an `--allow` prefix. When the file is `<project>/dist/index.html` and `<project>/forge.config.json` exists, `forge inspect` applies its `build.offlineAllow` and prints which config it used (on stderr, so `--json` stays parseable), so it classifies the file as the build did.
  - `runtime`: everything else.
  No `runtime` URLs: `self-contained-offline`; otherwise `connected-client`. The table shows runtime URLs with the code around them and counts the others; `--json` keeps every URL with its class. React, three.js and onnxruntime-web apps need no `offlineAllow` entries.
- An offline build fails when any URL is `runtime`. The error lists each URL with the code around it; `dist/index.html` is removed so no half-valid file is left. Bundle the resource locally, remove it, or allow it.
- The classes are a static check. In the browser the offline CSP below enforces the rule regardless: `connect-src data: blob:` blocks any fetch, XHR or socket to a URL the inspector took for a reference, and `offlineAllow` does not loosen the CSP.
- Offline files carry a Content-Security-Policy `<meta>` right after `<meta charset>`: `default-src 'none'`, the app script pinned by its `sha256` hash, `blob:` for the unpacked module and workers, `'wasm-unsafe-eval'`, inline styles, and `data:`/`blob:` for images, media, fonts and `connect-src`. `security.allowEval` adds `'unsafe-eval'`. Without `offline` the output is unchanged.
- What the offline CSP does not cover: scripts the app itself creates from `blob:` URLs (the app's own code may build and run them, as the unpacked module does), and navigation. `default-src 'none'` stops fetches, sockets, frames and form posts, but a link, `location.href = …` or `window.open` can still leave the page and carry data in the URL; the inspector reports such URLs, the CSP does not block them.
- Inline script text is normalised before it is hashed: CR LF and lone CR become LF (as the HTML parser would do anyway), so the `sha256` in the CSP matches the bytes in the file. A NUL byte in the app script fails the offline build with its offset.
- `--offline` and `build.offline` need `--target single-html`.
- `"build": { "budget": { "maxBytes": 500000, "maxGzipBytes": 200000, "maxEntryBytes": 150000 } }` fails a single-html build that grows past a limit, naming the actual size and the three largest modules. `maxEntryBytes` limits the JavaScript decoded before the app starts: the module script plus the entry chunk and the chunks it statically imports (lazy chunks do not count).

### Lazy chunks in single HTML

```js
// app/page.js
export function mount(el) {
  el.querySelector("button").onclick = async () => (await import("./heavy.js")).run();
}
```

`forge build --target single-html` (with or without `--offline`) still writes one `dist/index.html`, but `heavy.js` and everything only it uses become a lazy chunk inside it, decoded the first time the `import()` runs:

- Each chunk sits once in the `<head>` as an inert `<script type="application/x-forge-chunk" data-name="chunks/heavy.<hash>.js" data-kind="lazy" data-deflated="…">`. Lazy chunks are packed (deflate-raw + base-122, as the compressed app script) unless `build.compress` is `false`; the entry chunk follows `build.compress` like a one-script build.
- The only executable script is a small loader (`id="__forge_app"`). `__forgeImport("chunks/x.js")` replaces each `import("./chunks/x.js")`; on its first call it decodes the chunk, first gives every chunk it statically imports a `blob:` URL (in dependency order, substituting the exact `"forge-chunk:<file>"` specifier Rolldown's import was rewritten to), then imports the chunk's own `blob:` URL. Results are cached, so a module shared by two lazy chunks is embedded, decoded and evaluated once.
- Integrity: the loader carries each chunk's SHA-256 (of the bytes it decodes: the inflated code, or the element's text), and is itself pinned by the offline CSP hash. A chunk whose bytes do not match is never imported (`forge: chunk … failed its integrity check`). It reads chunk elements only from the direct children of `<head>`, so markup in the prerendered body cannot add or replace a chunk, and a name that appears twice there stops the app with an error. The digest is `crypto.subtle` where the page has it (secure contexts, which include `file://` in current browsers), otherwise a small SHA-256 built into the loader (a page served over plain `http`). The checks add about 1.9 KB to the loader plus about 70 bytes per chunk.
- A chunk element anywhere in the file whose `data-name` repeats (for example one a page renders as raw HTML) fails `forge inspect` and the build; `inspect` matches the `type` in any letter case, as the browser does. A NUL byte in a chunk stored as plain text (`build.compress: false`, or a small entry chunk) fails the build with the chunk's name and offset, in every mode.
- Chunks that import each other statically in a cycle cannot all get a `blob:` URL first; the build fails and names the chunks (Rolldown normally avoids such cycles itself).
- Workers inside a lazy chunk are still bundled into it (`__forgeWorkerUrl`), and `new URL("./asset", import.meta.url)` stays a `data:` URL.
- The offline CSP is unchanged: the loader is hashed after every rewrite, chunk elements are not executable so they need no hash, and the decoded chunks run from `blob:`, which `script-src` already allows.
- `forge inspect` lists the chunks (`entry`, `initial` = statically imported by the entry, `lazy`) with packed and decoded bytes, and decodes every chunk before scanning for payloads and URLs, so a runtime URL inside a lazy chunk still fails `--offline`. `.forge/build-report.json` has `chunks` and `entryBytes`.
- When it splits: `build.codeSplitting` unset splits only when app code `import()`s a module that gets a chunk of its own (Forge's route modules then become chunks too); otherwise the output is byte-for-byte the one-script file. `"codeSplitting": true` always splits, `false` never does (dynamic imports are inlined).
- `forge:file`'s `saveSelf` copies the head, so a saved copy keeps its chunks.
- `forge pack` uses the same chunks and loader for a page's dynamic imports (see below).

### Rolldown options

Forge bundles with Rolldown 1.6.0 in-process. These `build` keys pass through to it; unset keeps Forge's defaults, and every key is validated (unknown keys and wrong values fail the build with the field named).

```json
{
  "build": {
    "minify": { "compress": true, "mangle": false, "keepNames": true, "removeWhitespace": true },
    "sourcemap": "inline",
    "legalComments": "none",
    "banner": "/*! my-app 1.0 | MIT */",
    "footer": "/* built with Next.RS */",
    "resolve": { "conditions": ["custom"], "mainFields": ["module", "main"], "alias": { "@lib": "./src/lib" } },
    "chunks": [{ "name": "vendor", "test": "[\\/]node_modules[\\/]", "priority": 10 }],
    "treeshake": { "moduleSideEffects": false },
    "codeSplitting": true,
    "external": ["host-module"]
  }
}
```

| Key | Values | Notes |
|---|---|---|
| `minify` | `true`, `false`, `{ compress, mangle, keepNames, removeWhitespace }` | Default: on in production. The object maps to Rolldown's minify options (omitted fields default to `true`, `keepNames` to `false`); `keepNames` keeps function and class names through mangling. |
| `sourcemap` | `true`, `false`, `"inline"`, `"hidden"` | `true`: `.map` files plus `sourceMappingURL`; `"hidden"`: `.map` files only; `"inline"`: a `data:` map in each chunk. Default: map files in dev builds of the server target. single-html accepts only `"inline"` and `false` (map files would be lost). |
| `legalComments` | `"none"`, `"inline"` | Rolldown's default keeps `/*! … */` and `@license` comments inline. Rolldown 1.6.0 has no `"eof"`; it is rejected. |
| `banner`, `footer` | strings | Placed verbatim before / after each client chunk after minification (Rolldown's `postBanner` / `postFooter`, so a minifier never strips them); not added to nested worker bundles. single-html rejects text containing `</script`. |
| `external` | `["specifier", …]` | Server target only, for the server bundle: exact specifiers left as imports for the runtime. Any other target fails, since a browser cannot load bare imports. |
| `resolve.conditions` | strings | Extra package `exports` conditions, added to `default`, `import`/`require` and `browser`. |
| `resolve.mainFields` | strings | package.json fields tried in order; replaces the default `browser`, `module`, `main`. |
| `resolve.alias` | `{ "from": "to" }` | `to` is a package specifier, or a project-relative path starting `./` / `../`. Merged with Forge's own `forge:*` modules, which cannot be aliased. |
| `chunks` | `[{ name, test, priority? }]` | Rolldown advanced chunking groups: modules whose absolute id matches the `test` regex go to `chunks/<name>.<hash>.js`. Static and server builds, and single-html builds that split. `name` must match `[A-Za-z0-9_-]+`. |
| `treeshake` | `true`, `false`, `{ moduleSideEffects }` | `false` keeps unused code; `moduleSideEffects: false` also drops modules imported only for their side effects (use with care: a CSS import is kept, other side-effect imports are not). |
| `codeSplitting` | `true`, `false` | `false` turns off chunks for every target (dynamic imports are inlined). single-html: see above. |

### Self-saving single files

`forge:file` turns a single-html app into a document: the file saves a copy of itself with your state inside, and opening that copy starts from the saved state. No server, no storage permissions, and the file can be emailed or shared like any other document.

```tsx
import { useDocument, useDrop, saveFile } from "forge:file";

export default function Notes() {
  // Starts from the state saved in this file (or the initial value). Ctrl/Cmd+S saves.
  const [doc, setDoc, { save, dirty }] = useDocument({ notes: [] as string[] });
  const dragging = useDrop(async (files) => setDoc({ notes: [...doc.notes, await files[0].text()] }));
  return (
    <main className={dragging ? "drop" : ""}>
      <button onClick={save}>{dirty ? "Save*" : "Save"}</button>
      <button onClick={() => saveFile(doc, "notes.json")}>Export JSON</button>
      {doc.notes.map((n, i) => <p key={i}>{n}</p>)}
    </main>
  );
}
```

- `saveSelf(state)` writes `<the original file> + <script id="__FORGE_STATE__">` and downloads it under the current file name; saving an unchanged copy again is byte-identical. `{ picker: true }` uses the File System Access API where available: pick the same file once to save in place, and later saves write there directly.
- The copy client-renders on open (the markup prerendered at build time no longer matches the saved state), so there is no hydration mismatch.
- `embeddedState()` reads the saved state outside React; `selfHtml(state)` returns the document without saving it.
- Versioned documents: `useDocument` embeds `{"$forge":"doc","v":<version>,"data":…}`. Pass `{ version: 2, migrate: (data, from) => upgraded }` when the shape changes; a file saved at an older version goes through `migrate`, which must return the new data. A file from a newer app, or one that can't be upgraded, starts from `initial` and the reason is in `error` (show it). State saved before versioning (or by `saveSelf` directly) counts as version 0 and loads as is when there is no `migrate`. `encodeState`, `decodeState` and `migrateState` are the same steps as pure functions.
- Drafts: `{ name: "notes", draft: true }` keeps unsaved state in localStorage under `forge:draft:notes`. If the tab closes before a save, the next load returns it as `draft`; call `restoreDraft()` or `discardDraft()`. A successful save clears it. `name` is also the saved file's name (`.html` is added when it has no extension).

```tsx
const [doc, setDoc, { save, error, draft, restoreDraft, discardDraft }] =
  useDocument({ notes: [] as string[], tags: [] as string[] }, {
    name: "notes", version: 2, draft: true,
    // Version 1 files had no tags.
    migrate: (data) => ({ ...(data as { notes: string[] }), tags: [] }),
  });
```
- `openFile` / `openFiles` (no `<input>` plumbing, `[]`/`null` on cancel), `saveFile(blob | string | bytes | json, name)`, `onDrop` / `useDrop` for drag-and-drop anywhere or on one element.
- See `examples/pixel` (`forge new my-art --template pixel`): a pixel-art editor in one 90 kB file with image import by drop, PNG/JSON export and save-self.

## Packing any page: `forge pack`

`forge pack page.html` turns an existing HTML page (a CodePen export, a three.js demo, an AI-generated prototype) into one file that works offline, from `file://`, with zero network requests.

```bash
forge pack demo.html                 # → demo.packed.html
forge pack demo.html -o dist/app.html --compress on
forge pack demo.html --offline       # only the package and download caches
forge pack demo.html --watch         # repack on save, serve it at :3000 with live reload
```

- **CDN URLs become npm packages.** unpkg, jsDelivr, esm.sh, Skypack, jspm and esm.run URLs are fetched from the npm registry (`FORGE_NPM_REGISTRY` or `--registry` to change it), verified against the registry's sha512 integrity, and cached in `~/.cache/forge` (`FORGE_CACHE_DIR`). A pinned file is that file; a package URL resolves like an import. Anything else is downloaded over HTTP.
- **Module scripts and the import map** are bundled into one module (Rolldown, minified, tree-shaken, one copy of each package), compressed like single-html builds. Addons that import `"three"` get the same `three` as the page.
- **Dynamic imports stay lazy.** An `import("./heavy.js")` that Rolldown gives a chunk of its own becomes an inert, packed chunk in the `<head>`, decoded and run only when the import does, with the single-html lazy-chunk loader (SHA-256 per chunk, shared modules once; see *Lazy chunks in single HTML*). Without such an import the output is unchanged. `--compress off` keeps dynamic imports inlined in the one module script (Rolldown still runs the imported module only when `import()` is called, but it is parsed at load): use it where `blob:` module URLs are unavailable, for example under a hosting CSP without `blob:` in `script-src`. Stylesheets that lazy modules import are applied at load, as before. The packed file has no CSP of its own (the page's is removed); the loader is its one new executable script.
- **Classic scripts and stylesheets** are inlined in place, and large ones are compressed and inflated synchronously where they stood, so script order and render-blocking CSS behave as before. `defer`/`async` scripts move to the end of `<body>`.
- **`<script type="text/babel">`** is compiled ahead of time (JSX, optional TypeScript via `data-presets`), and the ~3 MB Babel runtime is dropped. Top-level declarations stay global, as with Babel.
- **Assets**: images (`src`, `srcset`, posters), icons, `url()` in CSS and style attributes, `@import`ed sheets, web fonts (Google Fonts included), and string literals in page code that name a file next to the page or an absolute asset URL (`"textures/crate.png"`, `"https://…/model.glb"`, `new URL("./x.png", import.meta.url)`) become data URLs.
- **Removed**: resource hints, `nomodule` fallbacks, and CSP `<meta>` tags (they would block the inlined code). `integrity` attributes are checked before inlining; a mismatch is an error.
- **Safety**: only files inside the page's folder are read (no hidden files, nothing reached through symlinks or `..`). Nothing is fetched from localhost or private networks, including cloud metadata at 169.254.169.254 and redirects that lead there, because a packed file is meant to be shared (`--allow-private-network` when you mean it; the configured registry is always allowed). Package install scripts never run.
- The output always declares UTF-8 (pages without a charset are read as windows-1252 from disk); non-UTF-8 inputs are decoded with their declared charset.

### One component, one file

`forge pack` also takes a single `.jsx` / `.tsx` / `.js` / `.ts` file, with no project, `package.json` or `node_modules` needed:

```bash
forge pack Counter.tsx            # → Counter.html
forge pack sketch.js --title "Sketch"
```

- A default-exported component is mounted with `react-dom/client` (or Preact's `render` when the file imports `preact`, with JSX compiled for Preact).
- A module exporting `mount(el)` gets the page's root element; any other file just runs as the page's module.
- Bare imports (`react`, `lucide-react`, `recharts`, `three`, …) install from npm at the versions in a `package.json` next to the file, else the latest. A nearby `node_modules` is used first.
- CSS imports are inlined. If the markup uses Tailwind classes and the file imports no stylesheet (the usual shape of AI-generated components), Tailwind's browser build is added (`--tailwind` / `--no-tailwind` to decide yourself).
- The output is `<Name>.html` next to the file, or `<Name>.packed.html` if `<Name>.html` exists and was not written by `forge pack`. The title comes from the file name (`counter-app.tsx` → "Counter App") unless you pass `--title`.

Not handled yet: workers created from separate files, `text/babel` with `data-type="module"`, and assets whose URLs are built at runtime (`path + name + ".png"`); the command lists what it kept as links.

## Virtual modules

| Module | Exports |
|---|---|
| `forge:navigation` | `Link`, `navigate`, `prefetch`, `href`, `useRouter`, `useParams`, `usePathname`, `useSearchParams`, `currentRoute`, `notFound`, `redirect` |
| `forge:data` | `useData`, `getData`, `preloadData` |
| `forge:cache` | `cache(key, fn, { ttl, tags })` memoize; `get(key)`, `set(key, value, { ttl, tags })`, `keys(prefix)` key-value store; `invalidate(keyOrTag)`. Server: shared by all workers; `invalidate("/path")`, `"/path/*"` or `"*"` also evicts cached pages |
| `forge:store` | `store.get/set/remove`, `usePersistentState(key, initial)`: localStorage-backed, survives reloads, syncs tabs |
| `forge:ai` | `chat()`, `runAgent()` ([above](#ai-chat-tools-and-agents)); `streamText(url, init)`, `sse(response)`, `sseResponse(asyncIterable)`, `useStream()`, `remainingBudget(capacity, usage, reserve)` |
| `forge:realtime` | browser: `connect(path, handlers)`, `useSocket(path, onMessage)`; server: `publish(topic, msg)`, `subscribers(topic)` |
| `forge:file` | `openFile`, `openFiles`, `saveFile`, `onDrop`, `useDrop`; self-saving single files: `useDocument`, `saveSelf`, `embeddedState`, `selfHtml`, `fileName` ([above](#self-saving-single-files)) |
| `forge:game` | Fixed-step `loop`, multipointer `input`, DPR-aware `fit`, `joystick`, `actionButton`, `gamepad`, `adaptiveQuality`, async `createRenderer` fallback ([models guide](MODELS.md)) |
| `forge:mesh` | `loadMeshGenerator`, `validateMesh`; Rust mesh ABI validation and copied typed arrays |
| `forge:wasm/<name>` | Default-exported URL for a configured Rust library; hashed asset or embedded data URL |
| `forge:ui` | components, `Theme`, looks, hooks ([above](#interface-forgeui), [FORGE_UI.md](FORGE_UI.md)) |
| `forge:n8n` | `trigger(url, data, options)`, `webhook(handler, options)`, `WorkflowError` ([above](#automation-n8n-and-webhooks)) |
| `forge:test` | `test`, `describe`, `expect`, `beforeEach`, `afterEach` for `forge test` ([above](#scripts-and-tests)) |

Types are written to `.forge/types/` (`forge.d.ts`, `forge-ui.d.ts` and configured aliases in `forge-wasm.d.ts`) on every build and on `forge check`; include `.forge/types` in `tsconfig.json`.

## Assets and CSS

- `import "./styles.css"`: global CSS, bundled into one stylesheet in import order. Production builds drop its comments and insignificant whitespace (never a value or selector); `build.minify: false` or `removeWhitespace: false` keeps the source text, and `/*! … */` comments stay unless `legalComments` is `"none"`.
- `import url from "./logo.png"`: images, audio, video, fonts, `.glb/.gltf/.hdr/.ktx2`, `.wasm`, `.onnx`, `.gguf`, `.safetensors` become a hashed URL (single-html: a data URL).
- `import src from "./shader.frag"`: `.glsl .vert .frag .wgsl .txt .md .csv .prompt` become strings.
- `.json` imports are parsed objects.
- Files in `public/` are served at the site root (`public/robots.txt` → `/robots.txt`).
- Range requests: static files (`public/` and `/_forge/static/`) answer a single `Range: bytes=a-b`, `a-` or `-n` with `206` and `Content-Range` (always the identity bytes, never a compressed variant), unsatisfiable ranges with `416`, and multi-range or malformed headers with the full `200`. `If-Range` (strong ETag or exact `Last-Modified`) is honoured, and `If-None-Match` / `If-Modified-Since` → `304` takes precedence over `Range`. Large files are seeked, not read whole, so `<video>`/`<audio>` seeking works.

## Configuration

`forge.config.json` (every key optional; unknown keys are an error):

```json
{
  "appDir": "app",
  "publicDir": "public",
  "outDir": ".forge",
  "distDir": "dist",
  "title": "Forge App",
  "lang": "en",
  "server": {
    "host": "127.0.0.1",
    "port": 3000,
    "workers": 0,
    "env": ["OPENAI_API_KEY"],
    "allowFetch": ["api.openai.com", "*.example.com"],
    "memoryLimitMb": 256,
    "timeoutMs": 15000,
    "cpuMs": 2000,
    "maxBodyBytes": 1048576,
    "pageCacheEntries": 1024,
    "accessLog": false,
    "requestScope": true,
    "stackLimitKb": 8192
  },
  "security": {
    "allowEval": false,
    "csp": true,
    "connectSrc": ["https://api.example.com"]
  },
  "build": {
    "minify": true,
    "sourcemap": false,
    "compress": "auto",
    "define": { "__VERSION__": "\"1.0.0\"" },
    "wasm": [],
    "offline": false,
    "offlineAllow": [],
    "budget": { "maxBytes": 500000, "maxGzipBytes": 200000, "maxEntryBytes": 150000 }
  }
}
```

- `workers: 0` means one JS worker per core (max 8). `PORT` in the environment overrides `server.port`.
- `server.accessLog: true` prints one line per request in production (`forge dev` always does). Every response carries a `Server-Timing` header, so devtools show server time.
- `security.csp`: `true` (default policy), `false` (no header), or a string (your policy; `{nonce}` is replaced per response).
- Compile-time constants: `process.env.NODE_ENV`, `import.meta.env.MODE/DEV/PROD/SSR`, plus `build.define`.
- Rolldown options (`minify` objects, `sourcemap` modes, `legalComments`, `banner`/`footer`, `external`, `resolve`, `chunks`, `treeshake`, `codeSplitting`): see [Rolldown options](#rolldown-options).
- `build.wasm` is opt-in; each entry requires a unique lowercase `name` and a project-relative `manifestPath`. Optional `features: []` and `defaultFeatures: true` are passed to Cargo. Install Rust and the `wasm32-unknown-unknown` target, and commit the crate's `Cargo.lock`. Full configuration and ABI details are in [MODELS.md](MODELS.md).

## Security model

Build time (every app module, with positions):
- `eval`, indirect `eval`, `globalThis.eval`, `new Function` and `Function(...)` are rejected unless `security.allowEval`.
- Imports of Forge internals (`ext:*`, `forge:internal*`, `.forge/generated`) and remote imports (`http:`, `https:`, `data:`, `blob:`) are rejected. Node built-ins are rejected in browser code.
- Strings and comments never trigger the scanner (it walks the AST).
- Configured Rust crates compile with Cargo's normal host permissions. Build scripts/procedural macros are trusted build inputs; they do not run in the QuickJS server sandbox. Rust compiler failures abort the build instead of reusing stale WASM.

Runtime:
- Server code sees only the env variables listed in `server.env`.
- `fetch()` reaches only hosts in `server.allowFetch`; redirects are re-checked; only `http(s)`.
- Every JS worker has a heap cap, a stack cap, a CPU budget per uninterrupted run, and a wall-clock timeout per request. A worker that exceeds a hard limit is replaced; other workers keep serving.
- `eval` and the Function constructors (including `async`/generator ones and `(function(){}).constructor`) do not exist in the server engine unless `security.allowEval`: the engine is built without QuickJS's eval intrinsic.
- `server.capabilities`, when set, limits the host ops server code can call; each op checks it itself (see [Runtime policy and limits](#runtime-policy-and-limits)).
- HTML responses carry a strict CSP with a fresh nonce per response, `nosniff` and a referrer policy. Production errors never reach the client; development errors show details.
- `forge start` refuses a build whose files no longer match `capsule.json` (blake3 hashes).
- Static file serving cannot escape its directory and never serves dotfiles.

Known limits: workers share one process (no process-per-worker isolation yet), the in-memory caches are per process, and code already inside `node_modules` is not scanned.

## Server JavaScript environment

Server code runs in QuickJS (ES2023, modules, async). Available globals: `fetch`, `Request`, `Response`, `Headers`, `URL`, `URLSearchParams`, `ReadableStream`, `TransformStream`, `TextEncoder`/`TextDecoder` (+ streams), `AbortController`/`AbortSignal`, `setTimeout`/`setInterval`, `queueMicrotask`, `MessageChannel`, `crypto.getRandomValues`/`randomUUID`, `performance.now`, `atob`/`btoa`, `console`.

`Intl` is provided for `en-US`: `NumberFormat` (decimal, percent, currency, unit, compact), `DateTimeFormat` (in UTC), `PluralRules`, `RelativeTimeFormat`, `ListFormat`, and the `toLocaleString` family. Output matches browsers, so formatted numbers and dates hydrate without mismatches. Format dates with `timeZone: "UTC"`, because the server has no local time zone.

Not available: Node.js built-ins (`fs`, `net`, ...), `Intl` locales other than `en-US`, `process`, `Buffer`. Packages that need Node fail at build time with a clear error. `eval` and `new Function` throw `TypeError: eval is not supported` unless `security.allowEval` is on.

### Runtime policy and limits

**Request scope.** Timers, zero-delay tasks and fetches started while a request is handled belong to that request. When its response ends (finished, failed, client gone, or 504), the work it still owns stops: timers never fire, in-flight fetches reject with an `AbortError`, and unread response bodies are dropped (reading one later throws). Work started at module top level or by socket handlers keeps running as before. A promise shared between requests continues under the request that settled it, so while other requests are running on the same worker an ended request's work is only marked, and it is cancelled once that worker has no request in flight, or at the latest `timeoutMs` after it was marked (or as soon as more than 4096 such ops and bodies pile up), so steady traffic cannot keep leaked intervals alive. A request can clear its own timers and module-level ones, but not another request's (timer ids are sequential, so they can be guessed): `clearTimeout` on another request's id does nothing. A fetched response body belongs to the request that fetched it: another request cannot read, stream or drop it (module-level bodies are shared; a body left by an ended request is only reachable by ended requests' code until it is cancelled). `forge dev` prints one line per request that ended with work left: `forge: request /path ended with N timers, M fetch bodies still pending (cancelled)`. Set `"server": { "requestScope": false }` to keep the old lifetime.

**Capabilities.** List the host op families server code may use, and every other family throws `CapabilityError: <family> is not declared in server.capabilities`:

```json
{ "server": { "capabilities": ["fetch", "cache", "timers"] } }
```

| Family | Covers |
| --- | --- |
| `fetch` | `fetch()` |
| `cache` | `forge:cache` (including its wait for another worker's lease) |
| `realtime` | `forge:realtime` and socket `send`/`subscribe`/`publish` |
| `env` | `ctx.env` |
| `random` | `crypto.getRandomValues`, `crypto.randomUUID`, `Math.random` |
| `timers` | `setTimeout`/`setInterval` with a delay |

Some scheduling is always allowed, even when `timers` is not declared, because React's server renderer and `forge:cache` need it: zero-delay `setTimeout(fn, 0)`, `queueMicrotask`, `MessageChannel` (all run as soon as the current work is done, never later), and `forge:cache`'s short back-off while another worker computes a key, which comes with `cache`. So leaving out `timers` stops code from waiting, not from yielding.

Without `server.capabilities` everything is allowed. The ops refuse on their own, so code that reaches them some other way gets the same error. `forge check` prints what the app's source appears to use next to what it declares (a note) and warns about each undeclared family (a best-effort scan of `app/`; npm packages are not scanned).

**Deterministic runs.** `FORGE_SEED=<u64>` seeds `Math.random`, `crypto.getRandomValues` and `crypto.randomUUID`, and starts `Date.now()`, `new Date()` and `performance.timeOrigin` at 2025-01-01T00:00:00Z, advancing in real time. Two runs with the same seed and worker produce the same values. It applies to `forge dev`, `forge test`, `forge run` and `forge build --dev`; production builds (their prerendered pages and loader data) and `forge start` ignore it unless `FORGE_DETERMINISTIC=1` is also set, so prerendered `randomUUID()` values are never predictable by accident.

**Fake services.** `server.provide.fetch` maps URL prefixes to fixture files (relative to the project) or faults, for `forge dev` and `forge test`:

```json
{
  "server": {
    "allowFetch": ["api.example.com"],
    "provide": {
      "fetch": {
        "https://api.example.com/users": "fixtures/users.json",
        "https://api.example.com/flaky": { "status": 503 },
        "https://api.example.com/down": { "error": "reset" }
      }
    }
  }
}
```

The longest matching prefix wins. A fixture answers 200 with a `content-type` from its extension; `{ "status": n }` answers with that status and an empty body; `{ "error": "reset" }` makes `fetch()` reject. `server.allowFetch` still applies. Production builds and `forge start` refuse a config with `server.provide`.

**Limits.** `memoryLimitMb` caps each worker's heap: a request that runs out answers 500 and the worker is rebuilt. `stackLimitKb` (default 8192, 64 to 65536) caps the JS stack: deeper recursion throws a `RangeError` (a 500 unless caught) and the worker keeps its state. `cpuMs` stops a synchronous run that takes too long and rebuilds the worker. `timeoutMs` bounds the wait for a response head (504).

Body handles and op ids are checked by the host: a handle is a slot and a generation, so a dropped or made-up handle never reaches another response's body, and handles are not exposed to app code at all. A cache TTL is clamped to 0 (NaN, negative) through 100 years (`Infinity` and larger), and a host op that fails in Rust rebuilds its worker instead of leaving it dead. `crypto.getRandomValues` fills at most 65536 bytes per call and throws `QuotaExceededError` above that, as in browsers. The runtime's own plumbing uses copies of `JSON`, `Map`, `Array`, `String`, `Promise` and typed-array methods taken before app code runs, and reaches request and response `Headers`, `URL`, `URLSearchParams`, bodies and streams through private helpers, never through their (patchable) public methods, iterators or `instanceof`, so app code that patches those built-ins does not see other requests' data. `Promise.prototype.then`, `Promise.prototype.constructor` and `Promise[Symbol.species]` are locked (non-writable, non-configurable), because every `await` consults them: code that assigns them throws, while subclassing `Promise` still works. The entry points the host calls for each request, abort and socket event are registered once by the runtime and kept in Rust: they are not globals, so app code cannot read, wrap or replace them. Generic lookups that every engine makes on plain objects (a `then` getter on `Object.prototype` when a promise settles, `toJSON` during `JSON.stringify`) are not covered.

**Panics.** A Rust panic while the server handles one request (before its response starts) answers that request with a 500 and keeps the connection, the server and later requests working: the server's shared locks tolerate a panic while held (the page cache is emptied rather than trusted), and a page's `revalidate` is clamped to 100 years like cache TTLs.

## Deploying

Server target: copy the `forge` binary, `.forge/`, `public/` and `forge.config.json`, then `forge start` (it binds `server.host:server.port`; set `"host": "0.0.0.0"` behind a load balancer). Health checks: `/health/live`, `/health/ready`. SIGTERM drains gracefully. Static assets are precompressed (Brotli and gzip) and immutable-cached; put a CDN or reverse proxy in front for HTML compression and TLS.

Static target: upload `dist/` anywhere (S3, GitHub Pages, Netlify, nginx) at the domain root; serve `404.html` for misses.

Single-html: send the file. It works from disk, email attachments, USB sticks and intranets.
