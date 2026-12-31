import { env } from "cloudflare:test";
import { importPKCS8, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";

const secret = "sk_test_fake_clerk_secret";
const PHOTO = "https://img.clerk.com/ada";
const ME = "https://api.clerk.test/v1/users/user_me";
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);

let settings: Env;
let bearer: string;
/** What Clerk holds for the signed-in person. */
let me: Record<string, unknown>;
/** How Clerk answers instead of doing what it was asked. */
let clerk: "works" | "down" | "garbled" | "redirects" | "someone else" | "keeps the old name" | "keeps the first name only" | number;
const seen: { method: string; url: string; authorization: string | null; json?: unknown; file?: { type: string; bytes: number[] } }[] = [];

/** The same person's sign-in, from the Clerk instance and app named. */
const signedIn = async (issuer: string, client: string) =>
  new SignJWT({ client_id: client })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
    .setSubject("user_me").setIssuer(issuer).setExpirationTime("1h")
    .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));

beforeEach(async () => {
  settings = { ...env, CLERK_SECRET_KEY: secret, CLERK_API_URL: "https://api.clerk.test", ROOMS_RL: { limit: async () => ({ success: true }) } } as Env;
  me = {
    id: "user_me", first_name: "Ada", last_name: "Lovelace", has_image: true, image_url: PHOTO,
    email_addresses: [{ id: "idn_1", email_address: "ada@example.com" }], private_metadata: { note: secret },
  };
  clerk = "works";
  seen.length = 0;
  bearer = await signedIn(env.CLERK_ISSUER, env.CLERK_AUDIENCE);
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    // Built for real, so an option the Workers runtime refuses fails here as it would when deployed.
    const request = new Request(input as RequestInfo, init);
    const { method, url } = request;
    // Followed, a redirect could carry the secret key to another host.
    expect(request.redirect).toBe("manual");
    const call: (typeof seen)[number] = { method, url, authorization: request.headers.get("authorization") };
    if (method === "PATCH") call.json = await request.json();
    if (method === "POST") {
      const file = (await request.formData()).get("file") as unknown as File;
      call.file = { type: file.type, bytes: [...new Uint8Array(await file.arrayBuffer())] };
    }
    seen.push(call);
    // Anything Clerk says beside a person's own fields carries the secret, so a leak shows up in our answer.
    if (clerk === "down") throw new TypeError(`network down ${secret}`);
    if (clerk === "garbled") return new Response(`<html>${secret}</html>`);
    if (clerk === "redirects") return new Response(null, { status: 302, headers: { location: `https://elsewhere.test/?${secret}` } });
    if (typeof clerk === "number") return Response.json({ errors: [{ message: secret }] }, { status: clerk });
    if (clerk === "someone else") return Response.json({ ...me, id: "user_victim" });
    // The metadata route merges: what it isn't sent stays.
    if (method === "PATCH" && url === `${ME}/metadata`) me.public_metadata = { ...(me.public_metadata as object), ...(call.json as { public_metadata: object }).public_metadata };
    else if (method === "PATCH" && clerk !== "keeps the old name") Object.assign(me, call.json, clerk === "keeps the first name only" && { last_name: null });
    if (method === "POST") Object.assign(me, { has_image: true, image_url: "https://img.clerk.com/new" });
    // Clerk still answers with an address then: the picture it draws itself.
    if (method === "DELETE") Object.assign(me, { has_image: false, image_url: "https://img.clerk.com/drawn" });
    return Response.json(me);
  });
});
afterEach(() => vi.restoreAllMocks());

function call(method: string, path = "/api/account", body?: BodyInit, headers: Record<string, string> = {}, auth = bearer) {
  // The query names someone else: every route must ignore it and act on the token's subject.
  return worker.fetch(new Request(`https://relay.test${path}?user=user_victim`, { method, body, headers: { authorization: `Bearer ${auth}`, ...headers } }), settings);
}
const rename = (name: unknown) => call("PATCH", "/api/account", JSON.stringify({ name }), { "content-type": "application/json" });
const recolour = (ring: unknown, more = {}) => call("PATCH", "/api/account", JSON.stringify({ ring, ...more }));
const upload = (bytes: Uint8Array = JPEG) => call("PUT", "/api/account/photo", bytes, { "content-type": "image/jpeg" });
const unphoto = () => call("DELETE", "/api/account/photo");

