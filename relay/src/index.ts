import { appleAppSiteAssociation, iphoneCallbackPage } from "./iphone";
import type { PushEnv } from "./push";
import { authLogo, connectGithubPage, signInPage, signedInPage, type SignInEnv } from "./sign-in";
import { link } from "./link";
import { linkTransfer } from "./linkTransfer";
import { stripeCredits, type StripeCreditEnv } from "./stripeCredits";
import { CreditAccount, credits, type CreditEnv } from "./credits";
import { memory, type SparkleEnv } from "./sparkle";
import { speech, type SpeechEnv } from "./speech";
import { browserAccess } from "./browser";
import { accountProjects, deleteAccount } from "./account";
import { ownProfile } from "./profile";
import { joinResponse, webAppForRelay } from "./join";
import { inviteRoom } from "../../src/invitePath";
import { sharedItemPage, sharedItemSignIn, sharedVideoPage } from "./sharedItemPage";
import { messageLinkPage } from "./messageLinkPage";
import { Directory, Mailbox, mail, type MailEnv } from "./mail";
import { deploys, type DeployEnv } from "./deploy";
import { previewAccess, previewData, previewLogin } from "./deployAccess";
import { verifyHostingCheck } from "./hostingCheck";
import { DeployMeter, type MeterEnv } from "./deployMeter";
import { ClerkUnavailable, OrgRefused, membership, ownOrg, verifyToken, type ClerkEnv } from "./clerk";
import { Room, randomHex, type SharePreview } from "./room";
import { ROOM_QUOTA, ROOM_QUOTA_MESSAGE } from "./quota";
import { jsonWithin } from "./body";
import { senderAddress } from "./senderAddress";
import { myProjects } from "./projects";
import { NodeHub, nodes, type NodeEnv } from "./nodes";
import { NodeData } from "./nodeData";
import { Identity } from "./identity";
import { HourCounts, countRequest, type HourEnv } from "./hourCounts";

// Identity is an RPC entrypoint for yoke.is's site Worker (a service binding), not a route.
export { Room, CreditAccount, Directory, Mailbox, DeployMeter, NodeHub, NodeData, HourCounts, Identity };

interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env extends StripeCreditEnv, ClerkEnv, SignInEnv, Pick<PushEnv, "APNS_TEAM_ID" | "APNS_TOPIC">, SparkleEnv, CreditEnv, MailEnv, DeployEnv, MeterEnv, SpeechEnv, NodeEnv, HourEnv {
  ROOMS: DurableObjectNamespace<Room>;
  NODES: DurableObjectNamespace<NodeHub>;
  NODE_DATA: DurableObjectNamespace<NodeData>;
  ROOMS_RL?: RateLimiter;
  /** Writes to a hand-over transfer: a large project takes more a minute than ROOMS_RL allows. */
  LINK_RL?: RateLimiter;
  AUTH_TIMEOUT_MS?: string;
  WEB_JOIN_RELAY?: string;
  WEB_STAGING_INVITES?: string;
  /** Video links' sealed chunks. Unset, the relay takes and serves none. */
  VIDEOS?: R2Bucket;
  /** The git commit this Worker was deployed from, set by `npm run deploy:*` with `--var`. */
  BUILD_COMMIT?: string;
}

/** The room protocol: the HTTP routes, socket frames and close codes in README.md. 2 is Clerk
 * sign-in; 1 took a host token, and apps that speak only 1 must not offer rooms here. */
const PROTOCOL = 2;

// Where a sign-in or sign-up with nothing to resume ends: from yoke.is, the web app. Any other host
// keeps signInPage's default.
const SIGN_IN_HOME = new Map([["https://yoke.is", "https://app.yoke.is/"]]);

const json = (data: unknown, status = 200) =>
  new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

