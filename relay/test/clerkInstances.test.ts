import { env, runInDurableObject } from "cloudflare:test";
import { exportSPKI, generateKeyPair, importPKCS8, SignJWT } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ClerkUnavailable, membership, profile, verifyToken, type Person, type Verified } from "../src/clerk";
import worker, { type Env, type Room } from "../src/index";

// The relay's own instance is the test config's; the second stands in for the one apps move to.
const ALT = { CLERK_ALT_ISSUER: "https://clerk.next.test", CLERK_ALT_AUDIENCE: "yoke-desktop-next", CLERK_ALT_SECRET_KEY: "sk_live_next_fake" };
const MAIN_SECRET = (env as unknown as { CLERK_SECRET_KEY: string }).CLERK_SECRET_KEY;
let altPrivate: CryptoKey;
let settings: Env;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  altPrivate = pair.privateKey;
  settings = { ...env, ...ALT, CLERK_ALT_JWT_KEY: await exportSPKI(pair.publicKey) } as Env;
});
afterEach(() => vi.restoreAllMocks());

async function token(user: string, { issuer, client, key }: { issuer: string; client: string; key: CryptoKey }) {
  return new SignJWT({ client_id: client })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
    .setSubject(user).setIssuer(issuer).setExpirationTime("1h")
    .sign(key);
}
const mainKey = () => importPKCS8(env.TEST_JWT_PRIVATE, "RS256");
const mainToken = async (user: string) => token(user, { issuer: env.CLERK_ISSUER, client: env.CLERK_AUDIENCE, key: await mainKey() });
const altToken = (user: string, client = ALT.CLERK_ALT_AUDIENCE) => token(user, { issuer: ALT.CLERK_ALT_ISSUER, client, key: altPrivate });

/** Clerk's Backend API: each instance (by its secret key) knows only its own users. */
function clerk(users: Record<string, string[]>, down: Record<string, number> = {}) {
  const asked: string[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    const secret = new Headers(init?.headers).get("authorization")?.replace("Bearer ", "") ?? "";
    asked.push(`${init?.method ?? "GET"} ${url.pathname} ${secret}`);
    if (down[secret]) return new Response(null, { status: down[secret] });
    const user = url.pathname.match(/^\/v1\/users\/(user_\w+)$/)?.[1];
    if (!user || !users[secret]?.includes(user)) return new Response(null, { status: 404 });
    if (init?.method === "DELETE") return new Response(null, { status: 200 });
    return Response.json({ id: user, first_name: "Sam", primary_email_address_id: "e1", email_addresses: [{ id: "e1", email_address: "sam@example.com" }] });
  });
  return asked;
}