describe("GET /api/account", () => {
  it("gives the token's own person their name and photo, and nothing else Clerk holds", async () => {
    const r = await call("GET");
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(await r.json()).toEqual({ name: "Ada Lovelace", photo: PHOTO, ring: null });
    expect(seen).toEqual([{ method: "GET", url: ME, authorization: `Bearer ${secret}` }]);
  });

  it("answers the web app's page, signed in with the web app's own client, and no other page", async () => {
    settings.CLERK_WEB_AUDIENCE = "web-test";
    me.public_metadata = { ring: "#7c3aed" };
    const web = await signedIn(env.CLERK_ISSUER, "web-test");
    const from = (origin: string) => call("GET", "/api/account", undefined, { origin }, web);
    const r = await from("https://app.yoke.is");
    expect(r.status).toBe(200);
    expect(r.headers.get("access-control-allow-origin")).toBe("https://app.yoke.is");
    expect(await r.json()).toEqual({ name: "Ada Lovelace", photo: PHOTO, ring: "#7c3aed" });
    expect((await from("https://evil.example")).headers.get("access-control-allow-origin")).toBeNull();
  });

  it("has no photo when Clerk only drew one itself, or when the address isn't on Clerk's image host", async () => {
    me.has_image = false;
    expect(await (await call("GET")).json()).toEqual({ name: "Ada Lovelace", photo: null, ring: null });
    me.has_image = true;
    for (const url of ["http://img.clerk.com/x", "https://img.clerk.com.evil.example/x", "https://img.clerk.com@evil.example/x", "javascript:alert(1)", "", null, 7]) {
      me.image_url = url;
      expect(await (await call("GET")).json(), String(url)).toEqual({ name: "Ada Lovelace", photo: null, ring: null });
    }
  });

  it("says the name is empty when the person never set one, rather than passing off their email as it", async () => {
    Object.assign(me, { first_name: null, last_name: null });
    expect(await (await call("GET")).json()).toEqual({ name: "", photo: PHOTO, ring: null, needs_name: true });
  });
});

describe("PATCH /api/account with a colour", () => {
  it("keeps it in the person's public metadata, beside what is there, and null takes it away", async () => {
    me.public_metadata = { plan: "team" };
    expect(await (await recolour("#7C3AED")).json()).toEqual({ name: "Ada Lovelace", photo: PHOTO, ring: "#7c3aed" });
    expect(seen).toEqual([{ method: "PATCH", url: `${ME}/metadata`, authorization: `Bearer ${secret}`, json: { public_metadata: { ring: "#7c3aed" } } }]);
    expect(me.public_metadata).toEqual({ plan: "team", ring: "#7c3aed" });
    expect(await (await call("GET")).json()).toMatchObject({ ring: "#7c3aed" });
    expect(await (await recolour(null)).json()).toMatchObject({ ring: null });
    expect(me.public_metadata).toEqual({ plan: "team", ring: null });
  });

  it("refuses green, a pale one, anything that isn't a colour, and a name beside it, without asking Clerk", async () => {
    for (const ring of ["#2a8f52", "#ffff00", "red", "#7c3aed;background:url(//x)", "", 7, ["#7c3aed"]]) {
      const r = await recolour(ring);
      expect([r.status, await r.text()], JSON.stringify(ring)).toEqual([400, '{"error":"bad_ring"}']);
    }
    expect((await recolour("#7c3aed", { name: "Ada" })).status).toBe(400);
    for (const body of ['5', 'true', '"ring"', '["ring"]']) expect((await call("PATCH", "/api/account", body)).status, body).toBe(400);
    expect(seen).toEqual([]);
  });

  it("never passes on one Clerk holds that nobody could have chosen", async () => {
    for (const ring of ["#2a8f52", "red;}", { a: 1 }]) {
      me.public_metadata = { ring };
      expect(await (await call("GET")).json()).toMatchObject({ ring: null });
    }
  });
});