async function createRoom(request: Request, env: Env): Promise<Response> {
  if (env.ROOMS_RL) {
    const key = senderAddress(request);
    if (!(await env.ROOMS_RL.limit({ key })).success) return json({ error: "rate_limited" }, 429);
  }
  const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const token = await verifyToken(bearer, env);
  if (!token) return json({ error: "unauthorized" }, 401);
  const readBody = await jsonWithin<{ org?: unknown; kind?: unknown; guest_scope?: unknown }>(request);
  if (readBody instanceof Response) return readBody;
  const body = readBody.body;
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
    person = await membership(env, org, token.user, token.issuer);
  } catch (e) {
    if (e instanceof ClerkUnavailable) return json({ error: "identity_unavailable" }, 503);
    throw e;
  }
  if (!person) return json({ error: "not_member" }, 403);
  const room = randomHex(16);
  const directory = env.DIRECTORY.get(env.DIRECTORY.idFromName(token.user));
  if (!(await directory.claimRoom(room, org, kind, ROOM_QUOTA))) return json({ error: "room_quota", message: ROOM_QUOTA_MESSAGE }, 403);
  let created = false;
  try {
    created = await env.ROOMS.get(env.ROOMS.idFromName(room)).init(org, token.user, person, kind, room, guestScope === "project");
  } finally {
    // A room that wasn't made must not hold one of the person's slots.
    if (!created) await directory.releaseRoom(room);
  }
  if (!created) return json({ error: "conflict" }, 409);
  return json({ room, org, kind, ...(guestScope === "project" ? { guest_scope: "project" } : {}) }, 201);
}

/** The rooms the caller created and hasn't deleted, with the quota their project rooms count against.
 *  Each project room says itself whether its project is kept on the server. */
async function listRooms(request: Request, env: Env): Promise<Response> {
  const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const token = await verifyToken(bearer, env);
  if (!token) return json({ error: "unauthorized" }, 401);
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `rooms:${token.user}` })).success) return json({ error: "rate_limited" }, 429);
  const rooms = await env.DIRECTORY.get(env.DIRECTORY.idFromName(token.user)).rooms();
  const listed = await Promise.all(rooms.map(async (r) => {
    if (r.kind !== "project") return r;
    try {
      return { ...r, ...(await env.ROOMS.get(env.ROOMS.idFromName(r.room)).keptOnServer(token.user)) };
    } catch (e) {
      // It lists without that, and its delete still refuses.
      console.error("asking a room whether it keeps its project failed:", e);
      return r;
    }
  }));
  return json({ rooms: listed, quota: ROOM_QUOTA });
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
    person = await membership(env, org, token.user, token.issuer);
  } catch (e) {
    if (e instanceof ClerkUnavailable) return json({ error: "identity_unavailable" }, 503);
    throw e;
  }
  if (!person) return json({ error: "not_member" }, 403);
  return json({ org, name: person.org_name ?? null });
}

/** The caller's own org (they are its admin), made now if they own none: sharing never waits on someone else's team. */
async function ownOrgFor(request: Request, env: Env): Promise<Response> {
  const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  const token = await verifyToken(bearer, env);
  if (!token) return json({ error: "unauthorized" }, 401);
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key: `own-org:${token.user}` })).success) return json({ error: "rate_limited" }, 429);
  try {
    const org = await ownOrg(env, token.user, token.issuer);
    return json({ org: org.id, name: org.name });
  } catch (e) {
    if (e instanceof OrgRefused) return json({ error: "org_refused" }, 403);
    if (e instanceof ClerkUnavailable) return json({ error: "identity_unavailable" }, 503);
    throw e;
  }
}

/** `request` answered by room `id`'s Durable Object. One that fails inside answers
 * `room_unavailable` (in the body and an `x-yoke-error` header), so a client can name the cause;
 * the error itself stays in the Worker's log. */
async function toRoom(env: Env, id: string, request: Request): Promise<Response> {
  // Its own id, which a room made by an early relay never kept.
  const named = new Request(request);
  named.headers.set("x-yoke-room", id);
  try {
    return await env.ROOMS.get(env.ROOMS.idFromName(id)).fetch(named);
  } catch (e) {
    console.error("room failed:", e);
    // The code in a header too: a websocket client reads the headers, and may stop before the body.
    const res = json({ error: "room_unavailable" }, 503);
    res.headers.set("x-yoke-error", "room_unavailable");
    return res;
  }
}

/** The card preview the host turned on for link `id` in `room`, if any. Without one, or when the
 *  room can't answer, the page draws the card that says the item is sealed. */
async function sharePreview(env: Env, room: string, id: string): Promise<SharePreview | null> {
  try {
    return await env.ROOMS.get(env.ROOMS.idFromName(room)).itemSharePreview(id);
  } catch (e) {
    console.error("share preview failed:", e);
    return null;
  }
}

