import { env } from "cloudflare:test";
import { exportSPKI, generateKeyPair, importPKCS8, SignJWT } from "jose";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { ClerkUnavailable, membership, profile, verifyToken } from "../src/clerk";
import worker, { type Env } from "../src/index";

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

  it("refuses a token that names the second instance but was signed with another key", async () => {
    const forged = await token("user_next2", { issuer: ALT.CLERK_ALT_ISSUER, client: ALT.CLERK_ALT_AUDIENCE, key: await mainKey() });
    expect(await verifyToken(forged, settings)).toBeNull();
  });

  it("without the second instance set, refuses its sign-ins as before", async () => {
    expect(await verifyToken(await altToken("user_next3"), env as Env)).toBeNull();
    expect(await verifyToken(await mainToken("user_main3"), env as Env)).toMatchObject({ user: "user_main3" });
  });

  it("looks a signed-in person up in the instance their token came from", async () => {
    expect(await verifyToken(await altToken("user_next4"), settings)).toMatchObject({ user: "user_next4" });
    const asked = clerk({ [ALT.CLERK_ALT_SECRET_KEY]: ["user_next4"] });
    expect(await profile(settings, "user_next4")).toMatchObject({ name: "Sam", email: "sam@example.com" });
    expect(asked).toEqual([`GET /v1/users/user_next4 ${ALT.CLERK_ALT_SECRET_KEY}`]);
  });

  it("finds a person it hasn't seen sign in by asking each instance, and an org of the other instance holds no one", async () => {
    const asked = clerk({ [MAIN_SECRET]: ["user_main5"], [ALT.CLERK_ALT_SECRET_KEY]: ["user_next5"] });
    expect(await profile(settings, "user_next5")).toMatchObject({ name: "Sam" });
    expect(asked.map((a) => a.split(" ").pop())).toEqual([MAIN_SECRET, ALT.CLERK_ALT_SECRET_KEY, ALT.CLERK_ALT_SECRET_KEY]);
    // A first-instance org asked about a second-instance person goes to the second, which hasn't it.
    asked.length = 0;
    expect(await membership(settings, "org_main", "user_next5")).toBeNull();
    expect(asked).toEqual([`GET /v1/organizations/org_main/memberships ${ALT.CLERK_ALT_SECRET_KEY}`]);
    expect(await profile(settings, "user_nobody")).toBeNull();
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

  it("finds a second-instance person while the first instance is down, and fails only when neither can say", async () => {
    let asked = clerk({ [ALT.CLERK_ALT_SECRET_KEY]: ["user_next7"] }, { [MAIN_SECRET]: 503 });
    expect(await profile(settings, "user_next7")).toMatchObject({ name: "Sam" });
    expect(asked.map((a) => a.split(" ").pop())).toEqual([MAIN_SECRET, ALT.CLERK_ALT_SECRET_KEY, ALT.CLERK_ALT_SECRET_KEY]);
    vi.restoreAllMocks();
    asked = clerk({}, { [MAIN_SECRET]: 503 });
    await expect(profile(settings, "user_next8")).rejects.toThrow(ClerkUnavailable);
    expect(asked).toHaveLength(2);
  });

  it("asks once about someone it has placed, and not again soon about an id neither instance has", async () => {
    const asked = clerk({ [ALT.CLERK_ALT_SECRET_KEY]: ["user_next9"] });
    await profile(settings, "user_next9");
    await profile(settings, "user_next9");
    // Two probes the first time; after that only each profile read, in the instance that has them.
    expect(asked).toEqual([
      `GET /v1/users/user_next9 ${MAIN_SECRET}`, `GET /v1/users/user_next9 ${ALT.CLERK_ALT_SECRET_KEY}`,
      `GET /v1/users/user_next9 ${ALT.CLERK_ALT_SECRET_KEY}`, `GET /v1/users/user_next9 ${ALT.CLERK_ALT_SECRET_KEY}`,
    ]);
    asked.length = 0;
    expect(await profile(settings, "user_gone1")).toBeNull();
    expect(await profile(settings, "user_gone1")).toBeNull();
    // Two probes (one per instance), then each profile read goes straight to the first.
    expect(asked).toEqual([
      `GET /v1/users/user_gone1 ${MAIN_SECRET}`, `GET /v1/users/user_gone1 ${ALT.CLERK_ALT_SECRET_KEY}`,
      `GET /v1/users/user_gone1 ${MAIN_SECRET}`, `GET /v1/users/user_gone1 ${MAIN_SECRET}`,
    ]);
  });

  it("won't delete an account in an instance whose secret key it doesn't have", async () => {
    const bearer = await altToken("user_next10");
    const asked = clerk({});
    const fetchMock = vi.mocked(globalThis.fetch);
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) => (new URL(String(input)).origin === "https://sparkle.test" ? new Response(null, { status: 204 }) : answer(input, init)));
    const res = await worker.fetch(
      new Request("https://relay.test/api/account", { method: "DELETE", headers: { authorization: `Bearer ${bearer}` } }),
      { ...settings, CLERK_ALT_SECRET_KEY: undefined, ROOMS_RL: { limit: async () => ({ success: true }) } } as Env,
    );
    expect(res.status).toBe(502);
    expect(asked.filter((a) => a.startsWith("DELETE /v1/users"))).toEqual([]);
  });
});