it("says the app should ask for a name only when others see none", async () => {
  const needs = async (held: object) => {
    Object.assign(me, { first_name: null, last_name: null, username: null }, held);
    return ((await (await call("GET")).json()) as { needs_name?: true }).needs_name ?? false;
  };
  expect(await needs({ username: "ada" })).toBe(false);
  expect(await needs({ last_name: "Sato" })).toBe(false);
  expect(await needs({ first_name: "\u3164" })).toBe(true);
  expect(await needs({ first_name: "ada@example.com" })).toBe(true);
});

describe("PATCH /api/account", () => {
  it.each([
    ["DROdio", "DROdio", null],
    ["Ada King", "Ada", "King"],
    ["  Ludwig   van Beethoven ", "Ludwig", "van Beethoven"],
    ["李小龍", "李小龍", null],
    ["😀".repeat(40), "😀".repeat(40), null],
  ])("saves %j in Clerk's name fields and answers with what Clerk kept", async (name, first_name, last_name) => {
    const r = await rename(name);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ name: [first_name, last_name].filter(Boolean).join(" "), photo: PHOTO, ring: null });
    expect(seen).toEqual([{ method: "PATCH", url: ME, authorization: `Bearer ${secret}`, json: { first_name, last_name } }]);
  });

  it("takes the shared item page's browser session for a name alone, only on this relay's own sign-in origin", async () => {
    const session = async (azp: string) => new SignJWT({ azp, sid: "sess_1" })
      .setProtectedHeader({ alg: "RS256", typ: "JWT" })
      .setSubject("user_me").setIssuer(env.CLERK_ISSUER).setExpirationTime("1m")
      .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
    const here = await session("https://relay.test");
    const as = (auth: string, method = "PATCH", path = "/api/account") =>
      call(method, path, method === "PATCH" ? '{"name":"Nora Quill"}' : method === "PUT" ? JPEG : undefined, {}, auth);
    // A relay with no sign-in origin, or another one, takes none.
    expect((await as(here)).status).toBe(401);
    settings = { ...settings, DEPLOY_LOGIN_ORIGIN: "https://elsewhere.test" };
    expect((await as(await session("https://elsewhere.test"))).status).toBe(401);
    settings = { ...settings, DEPLOY_LOGIN_ORIGIN: "https://relay.test" };
    expect((await as(await session("https://elsewhere.test"))).status).toBe(401);
    for (const [method, path] of [["GET", "/api/account"], ["DELETE", "/api/account"], ["PUT", "/api/account/photo"], ["DELETE", "/api/account/photo"]])
      expect((await as(here, method, path)).status, `${method} ${path}`).toBe(401);
    for (const body of ['{"ring":"#7c3aed"}', '{"ring":null}', '{"name":"Nora Quill","ring":"#7c3aed"}'])
      expect((await call("PATCH", "/api/account", body, {}, here)).status, body).toBe(401);
    expect(seen).toEqual([]);
    const r = await as(here);
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ name: "Nora Quill", photo: PHOTO, ring: null });
    expect(seen).toEqual([{ method: "PATCH", url: ME, authorization: `Bearer ${secret}`, json: { first_name: "Nora", last_name: "Quill" } }]);
  });

  it("takes only the name from what the app sends", async () => {
    const body = JSON.stringify({ name: "Ada", first_name: "x", username: "x", public_metadata: { admin: true }, user: "user_victim" });
    expect((await call("PATCH", "/api/account", body)).status).toBe(200);
    expect(seen[0].json).toEqual({ first_name: "Ada", last_name: null });
  });

  it("refuses a name that is empty, too long, not text or holds invisible characters or an email address, without asking Clerk", async () => {
    for (const name of ["", "   ", "x".repeat(41), "😀".repeat(41), "Ada\u0000", "Ada\u001b[31m", "\u202eadA", "Ada\u200b", "\u2066Ada", "\u200d", "\u200c \ufe0f", "\u3164", "Ada\u3164", "\u2800", "\u200d Ada", "Ada \ufe0f", "\u0301", "Ada\u00ad", "\u061cAda", "🏴\u{e0067}\u{e0062}\u{e007f}", "ada@example.com", "Ada ada@example.com", 7, null, undefined, ["Ada"]]) {
      const r = await rename(name);
      expect(r.status, JSON.stringify(name)).toBe(400);
      expect(await r.text()).toBe('{"error":"bad_name"}');
    }
    expect((await call("PATCH", "/api/account", "not json")).status).toBe(400);
    expect(seen).toEqual([]);
  });

  it("keeps the joiners and selectors that some scripts and emoji are written with", async () => {
    for (const name of ["👩\u200d🔬", "می\u200cخواهم", "❤\ufe0f", "葛\u{e0100}城"]) {
      seen.length = 0;
      expect((await rename(name)).status, JSON.stringify(name)).toBe(200);
      expect(seen[0].json, JSON.stringify(name)).toEqual({ first_name: name, last_name: null });
    }
  });

  it("takes words written with marks, and a word that is an emoji", async () => {
    for (const [first_name, last_name] of [["देवी", "शर्मा"], ["Nguye\u0302\u0303n", "Va\u0306n An"], ["Ada", "🦊"]]) {
      seen.length = 0;
      expect((await rename(`${first_name} ${last_name}`)).status, last_name).toBe(200);
      expect(seen[0].json).toEqual({ first_name, last_name });
    }
  });

  it("says the name was refused when Clerk won't take it", async () => {
    for (const how of [400, 422] as const) {
      clerk = how;
      const r = await rename("Adele");
      expect(r.status, String(how)).toBe(422);
      expect(await r.text()).toBe('{"error":"name_refused"}');
    }
  });

  it("answers with the name Clerk kept when that isn't the one it was sent, so nobody is told the wrong one", async () => {
    clerk = "keeps the old name";
    const r = await rename("Adele");
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ name: "Ada Lovelace", photo: PHOTO, ring: null });
    // An instance with last names switched off keeps the first word.
    clerk = "keeps the first name only";
    expect(await (await rename("Ada King")).json()).toEqual({ name: "Ada", photo: PHOTO, ring: null });
  });
});