const handler = {
  async fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    const { origin, pathname, search } = new URL(request.url);
    const sharedItem = pathname.match(/^\/s\/([0-9a-f]{32})\/([0-9a-f]{32})\/?$/);
    if (sharedItem && request.method === "GET") {
      return sharedItemPage(sharedItem[1], sharedItem[2], webAppForRelay(env.WEB_JOIN_RELAY), await sharePreview(env, sharedItem[1], sharedItem[2]));
    }
    // Under /s/, which yoke.is already sends here.
    const sharedVideo = pathname.match(/^\/s\/v\/([0-9a-f]{32})\/([0-9a-f]{32})\/?$/);
    if (sharedVideo && request.method === "GET") return sharedVideoPage(sharedVideo[1], sharedVideo[2]);
    if (pathname.startsWith("/m/") && request.method === "GET") return messageLinkPage(pathname.slice(3), request.headers.get("user-agent"));
    const sharedSignIn = pathname.match(/^\/s\/auth\/([0-9a-f]{32})(\/token)?$/);
    if (sharedSignIn && request.method === "GET") return sharedItemSignIn(env, sharedSignIn[1], !!sharedSignIn[2], webAppForRelay(env.WEB_JOIN_RELAY));
    const login = pathname.match(/^\/preview(-open)?\/(ydp-[0-9a-f]{20})$/);
    if (login) return request.method === "GET" ? previewLogin(env, login[2], !!login[1]) : json({ error: "method_not_allowed" }, 405);
    const preview = pathname.match(/^\/api\/preview-(access|grants)\/(ydp-[0-9a-f]{20})$/);
    if (preview) {
      if (preview[1] === "access" && new URL(request.url).hostname !== "relay.internal" && !await verifyHostingCheck(request, env.DEPLOY_HOSTING_CHECK_KEY)) return json({ error: "not_found" }, 404);
      return previewAccess(request, env, preview[2], preview[1] === "grants");
    }
    const appData = pathname.match(/^\/api\/preview-data\/(ydp-[0-9a-f]{20})(?:\/([^/]+))?$/);
    if (appData) return previewData(request, env, appData[1], appData[2]);
    if (pathname === "/sign-in" || pathname === "/sign-up") return request.method === "GET" ? signInPage(env, { search, home: SIGN_IN_HOME.get(origin), webHome: SIGN_IN_HOME.has(origin) }) : json({ error: "method_not_allowed" }, 405);
    if (pathname === "/sign-in/verify-email") return request.method === "GET" ? signInPage(env, { verify: true }) : json({ error: "method_not_allowed" }, 405);
    if (pathname === "/sign-in/connect-github") return request.method === "GET" ? connectGithubPage(env, origin, search) : json({ error: "method_not_allowed" }, 405);
    if (pathname === "/signed-in") return request.method === "GET" ? signedInPage() : json({ error: "method_not_allowed" }, 405);
    if (pathname === "/signed-in/iphone") return request.method === "GET" ? iphoneCallbackPage() : json({ error: "method_not_allowed" }, 405);
    if (pathname === "/.well-known/apple-app-site-association") return request.method === "GET" ? appleAppSiteAssociation(env) : json({ error: "method_not_allowed" }, 405);
    if (pathname === "/auth-logo.svg") return request.method === "GET" ? authLogo() : json({ error: "method_not_allowed" }, 405);

    // The app shows room controls only when this names a protocol it speaks. `commit` answers
    // 'does this deploy have PR #N?' in one request; null when it was deployed without the script.
    if (pathname === "/api/health") {
      return request.method === "GET" ? json({ service: "yoke-relay", protocol: PROTOCOL, commit: env.BUILD_COMMIT || null }) : json({ error: "method_not_allowed" }, 405);
    }

    if (pathname === "/api/rooms") {
      if (request.method === "POST") return createRoom(request, env);
      return request.method === "GET" ? listRooms(request, env) : json({ error: "method_not_allowed" }, 405);
    }

    // Deleting the room itself; the room checks that the caller is its host.
    const d = pathname.match(/^\/api\/rooms\/([0-9a-f]{32})$/);
    if (d) {
      if (request.method !== "DELETE") return json({ error: "method_not_allowed" }, 405);
      const url = new URL(request.url);
      url.pathname = "/";
      return toRoom(env, d[1], new Request(url, request));
    }

    if (pathname === "/api/orgs/own") return request.method === "POST" ? ownOrgFor(request, env) : json({ error: "method_not_allowed" }, 405);

    const o = pathname.match(/^\/api\/orgs\/(org_\w+)$/);
    if (o) return request.method === "GET" ? orgName(request, env, o[1]) : json({ error: "method_not_allowed" }, 405);

    if (pathname.startsWith("/api/credits/") || pathname === "/api/stripe/webhook" || pathname === "/api/credits" && env.STRIPE_TEST_CREDITS) return stripeCredits(request, env);

    if (pathname === "/api/credits") return credits(request, env);

    if (pathname === "/api/account" && request.method === "DELETE") return deleteAccount(request, env);
    if (pathname === "/api/account/projects") return accountProjects(request, env);
    if (pathname === "/api/account" || pathname === "/api/account/photo") return ownProfile(request, env);

    if (pathname === "/api/link") return link(request, env);
    if (pathname.startsWith("/api/link/transfer/")) return linkTransfer(request, env);

    if (pathname === "/api/nodes" || pathname.startsWith("/api/nodes/")) return nodes(request, env, pathname.slice("/api/nodes".length));

    if (pathname.startsWith("/api/mail/")) return mail(request, env, pathname.slice("/api/mail".length));

    if (pathname.startsWith("/api/memory/")) return memory(request, env, pathname.slice("/api/memory".length));

    if (pathname === "/api/speech" || pathname.startsWith("/api/speech/")) return speech(request, env, pathname.slice("/api/speech".length));

    if (pathname === "/api/deploys" || pathname.startsWith("/api/deploys/")) return deploys(request, env, pathname.slice("/api/deploys".length), ctx);

    if (pathname === "/api/projects") return request.method === "GET" ? myProjects(request, env) : json({ error: "method_not_allowed" }, 405);

    // A project's log is kept by its room, which knows who is let in.
    const project = pathname.match(/^\/api\/projects\/([0-9a-f]{32})(\/.*)$/);
    if (project) {
      const url = new URL(request.url);
      url.pathname = `/project${project[2]}`;
      return toRoom(env, project[1], new Request(url, request));
    }

    // Every other room route belongs to that room's Durable Object, which checks its own tokens.
    const m = pathname.match(/^\/api\/rooms\/([0-9a-f]{32})(\/.*)$/);
    if (m) {
      // Every reader comment request can ask Clerk, before the per-person submission quota applies.
      if (env.ROOMS_RL && ["GET", "POST", "DELETE"].includes(request.method) && /^\/shares\/[0-9a-f]{32}\/comments(?:\/[A-Za-z0-9_-]{16,32})?$/.test(m[2])) {
        const key = `page-comment:${request.method}:${senderAddress(request)}`;
        if (!(await env.ROOMS_RL.limit({ key })).success) return json({ error: "rate_limited" }, 429);
      }
      // Asking to join needs no invite, so each address gets a budget of asks across every room.
      if (env.ROOMS_RL && request.method === "POST" && /^\/shares\/[0-9a-f]{32}\/join$/.test(m[2])) {
        const key = `join:${senderAddress(request)}`;
        if (!(await env.ROOMS_RL.limit({ key })).success) return json({ error: "rate_limited" }, 429);
      }
      // Each new video link can bring hundreds of writes to the bucket.
      if (env.ROOMS_RL && request.method === "POST" && /^\/videos\/[0-9a-f]{32}$/.test(m[2])) {
        const key = `video:${senderAddress(request)}`;
        if (!(await env.ROOMS_RL.limit({ key })).success) return json({ error: "rate_limited" }, 429);
      }
      // Each one asks Clerk, so each address gets a budget of them too.
      if (env.ROOMS_RL && request.method === "POST" && m[2] === "/profile-changed") {
        const key = `profile-changed:${senderAddress(request)}`;
        if (!(await env.ROOMS_RL.limit({ key })).success) return json({ error: "rate_limited" }, 429);
      }
      const url = new URL(request.url);
      url.pathname = m[2];
      return toRoom(env, m[1], new Request(url, request));
    }

    if (request.method === "GET" && /^[0-9a-f]{32}$/.test(inviteRoom(pathname) ?? "")) {
      const stagingInvites = origin === "https://yoke.is" && env.WEB_STAGING_INVITES === "true";
      return joinResponse(env.WEB_JOIN_RELAY || (stagingInvites ? "https://relay-staging.yoke.is" : undefined));
    }

    return json({ error: "not_found" }, 404);
  },
} satisfies ExportedHandler<Env>;

export default {
  fetch(request: Request, env: Env, ctx?: ExecutionContext): Promise<Response> {
    return countRequest(request, browserAccess(request, () => handler.fetch(request, env, ctx)), env, ctx);
  },
} satisfies ExportedHandler<Env>;