describe("a relay that accepts two Clerk instances", () => {
  it("takes a sign-in from either instance, each held to its own app id", async () => {
    expect(await verifyToken(await mainToken("user_main1"), settings)).toMatchObject({ user: "user_main1" });
    expect(await verifyToken(await altToken("user_next1"), settings)).toMatchObject({ user: "user_next1" });
    // The second instance's token with the first instance's app id isn't this app there.
    expect(await verifyToken(await altToken("user_next1", env.CLERK_AUDIENCE), settings)).toBeNull();
  });

  it("counts each accepted sign-in by its instance only, and never a refused one", async () => {
    const points: AnalyticsEngineDataPoint[] = [];
    const counting = { ...settings, SIGN_INS: { writeDataPoint: (p?: AnalyticsEngineDataPoint) => points.push(p!) } } as Env;
    await verifyToken(await mainToken("user_main4"), counting);
    await verifyToken(await altToken("user_next4"), counting);
    await verifyToken(await altToken("user_next4"), counting);
    await verifyToken(await altToken("user_next4", env.CLERK_AUDIENCE), counting);
    await verifyToken("not a token", counting);
    expect(points).toEqual([
      { blobs: ["primary"], doubles: [1], indexes: ["primary"] },
      { blobs: ["alt"], doubles: [1], indexes: ["alt"] },
      { blobs: ["alt"], doubles: [1], indexes: ["alt"] },
    ]);
  });

  it("still takes a sign-in when counting it fails", async () => {
    const failing = { ...settings, SIGN_INS: { writeDataPoint: () => { throw new Error("dataset down"); } } } as Env;
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(await verifyToken(await altToken("user_next5"), failing)).toMatchObject({ user: "user_next5" });
    expect(warned).toHaveBeenCalledWith("relay: couldn't count a sign-in (Error)");
  });

  it("refuses a token that names the second instance but was signed with another key", async () => {
    const forged = await token("user_next2", { issuer: ALT.CLERK_ALT_ISSUER, client: ALT.CLERK_ALT_AUDIENCE, key: await mainKey() });
    expect(await verifyToken(forged, settings)).toBeNull();
  });

  it("without the second instance set, refuses its sign-ins as before", async () => {
    expect(await verifyToken(await altToken("user_next3"), env as Env)).toBeNull();
    expect(await verifyToken(await mainToken("user_main3"), env as Env)).toMatchObject({ user: "user_main3" });
  });

  it("looks a person up only in the instance their token came from", async () => {
    const verified = await verifyToken(await altToken("user_next4"), settings);
    expect(verified).toMatchObject({ user: "user_next4", issuer: ALT.CLERK_ALT_ISSUER });
    const asked = clerk({ [ALT.CLERK_ALT_SECRET_KEY]: ["user_next4"] });
    expect(await profile(settings, "user_next4", verified!.issuer)).toMatchObject({ name: "Sam", email: "sam@example.com" });
    expect(await membership(settings, "org_next", "user_next4", verified!.issuer)).toBeNull();
    expect(asked).toEqual([`GET /v1/users/user_next4 ${ALT.CLERK_ALT_SECRET_KEY}`, `GET /v1/organizations/org_next/memberships ${ALT.CLERK_ALT_SECRET_KEY}`]);
    // A socket from before issuers were kept names none: the first instance, as always.
    asked.length = 0;
    expect(await profile(settings, "user_next4", undefined)).toBeNull();
    expect(asked).toEqual([`GET /v1/users/user_next4 ${MAIN_SECRET}`]);
  });

  it("isn't stopped by the other instance being down", async () => {
    const asked = clerk({ [ALT.CLERK_ALT_SECRET_KEY]: ["user_next7"] }, { [MAIN_SECRET]: 503 });
    expect(await profile(settings, "user_next7", ALT.CLERK_ALT_ISSUER)).toMatchObject({ name: "Sam" });
    expect(asked).toEqual([`GET /v1/users/user_next7 ${ALT.CLERK_ALT_SECRET_KEY}`]);
    await expect(profile(settings, "user_main7", env.CLERK_ISSUER)).rejects.toThrow(ClerkUnavailable);
  });

  it("a room never takes one instance's answer for the other's, even for the same user id", async () => {
    const asked = clerk({ [MAIN_SECRET]: ["user_same"] });
    const stub = settings.ROOMS.get(settings.ROOMS.idFromName("same-id"));
    await stub.init("org_main", "user_host", { role: "org:admin", name: "Host", email: "" }, "project", "same-id", true);
    await runInDurableObject(stub, async (relay: Room, state) => {
      state.storage.sql.exec("INSERT INTO members (id, created, admitted) VALUES ('user_same', 0, 1)");
      const room = relay as unknown as { env: Env; person(user: string, issuer: string | undefined): Promise<Person | null> };
      room.env = settings;
      const main = `GET /v1/users/user_same ${MAIN_SECRET}`;
      for (const issuer of [env.CLERK_ISSUER, `${env.CLERK_ISSUER}/`, undefined]) {
        expect(await room.person("user_same", issuer)).toMatchObject({ name: "Sam" });
        expect(asked).toEqual([main]);
      }
      expect(await room.person("user_same", ALT.CLERK_ALT_ISSUER)).toBeNull();
      expect(asked).toEqual([main, `GET /v1/users/user_same ${ALT.CLERK_ALT_SECRET_KEY}`]);
    });
  });

  it("asks a Permissioned preview's guest's own instance, also after that instance refused them once", async () => {
    const there = ["user_next8"];
    const asked = clerk({ [ALT.CLERK_ALT_SECRET_KEY]: there });
    const stub = settings.ROOMS.get(settings.ROOMS.idFromName("preview-alt"));
    await stub.init("org_main", "user_host", { role: "org:admin", name: "Host", email: "" }, "project", "preview-alt", true);
    await runInDurableObject(stub, async (relay: Room, state) => {
      state.storage.sql.exec("INSERT INTO members (id, created, admitted) VALUES ('user_next8', 0, 1)");
      const room = relay as unknown as Pick<Room, "canViewDeploy"> & { env: Env; person(user: string, issuer: string | undefined): Promise<Person | null> };
      room.env = settings;
      // They joined the room signed in with the second instance; the preview session keeps only their id.
      expect(await room.person("user_next8", ALT.CLERK_ALT_ISSUER)).toMatchObject({ name: "Sam" });
      state.storage.sql.exec("UPDATE people SET checked = 0");
      expect(await room.canViewDeploy("user_host", "user_next8")).toBe(true);
      state.storage.sql.exec("UPDATE people SET checked = 0");
      there.pop();
      expect(await room.canViewDeploy("user_host", "user_next8")).toBe(false);
      there.push("user_next8");
      expect(await room.canViewDeploy("user_host", "user_next8")).toBe(true);
      expect(asked).toEqual([
        `GET /v1/users/user_next8 ${ALT.CLERK_ALT_SECRET_KEY}`,
        `GET /v1/users/user_next8 ${ALT.CLERK_ALT_SECRET_KEY}`,
        `GET /v1/users/user_next8 ${ALT.CLERK_ALT_SECRET_KEY}`,
        `GET /v1/users/user_next8 ${ALT.CLERK_ALT_SECRET_KEY}`,
      ]);
    });
  });

  it("checks the issuer of an admitted member before granting access to a shared item", async () => {
    const user = "user_shared";
    const stub = env.ROOMS.get(env.ROOMS.idFromName("shared-item-issuer"));
    await stub.init("org_main", "user_host", { role: "org:admin", name: "Host", email: "" }, "project", "shared-item-issuer", true);
    await runInDurableObject(stub, (relay: Room, state) => {
      state.storage.sql.exec("INSERT INTO members (id, created, admitted) VALUES (?, 0, 1)", user);
      state.storage.sql.exec(
        "INSERT INTO people (id, role, name, email, checked, issuer) VALUES (?, '', '', '', 0, ?)", user, env.CLERK_ISSUER,
      );
      const room = relay as unknown as { shareMember(actor: Verified): boolean };
      const actor = { user, issuer: env.CLERK_ISSUER, exp: 0 };
      expect(room.shareMember(actor)).toBe(true);
      expect(room.shareMember({ ...actor, issuer: ALT.CLERK_ALT_ISSUER })).toBe(false);
    });
  });

  it("deletes an account in the instance the person signed in with", async () => {
    const bearer = await altToken("user_next6");
    const asked = clerk({ [ALT.CLERK_ALT_SECRET_KEY]: ["user_next6"] });
    const fetchMock = vi.mocked(globalThis.fetch);
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (new URL(String(input)).origin === "https://sparkle.test" ? new Response(null, { status: 204 }) : answer(input, init)));
    const res = await worker.fetch(
      new Request("https://relay.test/api/account", { method: "DELETE", headers: { authorization: `Bearer ${bearer}` } }),
      { ...settings, ROOMS_RL: { limit: async () => ({ success: true }) } } as Env,
    );
    expect(res.status).toBe(204);
    expect(asked.filter((a) => a.startsWith("DELETE /v1/users"))).toEqual([`DELETE /v1/users/user_next6 ${ALT.CLERK_ALT_SECRET_KEY}`]);
  });

  it("refuses to delete an account in an instance whose secret key it doesn't have, before touching anything", async () => {
    const bearer = await altToken("user_next10");
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => { asked.push(String(input)); return new Response(null, { status: 204 }); });
    const res = await worker.fetch(
      new Request("https://relay.test/api/account", { method: "DELETE", headers: { authorization: `Bearer ${bearer}` } }),
      { ...settings, CLERK_ALT_SECRET_KEY: undefined, ROOMS_RL: { limit: async () => ({ success: true }) } } as Env,
    );
    expect(res.status).toBe(503);
    expect(await res.json()).toEqual({ error: "account_deletion_unavailable" });
    expect(asked).toEqual([]);
  });
});