describe("PUT /api/account/photo", () => {
  it("gives Clerk the picture as it came and answers with its address", async () => {
    const r = await upload();
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(await r.json()).toEqual({ name: "Ada Lovelace", photo: "https://img.clerk.com/new", ring: null });
    expect(seen).toEqual([{ method: "POST", url: `${ME}/profile_image`, authorization: `Bearer ${secret}`, file: { type: "image/jpeg", bytes: [...JPEG] } }]);
  });

  it("takes only a JPEG, whatever the app calls it", async () => {
    for (const text of ["", "\x89PNG\r\n\x1a\n", "<svg onload='x'>", "GIF89a", "\xff\xd8"]) {
      const r = await upload(Uint8Array.from(text, (c) => c.charCodeAt(0)));
      expect(r.status, JSON.stringify(text)).toBe(415);
      expect(await r.text()).toBe('{"error":"bad_photo"}');
    }
    expect(seen).toEqual([]);
  });

  it("takes up to 1 MB", async () => {
    const big = new Uint8Array(1024 * 1024 + 1);
    big.set(JPEG);
    expect((await upload(big)).status).toBe(413);
    expect(seen).toEqual([]);
    expect((await upload(big.subarray(0, 1024 * 1024))).status).toBe(200);
  });

  it("says the photo was refused when Clerk won't take it", async () => {
    for (const status of [400, 413, 422]) {
      clerk = status;
      const r = await upload();
      expect(r.status).toBe(422);
      expect(await r.text()).toBe('{"error":"photo_refused"}');
    }
  });
});

