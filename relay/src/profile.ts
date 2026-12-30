import { ringChoice } from "../../src/ringChoice";
import { photoOf, ringOf, secretFor, verifyPreviewSession, verifyToken, type Verified } from "./clerk";
import type { Env } from "./index";
import { personName } from "./text";

/** The longest name the app shows (`NAME_MAX` in src-tauri/src/chat.rs). */
const NAME_MAX = 40;
/** Control, bidi and other characters that draw nothing, which could hide or reorder a name where
 *  others read it. The joiners and variation selectors stay: some scripts and emoji are written
 *  with them, but each word of a name needs something to see. */
const INVISIBLE = /(?![\u200c\u200d\u180b-\u180d\u180f\ufe00-\ufe0f\u{e0100}-\u{e01ef}])[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}\u2800]/u;
const VISIBLE = /[\p{L}\p{N}\p{P}\p{S}]/u;
/** Room for the longest name however it is written in JSON. */
const NAME_MAX_BYTES = 1024;
/** The app sends a small square JPEG, far under this. */
const PHOTO_MAX_BYTES = 1024 * 1024;

interface Profile {
  /** Empty when the person never set one. */
  name: string;
  photo: string | null;
  /** The colour they chose, or null. */
  ring: string | null;
  /** Others see them as someone with no name, so the app should ask them for one. */
  needs_name?: true;
}

const answer = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", "cache-control": "no-store" } });
const refuse = (error: string, status: number) => answer({ error }, status);

/** The request's body, or null once it passes `max` bytes: whatever length it states, the rest is
 *  never taken in, so no body can fill the Worker's memory. */
async function bodyWithin(max: number, request: Request): Promise<Uint8Array | null> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of request.body ?? []) {
    size += part.length;
    if (size > max) return null;
    parts.push(part);
  }
  return new Uint8Array(await new Blob(parts).arrayBuffer());
}

/**
 * The signed-in person's own name, photo and colour: `GET` and `PATCH /api/account`, `PUT` and `DELETE
 * /api/account/photo`. Clerk keeps them and the relay doesn't; it is asked because changing
 * them takes Clerk's secret key, which an app never holds.
 */
export async function ownProfile(request: Request, env: Env): Promise<Response> {
  const { method } = request;
  const url = new URL(request.url);
  const photo = url.pathname === "/api/account/photo";
  if (!(photo ? ["PUT", "DELETE"] : ["GET", "PATCH"]).includes(method)) return refuse("method_not_allowed", 405);
  const bearer = request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1];
  // The subject is always the verified token's, never an id the app supplies.
  // The shared item page adds a missing name with the reader's browser session, pinned to this
  // relay's sign-in origin as on its other requests. Nothing else here takes one.
  const origin = env.DEPLOY_LOGIN_ORIGIN;
  const session = method === "PATCH" && origin && url.origin === origin ? await verifyPreviewSession(bearer, env, origin) : null;
  const person = session ?? await verifyToken(bearer, env);
  if (!person) return refuse("unauthorized", 401);
  const key = `${method === "GET" ? "profile" : "edit-profile"}:${person.user}`;
  if (env.ROOMS_RL && !(await env.ROOMS_RL.limit({ key })).success) return refuse("rate_limited", 429);

  let kept: Profile | Response;
  if (method === "PATCH") {
    const body = await bodyWithin(NAME_MAX_BYTES, request);
    const sent = body && (await new Response(body).json<{ name?: unknown; ring?: unknown } | null>().catch(() => null));
    if (sent && typeof sent === "object" && "ring" in sent) {
      // The shared item page asks for a name alone.
      if (session) return refuse("unauthorized", 401);
      // Null goes back to the colour they started with.
      const ring = ringChoice(sent.ring);
      if ("name" in sent || (sent.ring !== null && !ring)) return refuse("bad_ring", 400);
      const kept = await ask(env, person, "/metadata", { method, body: JSON.stringify({ public_metadata: { ring } }) }, "ring_refused");
      return kept instanceof Response ? kept : answer(kept);
    }
    const name = typeof sent?.name === "string" ? sent.name.trim().replace(/\s+/g, " ") : "";
    const words = name.split(" ");
    if (!words.every((w) => VISIBLE.test(w)) || [...name].length > NAME_MAX || INVISIBLE.test(name) || !personName(name)) return refuse("bad_name", 400);
    // Clerk has two fields where the app has one; `ask` joins them back with the space.
    const [first_name, ...rest] = words;
    kept = await ask(env, person, "", { method, body: JSON.stringify({ first_name, last_name: rest.join(" ") || null }) }, "name_refused");
  } else if (method === "PUT") {
    const bytes = await bodyWithin(PHOTO_MAX_BYTES, request);
    if (!bytes) return refuse("photo_too_large", 413);
    if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) return refuse("bad_photo", 415);
    const form = new FormData();
    form.append("file", new Blob([bytes], { type: "image/jpeg" }), "photo.jpg");
    kept = await ask(env, person, "/profile_image", { method: "POST", body: form }, "photo_refused");
  } else {
    kept = await ask(env, person, photo ? "/profile_image" : "", { method });
  }
  return kept instanceof Response ? kept : answer(kept);
}

/** Has Clerk read or change `person`, and gives the name, photo and colour it then holds. `refused` is the
 *  answer when Clerk turns down the value itself, which asking again won't change. */
async function ask(env: Env, person: Verified, path: string, init: RequestInit, refused?: string): Promise<Profile | Response> {
  const unavailable = refuse("identity_unavailable", 503);
  let url: URL;
  try {
    url = new URL(`/v1/users/${encodeURIComponent(person.user)}${path}`, env.CLERK_API_URL ?? "https://api.clerk.com");
  } catch {
    return unavailable;
  }
  // The person's own instance: during a move between two, the one their token came from.
  const key = secretFor(env, person.issuer);
  if (!key || url.protocol !== "https:" || url.username || url.password) return unavailable;
  const headers = { authorization: `Bearer ${key}`, ...(typeof init.body === "string" && { "content-type": "application/json" }) };
  // Neither an upstream body nor an exception may reach the app: either could carry a secret. A
  // redirect isn't followed, so the key goes nowhere else.
  const res = await fetch(url, { ...init, headers, redirect: "manual", signal: AbortSignal.timeout(15_000) }).catch(() => null);
  if (res && refused && [400, 413, 422].includes(res.status)) return refuse(refused, 422);
  const held = res?.ok ? await res.json<Record<string, unknown> | null>().catch(() => null) : null;
  if (held?.id !== person.user) return unavailable;
  const name = [held.first_name, held.last_name].filter(Boolean).join(" ");
  const shown = personName(name) || personName(typeof held.username === "string" ? held.username : "");
  return { name, photo: photoOf(held), ring: ringOf(held), ...(!shown && { needs_name: true as const }) };
}
