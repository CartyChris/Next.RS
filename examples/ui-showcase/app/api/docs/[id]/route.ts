// GET  /api/docs/:id -> { v, data, etag }, upgraded to the current version.
// PUT  /api/docs/:id with If-Match: <etag> and an encodeState() envelope -> { v, etag };
//      412 with the server's copy when the etag is stale; 413 over 256 KB.
import {
  MAX_BYTES, authorize, docId, isJson, json, parseEnvelope, readDoc, view, writeDoc,
} from "../_store";

// Exporting `socket` pins every request for one document to one worker, so the If-Match
// check and the write below run with no other request for that document in between.
export const socket: ForgeSocketHandlers<{ id: string }> = {
  open(ws) {
    ws.close(1008, "documents are HTTP only");
  },
};

function shown(id: string) {
  const doc = readDoc(id);
  if (!doc) return null;
  try {
    return { doc, body: view(doc) };
  } catch (e) {
    // The detail goes to the server log; clients get a generic message.
    console.error(`docs: cannot upgrade ${id}:`, e instanceof Error ? e.message : String(e));
    return { doc, error: "the stored document could not be read" };
  }
}

export function GET(request: Request, { params, env }: ForgeContext<{ id: string }>) {
  const denied = authorize(request, env);
  if (denied) return denied;
  const id = docId(params.id);
  if (!id) return json({ error: "document ids are 1-64 lowercase letters, digits and dashes" }, 400);
  const found = shown(id);
  if (!found) return json({ error: "no such document" }, 404);
  if (!found.body) return json({ error: found.error }, 500);
  return json(found.body, 200, { etag: found.doc.etag });
}

export async function PUT(request: Request, { params, env }: ForgeContext<{ id: string }>) {
  const denied = authorize(request, env);
  if (denied) return denied;
  const id = docId(params.id);
  if (!id) return json({ error: "document ids are 1-64 lowercase letters, digits and dashes" }, 400);
  if (!isJson(request)) return json({ error: "send application/json" }, 415);
  if (Number(request.headers.get("content-length") ?? 0) > MAX_BYTES) return json({ error: "documents are at most 256 KB" }, 413);
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > MAX_BYTES) return json({ error: "documents are at most 256 KB" }, 413);
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return json({ error: "body is not JSON" }, 400);
  }
  const envelope = parseEnvelope(parsed);
  if (typeof envelope === "string") return json({ error: envelope }, 422);

  // From here to the write there is no await: nothing else touches this document meanwhile.
  const current = readDoc(id);
  const ifMatch = request.headers.get("if-match");
  // A document the server doesn't hold (new, or lost with a restart) is created whatever If-Match says.
  if (current && ifMatch !== current.etag) {
    const found = shown(id);
    return json({ error: "conflict: the document changed on the server", ...(found?.body ?? {}) }, 412, { etag: current.etag });
  }
  const saved = writeDoc(id, envelope.v, envelope.data, current);
  return json({ v: saved.v, etag: saved.etag }, 200, { etag: saved.etag });
}