describe("a body that is far too long", () => {
  const PIECE = 64 * 1024;
  it.each([
    ["a name", "PATCH", "/api/account", new TextEncoder().encode('{"name":"Adele"}'), 1024, 400, "bad_name"],
    ["a photo", "PUT", "/api/account/photo", JPEG, 1024 * 1024, 413, "photo_too_large"],
  ] as const)("is refused as %s without taking in the rest of it, whatever length it states", async (_, method, path, start, most, status, error) => {
    for (const length of ["", String(start.length)]) {
      let read = 0;
      // `start`, then blanks, which JSON allows: 4 MB in pieces, as a network brings them.
      const body = new ReadableStream<Uint8Array>({
        pull(c) {
          const piece = new Uint8Array(PIECE).fill(0x20);
          if (!read) piece.set(start);
          read += PIECE;
          c.enqueue(piece);
          if (read === 64 * PIECE) c.close();
        },
      });
      const r = await call(method, path, body, length ? { "content-length": length } : {});
      expect([r.status, await r.json()]).toEqual([status, { error }]);
      expect(read).toBeLessThanOrEqual(most + 3 * PIECE);
    }
    expect(seen).toEqual([]);
  });
});

describe("DELETE /api/account/photo", () => {
  it("removes the photo and leaves the account alone", async () => {
    const r = await unphoto();
    expect(r.status).toBe(200);
    expect(await r.json()).toEqual({ name: "Ada Lovelace", photo: null, ring: null });
    expect(seen).toEqual([{ method: "DELETE", url: `${ME}/profile_image`, authorization: `Bearer ${secret}` }]);
  });
});

describe("every profile route", () => {
  const routes: [string, () => Promise<Response>][] = [
    ["reading", () => call("GET")], ["renaming", () => rename("Adele")], ["uploading", () => upload()], ["removing", () => unphoto()],
  ];

  it.each(routes)("%s asks only the Clerk instance the person signed in with", async (_, send) => {
    const next = "sk_live_next_fake";
    Object.assign(settings, { CLERK_ALT_ISSUER: "https://clerk.next.test", CLERK_ALT_AUDIENCE: "yoke-next", CLERK_ALT_JWT_KEY: settings.CLERK_JWT_KEY, CLERK_ALT_SECRET_KEY: next });
    bearer = await signedIn("https://clerk.next.test", "yoke-next");
    expect((await send()).status).toBe(200);
    expect(seen.map((s) => s.authorization)).toEqual([`Bearer ${next}`]);
    // Its key isn't there: the first instance isn't asked in its place.
    settings.CLERK_ALT_SECRET_KEY = undefined;
    expect((await send()).status).toBe(503);
    expect(seen.length).toBe(1);
  });

  it.each(routes)("%s needs a valid sign-in, a quota and the relay's own Clerk key", async (_, send) => {
    const good = bearer;
    bearer = "forged";
    expect((await send()).status).toBe(401);
    bearer = good;
    const keys: string[] = [];
    settings.ROOMS_RL = { limit: async ({ key }) => (keys.push(key), { success: false }) };
    expect((await send()).status).toBe(429);
    expect(keys.every((k) => k.endsWith(":user_me"))).toBe(true);
    settings.ROOMS_RL = undefined;
    settings.CLERK_SECRET_KEY = undefined;
    expect((await send()).status).toBe(503);
    settings.CLERK_SECRET_KEY = secret;
    for (const url of ["http://api.clerk.test", "https://u:p@api.clerk.test", "not a url"]) {
      settings.CLERK_API_URL = url;
      expect((await send()).status, url).toBe(503);
    }
    expect(seen).toEqual([]);
  });

  it.each(routes)("%s answers the same fixed words for any trouble at Clerk, and never what Clerk said", async (_, send) => {
    for (const how of ["down", "garbled", "redirects", "someone else", 401, 403, 404, 429, 500] as const) {
      clerk = how;
      const r = await send();
      expect(r.status, String(how)).toBe(503);
      expect(await r.text(), String(how)).toBe('{"error":"identity_unavailable"}');
    }
  });

  it("other methods are refused before anything else", async () => {
    expect((await call("POST", "/api/account", "{}", {}, "forged")).status).toBe(405);
    expect((await call("PUT", "/api/account", "{}", {}, "forged")).status).toBe(405);
    for (const method of ["GET", "POST", "PATCH"]) {
      expect((await call(method, "/api/account/photo", method === "GET" ? undefined : "x", {}, "forged")).status, method).toBe(405);
    }
    expect(seen).toEqual([]);
  });
});
