// POST { passcode } -> a 30-minute session cookie for /api/docs (demo auth).
// The passcode is checked against the server's DOC_PASSCODE; DOC_API_TOKEN stays on the server.
import { braked, clientKey, isJson, json, newSession, sameSecret, tooManyFailures } from "../_store";

export async function POST(request: Request, { env }: ForgeContext) {
  const passcode = env.DOC_PASSCODE;
  if (!passcode || !env.DOC_API_TOKEN) return json({ error: "document sync is not configured (set DOC_API_TOKEN and DOC_PASSCODE)" }, 503);
  if (!isJson(request)) return json({ error: "send application/json" }, 415);
  const client = clientKey(request, env);
  if (tooManyFailures(client)) return braked();
  const body: unknown = await request.json().catch(() => null);
  const given = typeof body === "object" && body !== null && "passcode" in body ? body.passcode : null;
  if (typeof given !== "string" || !sameSecret(given, passcode)) {
    tooManyFailures(client, true);
    return json({ error: "wrong passcode" }, 401);
  }
  return json({ ok: true }, 200, { "set-cookie": newSession(request) });
}
