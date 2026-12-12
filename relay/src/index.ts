import { joinResponse } from "./join";
import { ClerkUnavailable, membership, verifyToken, type ClerkEnv } from "./clerk";
import { Room, randomHex } from "./room";

export { Room };

interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env extends ClerkEnv {
  ROOMS: DurableObjectNamespace<Room>;
  ROOMS_RL?: RateLimiter;
  AUTH_TIMEOUT_MS?: string;
}

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

async function createRoom(request: Request, env: Env): Promise<Response> {
  if (env.ROOMS_RL) {
    const key = request.headers.get("cf-connecting-ip") ?? "unknown";
    if (!(await env.ROOMS_RL.limit({ key })).success) return json({ error: "rate_limited" }, 429);
  }
  const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const token = await verifyToken(bearer, env);
  if (!token) return json({ error: "unauthorized" }, 401);
  const body = await request.json<{ org?: unknown; kind?: unknown }>().catch(() => null);
  const org = body?.org;
  if (typeof org !== "string" || !/^org_\w+$/.test(org)) return json({ error: "bad_org" }, 400);
  const kind = body?.kind ?? "project";
  if (kind !== "project" && kind !== "control") return json({ error: "bad_kind" }, 400);
  // Any member of the org may create a room in it, and becomes its host.
  let person;
  try {
    person = await membership(env, org, token.user);
  } catch (e) {
    if (e instanceof ClerkUnavailable) return json({ error: "identity_unavailable" }, 503);
    throw e;
  }
  if (!person) return json({ error: "not_member" }, 403);
  const room = randomHex(16);
  const created = await env.ROOMS.get(env.ROOMS.idFromName(room)).init(org, token.user, person, kind, room);
  if (!created) return json({ error: "conflict" }, 409);
  return json({ room, org, kind }, 201);
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);

    if (pathname === "/api/rooms") {
      return request.method === "POST" ? createRoom(request, env) : json({ error: "method_not_allowed" }, 405);
    }

    // Every other room route belongs to that room's Durable Object, which checks its own tokens.
    const m = pathname.match(/^\/api\/rooms\/([0-9a-f]{32})(\/.*)$/);
    if (m) {
      const url = new URL(request.url);
      url.pathname = m[2];
      return env.ROOMS.get(env.ROOMS.idFromName(m[1])).fetch(new Request(url, request));
    }

    if (/^\/join\/[0-9a-f]{32}\/?$/.test(pathname) && request.method === "GET") return joinResponse();

    return json({ error: "not_found" }, 404);
  },
} satisfies ExportedHandler<Env>;
