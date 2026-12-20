import { get, set } from "forge:cache";
import { issueToken, type Brake } from "../../../_lib/livekit-token";

// POST /api/livekit/token: a <=10 min LiveKit room token for an authenticated demo session
// (STUDIO_SESSION_TOKEN as a Bearer header or studio_session cookie). The API secret never
// leaves the server; see README.md. Wrong session tokens are braked per client in forge:cache,
// which every worker shares.
const brake: Brake = {
  failures(client, now) {
    const entry = get(`studio:fail:${client}`);
    if (typeof entry !== "object" || entry === null) return 0;
    const count: unknown = Reflect.get(entry, "count"), reset: unknown = Reflect.get(entry, "reset");
    return typeof count === "number" && typeof reset === "number" && reset > now ? count : 0;
  },
  fail(client, now) {
    const entry = get(`studio:fail:${client}`);
    const reset: unknown = typeof entry === "object" && entry !== null ? Reflect.get(entry, "reset") : undefined;
    const until = typeof reset === "number" && reset > now ? reset : now + 60_000;
    set(`studio:fail:${client}`, { count: this.failures(client, now) + 1, reset: until }, { ttl: Math.max(1, Math.ceil((until - now) / 1000)) });
  },
};

export function POST(request: Request, { env }: ForgeContext) {
  return issueToken(request, env, Date.now(), brake);
}
