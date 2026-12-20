# AI studio: Effect workflow + LiveKit connected voice

Two pages:

- `/`: an [Effect](https://effect.website) 4.2.1 workflow that summarises five documents through forge:ai's offline mock model. It runs at most 2 streams at once, has a per-item timeout and typed failures (`TimeoutError`, `ProviderError`, `ValidationError`), and Interrupt cancels it structurally: in-flight streams are aborted and their finalizers run. A versioned checkpoint is kept in `localStorage` after every item, and Resume skips the items it already holds. This page is the whole offline single-HTML build.
- `/voice`: connected voice with [LiveKit](https://livekit.io). It needs a server and is never in the offline build. Enable microphone, Connect, Interrupt and Disconnect are explicit buttons. Leaving the page disconnects and stops the microphone. Camera, screen share and speech models are off.

```bash
npm install
npm run build        # forge build --target single-html --offline → dist/index.html (workflow page only)
npm test             # workflow, token/HMAC, offline file and server-bundle checks
npm run typecheck
```

`npm run build` and `npm test` call `forge`. If it isn't on your PATH, use `../../target/debug/forge build --target single-html --offline`, or set `FORGE_BIN` for the tests.

## Connected voice

1. Get a LiveKit server: LiveKit Cloud, or run one yourself with `livekit-server --dev`, whose dev key and secret are `devkey` / `secret`.
2. Run the server build with its environment (`server.env` in `forge.config.json`):

   ```bash
   LIVEKIT_API_KEY=devkey LIVEKIT_API_SECRET=secret LIVEKIT_URL=ws://localhost:7880 \
   STUDIO_SESSION_TOKEN=$(openssl rand -hex 16) forge dev
   ```

3. Open `/voice` and paste the `STUDIO_SESSION_TOKEN` value as the demo session token. The page sends it as `Authorization: Bearer …`, and a `studio_session` cookie works too. `POST /api/livekit/token` answers 401 without it. After 20 wrong tokens from one client in a minute it answers 429. Generate the token with `openssl rand -hex 32`. With it, the route returns a room token that is valid for 10 minutes and signed HS256 with `{ roomJoin, room, canPublish, canSubscribe, canPublishData, canPublishSources: ["microphone"] }`. The API secret never leaves the server.

The session token is a demo stand-in for real authentication. Put your app's own session check in `app/_lib/livekit-token.ts` before you deploy.

### The agent (operated separately)

This example only joins a room. The voice agent is a separate process that you run, for example with [LiveKit Agents](https://docs.livekit.io/agents/) (Python or Node), using the same `LIVEKIT_URL` / key / secret. Have it join the same room and publish its audio. The server prefixes every room name with `studio-`, so the page's default room `studio` is the LiveKit room `studio-studio` (the token response's `room` field shows the granted name). It should also stop speaking when it receives a data message on topic `lk.agent.interrupt` with the payload `{"type":"interrupt"}`. Speech-to-text, the LLM and TTS all live in that agent, not in this page.

## Notes

- `forge:ai`'s `mockModel` is internal, and `streamText` needs an HTTP endpoint, so the page streams through `chat({ provider: "mock", delay, signal })`. That is the same mock, and it honours the abort signal.
- `build.offlineAllow` lists `forge:ai`'s default provider URLs. The mock provider never fetches them, and the offline CSP (`connect-src data: blob:`) blocks them anyway.
- Forge's server runtime has `crypto.getRandomValues` but no `crypto.subtle`. HMAC-SHA256 is therefore written in pure JS, and `test/token.test.mjs` checks it against RFC 4231 and `node:crypto`.
- The tests import the TypeScript sources by compiling them with `typescript.transpileModule` into `test/.out/`. The provider in `test/workflow.test.mjs` is a labelled test double.