describe("the Mac app's own OAuth client", () => {
  const MAC = "yoke-mac-test";
  const signed = async (claims: Record<string, unknown>) =>
    new SignJWT(claims).setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
      .setSubject("user_mac1").setIssuer(env.CLERK_ISSUER).setExpirationTime("1h").sign(await mainKey());

  it("is accepted in client_id, azp or aud when the relay names it, alongside the shared client", async () => {
    const withMac = { ...settings, CLERK_MAC_AUDIENCE: MAC } as Env;
    for (const claims of [{ client_id: MAC }, { azp: MAC }, { client_id: MAC, azp: MAC, aud: MAC }])
      expect(await verifyToken(await signed(claims), withMac)).toMatchObject({ user: "user_mac1" });
    expect(await verifyToken(await mainToken("user_main5"), withMac)).toMatchObject({ user: "user_main5" });
  });

  it("is refused while the relay doesn't name it, and can't be mixed with another client", async () => {
    expect(await verifyToken(await signed({ client_id: MAC }), settings)).toBeNull();
    const withMac = { ...settings, CLERK_MAC_AUDIENCE: MAC } as Env;
    expect(await verifyToken(await signed({ client_id: MAC, azp: env.CLERK_AUDIENCE }), withMac)).toBeNull();
    expect(await verifyToken(await signed({ client_id: MAC, aud: "someone-else" }), withMac)).toBeNull();
    expect(await verifyToken(await signed({ client_id: [MAC] }), withMac)).toBeNull();
  });

  it("has a web counterpart: the web app's own client, accepted only while the relay names it", async () => {
    const WEB = "yoke-web-test";
    expect(await verifyToken(await signed({ client_id: WEB }), settings)).toBeNull();
    const withWeb = { ...settings, CLERK_WEB_AUDIENCE: WEB } as Env;
    expect(await verifyToken(await signed({ azp: WEB }), withWeb)).toMatchObject({ user: "user_mac1" });
    expect(await verifyToken(await signed({ client_id: WEB, azp: MAC }), { ...withWeb, CLERK_MAC_AUDIENCE: MAC } as Env)).toBeNull();
    expect(await verifyToken(await altToken("user_next5", WEB), withWeb)).toBeNull();
    expect(await verifyToken(await altToken("user_next5", "yoke-web-next"), { ...withWeb, CLERK_ALT_WEB_AUDIENCE: "yoke-web-next" } as Env)).toMatchObject({ user: "user_next5" });
  });

  it("belongs to its own instance: the second instance takes only its own Mac client", async () => {
    const both = { ...settings, CLERK_MAC_AUDIENCE: MAC, CLERK_ALT_MAC_AUDIENCE: "yoke-mac-next" } as Env;
    expect(await verifyToken(await altToken("user_next5", "yoke-mac-next"), both)).toMatchObject({ user: "user_next5" });
    expect(await verifyToken(await altToken("user_next5", MAC), both)).toBeNull();
  });
});
