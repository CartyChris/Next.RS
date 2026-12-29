// Effect workflow: summarise N documents with bounded concurrency, a per-item timeout, typed
// failures, structured cancellation and a resumable checkpoint. Pure Effect (no DOM, no forge:*
// imports), so it runs in the browser, on the server and under `node --test`; the model is
// injected as a `Provider` (the page passes forge:ai's mock provider).
import { Cause, Data, Effect, Exit, Option } from "effect";

export const CHECKPOINT_VERSION = 1;
export const CONCURRENCY = 2;
export const DEFAULT_TIMEOUT_MS = 15_000;
/** Only the pure validation step retries; provider calls never do. */
export const VALIDATION_RETRIES = 2;
const MAX_SUMMARY = 600;

export class TimeoutError extends Data.TaggedError("TimeoutError")<{ id: string; ms: number; message: string }> {}
export class ProviderError extends Data.TaggedError("ProviderError")<{ id: string; message: string }> {}
export class ValidationError extends Data.TaggedError("ValidationError")<{ id: string; message: string }> {}
export type WorkflowError = TimeoutError | ProviderError | ValidationError;

export type Doc = { id: string; title: string; text: string };
export type Checkpoint = { version: typeof CHECKPOINT_VERSION; done: Record<string, string> };
/** Streams the model's reply; must stop when `signal` aborts. */
export type Provider = (prompt: string, signal: AbortSignal, doc: Doc) => AsyncIterable<string>;
export type WorkflowOptions = {
  provider: Provider;
  checkpoint?: Checkpoint;
  timeoutMs?: number;
  onDelta?: (id: string, piece: string) => void;
  onCheckpoint?: (checkpoint: Checkpoint) => void;
  onFinalize?: (id: string) => void;
  onValidate?: (id: string) => void;
};

export const promptFor = (doc: Doc) => `Summarise "${doc.title}" in one sentence:\n\n${doc.text}`;

// The provider stream as a scoped resource: interruption (parent interrupt or timeout) runs the
// release, which aborts the stream and waits for it to close before the fiber counts as done.
function streamDoc(doc: Doc, o: WorkflowOptions): Effect.Effect<string, ProviderError> {
  let running: Promise<unknown> = Promise.resolve();
  return Effect.acquireUseRelease(
    Effect.sync(() => new AbortController()),
    (ac) =>
      Effect.tryPromise({
        try: () => {
          const p = (async () => {
            let out = "";
            for await (const piece of o.provider(promptFor(doc), ac.signal, doc)) {
              out += piece;
              o.onDelta?.(doc.id, piece);
            }
            return out;
          })();
          running = p.catch(() => undefined);
          return p;
        },
        catch: (e) => new ProviderError({ id: doc.id, message: e instanceof Error ? e.message : String(e) }),
      }),
    (ac) =>
      Effect.sync(() => ac.abort()).pipe(
        Effect.andThen(Effect.promise(() => running)),
        Effect.andThen(Effect.sync(() => o.onFinalize?.(doc.id))),
      ),
  );
}

const validate = (doc: Doc, text: string, o: WorkflowOptions): Effect.Effect<string, ValidationError> =>
  Effect.suspend(() => {
    o.onValidate?.(doc.id);
    const s = text.replace(/\s+/g, " ").trim();
    return s ? Effect.succeed(s.slice(0, MAX_SUMMARY)) : Effect.fail(new ValidationError({ id: doc.id, message: `empty summary for ${doc.id}` }));
  }).pipe(Effect.retry({ times: VALIDATION_RETRIES }));

/** Runs the job; resolves with the final checkpoint. Items already in `checkpoint` are skipped. */
export function runWorkflow(docs: readonly Doc[], o: WorkflowOptions): Effect.Effect<Checkpoint, WorkflowError> {
  return Effect.suspend(() => {
    let cp: Checkpoint = { version: CHECKPOINT_VERSION, done: { ...o.checkpoint?.done } };
    const ms = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const pending = docs.filter((d) => !Object.hasOwn(cp.done, d.id));
    const one = (doc: Doc) =>
      streamDoc(doc, o).pipe(
        Effect.timeoutOrElse({ duration: ms, orElse: () => Effect.fail(new TimeoutError({ id: doc.id, ms, message: `${doc.id} timed out after ${ms} ms` })) }),
        Effect.flatMap((text) => validate(doc, text, o)),
        Effect.tap((summary) =>
          Effect.sync(() => {
            cp = { version: CHECKPOINT_VERSION, done: { ...cp.done, [doc.id]: summary } };
            o.onCheckpoint?.(cp);
          }),
        ),
      );
    return Effect.forEach(pending, one, { concurrency: CONCURRENCY, discard: true }).pipe(Effect.map(() => cp));
  });
}

/** The typed failure of a finished run, if it failed with one. */
export const failureOf = <A>(exit: Exit.Exit<A, WorkflowError>): WorkflowError | undefined =>
  Exit.isFailure(exit) ? Option.getOrUndefined(Cause.findErrorOption(exit.cause)) : undefined;

/** Validates a stored checkpoint (the one boundary where external JSON enters). */
export function parseCheckpoint(json: string): Checkpoint {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error("invalid checkpoint: not JSON");
  }
  if (typeof raw !== "object" || raw === null) throw new Error("invalid checkpoint: not an object");
  const version: unknown = Reflect.get(raw, "version");
  if (version !== CHECKPOINT_VERSION) throw new Error(`unsupported checkpoint version ${String(version)} (expected ${CHECKPOINT_VERSION})`);
  const done: unknown = Reflect.get(raw, "done");
  if (typeof done !== "object" || done === null || Array.isArray(done)) throw new Error("invalid checkpoint: done must be an object");
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(done)) {
    if (typeof v !== "string") throw new Error(`invalid checkpoint: output for ${k} is not a string`);
    out[k] = v;
  }
  return { version: CHECKPOINT_VERSION, done: out };
}
