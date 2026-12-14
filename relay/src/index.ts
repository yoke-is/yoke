import { authLogo, signInPage, type SignInEnv } from "./sign-in";
import { CreditAccount, credits, type CreditEnv } from "./credits";
import { memory, type SparkleEnv } from "./sparkle";
import { joinResponse } from "./join";
import { Directory, Mailbox, mail, type MailEnv } from "./mail";
import { ClerkUnavailable, membership, verifyToken, type ClerkEnv } from "./clerk";
import { Room, randomHex } from "./room";

export { Room, CreditAccount, Directory, Mailbox };

interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env extends ClerkEnv, SignInEnv, SparkleEnv, CreditEnv, MailEnv {
  ROOMS: DurableObjectNamespace<Room>;
  ROOMS_RL?: RateLimiter;
  AUTH_TIMEOUT_MS?: string;
}

/** The room protocol: the HTTP routes, socket frames and close codes in README.md. 2 is Clerk
 * sign-in; 1 took a host token, and apps that speak only 1 must not offer rooms here. */
const PROTOCOL = 2;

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
  const body = await request.json<{ org?: unknown; kind?: unknown; guest_scope?: unknown }>().catch(() => null);
  const org = body?.org;
  if (typeof org !== "string" || !/^org_\w+$/.test(org)) return json({ error: "bad_org" }, 400);
  const kind = body?.kind ?? "project";
  if (kind !== "project" && kind !== "control") return json({ error: "bad_kind" }, 400);
  const guestScope = body?.guest_scope;
  if (guestScope !== undefined && (guestScope !== "project" || kind !== "project")) return json({ error: "bad_guest_scope" }, 400);
  // Self-service identities share a per-user budget across project and control creation.
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `rooms:${token.user}` })).success)
    return json({ error: "rate_limited" }, 429);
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
  const created = await env.ROOMS.get(env.ROOMS.idFromName(room)).init(org, token.user, person, kind, room, guestScope === "project");
  if (!created) return json({ error: "conflict" }, 409);
  return json({ room, org, kind, ...(guestScope === "project" ? { guest_scope: "project" } : {}) }, 201);
}

/** The name of an org the caller belongs to: Clerk's token names it only when two or more orgs were granted. */
async function orgName(request: Request, env: Env, org: string): Promise<Response> {
  const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const token = await verifyToken(bearer, env);
  if (!token) return json({ error: "unauthorized" }, 401);
  // Per person, so people sharing an address don't use up each other's lookups.
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `org:${token.user}` })).success) return json({ error: "rate_limited" }, 429);
  let person;
  try {
    person = await membership(env, org, token.user);
  } catch (e) {
    if (e instanceof ClerkUnavailable) return json({ error: "identity_unavailable" }, 503);
    throw e;
  }
  if (!person) return json({ error: "not_member" }, 403);
  return json({ org, name: person.org_name ?? null });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/sign-in" || pathname === "/sign-up") return request.method === "GET" ? signInPage(env) : json({ error: "method_not_allowed" }, 405);
    if (pathname === "/auth-logo.svg") return request.method === "GET" ? authLogo() : json({ error: "method_not_allowed" }, 405);

    // The app shows room controls only when this names a protocol it speaks.
    if (pathname === "/api/health") {
      return request.method === "GET" ? json({ service: "yoke-relay", protocol: PROTOCOL }) : json({ error: "method_not_allowed" }, 405);
    }

    if (pathname === "/api/rooms") {
      return request.method === "POST" ? createRoom(request, env) : json({ error: "method_not_allowed" }, 405);
    }

    const o = pathname.match(/^\/api\/orgs\/(org_\w+)$/);
    if (o) return request.method === "GET" ? orgName(request, env, o[1]) : json({ error: "method_not_allowed" }, 405);

    if (pathname === "/api/credits") return credits(request, env);

    if (pathname.startsWith("/api/mail/")) return mail(request, env, pathname.slice("/api/mail".length));

    if (pathname.startsWith("/api/memory/")) return memory(request, env, pathname.slice("/api/memory".length));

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
