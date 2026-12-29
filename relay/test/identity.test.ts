import { env } from "cloudflare:test";
import { importPKCS8, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { whoami } from "../src/identity";
import * as entry from "../src/index";
import type { Env } from "../src/index";

const SITE = "https://yoke.is";
let settings: Env;
/** What Clerk's Backend API holds for user_me, or how it fails. */
let clerk: Record<string, unknown> | number | "down";

const sign = async (claims: Record<string, unknown>, typ: string, sub = "user_me", issuer = env.CLERK_ISSUER) =>
  new SignJWT(claims)
    .setProtectedHeader({ alg: "RS256", typ })
    .setSubject(sub).setIssuer(issuer).setExpirationTime("1h")
    .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));

/** The app's OAuth access token. */
const appToken = (sub?: string) => sign({ client_id: env.CLERK_AUDIENCE }, "at+jwt", sub);
/** A browser session on `azp`. */
const sessionToken = (azp: string) => sign({ azp, sid: "sess_1" }, "JWT");

beforeEach(() => {
  settings = { ...env } as Env;
  clerk = {
    id: "user_me", first_name: "Ada", last_name: "Lovelace", primary_email_address_id: "idn_1",
    email_addresses: [
      { id: "idn_1", email_address: "Ada@Example.com", verification: { status: "verified", strategy: "email_code" } },
      { id: "idn_2", email_address: "typed@example.com", verification: { status: "unverified" } },
      { id: "idn_3", email_address: "work@example.org", verification: { status: "verified", strategy: "email_link" } },
      { id: "idn_4", email_address: "other@example.net", verification: { status: "verified", strategy: "from_oauth_microsoft" } },
    ],
  };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    expect(String(input)).toBe("https://api.clerk.test/v1/users/user_me");
    if (clerk === "down") throw new TypeError("network down");
    if (typeof clerk === "number") return new Response("{}", { status: clerk });
    return Response.json(clerk);
  });
});

afterEach(() => vi.restoreAllMocks());

describe("whoami", () => {
  it("names the account of an app's sign-in, and reads nothing from Clerk unless asked", async () => {
    expect(await whoami(settings, await appToken())).toEqual({ ok: true, signed: { issuer: "https://clerk.yoke.test", user: "user_me" } });
    expect(fetch).not.toHaveBeenCalled();
  });

  it("gives only verified addresses, lowercased, and the primary one only when it is verified", async () => {
    expect(await whoami(settings, await appToken(), { profile: true })).toEqual({
      ok: true,
      signed: { issuer: "https://clerk.yoke.test", user: "user_me", emails: ["ada@example.com", "work@example.org"], email: "ada@example.com", name: "Ada Lovelace" },
    });
    (clerk as { primary_email_address_id: string }).primary_email_address_id = "idn_2";
    const answer = await whoami(settings, await appToken(), { profile: true });
    expect(answer.ok && answer.signed.email).toBe("");
    expect(answer.ok && answer.signed.emails).toEqual(["ada@example.com", "work@example.org"]);
    (clerk as { primary_email_address_id: string }).primary_email_address_id = "idn_4";
    const other = await whoami(settings, await appToken(), { profile: true });
    expect(other.ok && other.signed.email).toBe("");
    expect(other.ok && other.signed.emails).toEqual(["ada@example.com", "work@example.org"]);
  });

  it("gives no addresses when the sign-in's issuer isn't one whose addresses count", async () => {
    for (const issuers of [undefined, "", "https://clerk.other.test"]) {
      settings = { ...env, CLERK_DOMAIN_ISSUERS: issuers } as Env;
      expect(await whoami(settings, await appToken(), { profile: true })).toEqual({
        ok: true,
        signed: { issuer: "https://clerk.yoke.test", user: "user_me", emails: [], email: "", name: "Ada Lovelace" },
      });
    }
  });

  it("refuses a token that isn't a valid sign-in", async () => {
    for (const bad of [undefined, "", 42, "not.a.jwt", await sign({ client_id: "someone-elses-app" }, "at+jwt"), await sign({ client_id: env.CLERK_AUDIENCE }, "at+jwt", "user_me", "https://clerk.evil.test")]) {
      expect(await whoami(settings, bad, { origin: SITE })).toEqual({ ok: false, error: "signed_out" });
    }
  });

  it("takes a browser session only for the origin Clerk pinned it to", async () => {
    const session = await sessionToken(SITE);
    expect(await whoami(settings, session, { origin: SITE })).toEqual({ ok: true, signed: { issuer: "https://clerk.yoke.test", user: "user_me" } });
    expect(await whoami(settings, session)).toEqual({ ok: false, error: "signed_out" });
    expect(await whoami(settings, session, { origin: "https://evil.test" })).toEqual({ ok: false, error: "signed_out" });
    expect(await whoami(settings, await sessionToken("https://evil.test"), { origin: SITE })).toEqual({ ok: false, error: "signed_out" });
  });

  it("counts a banned, locked or deleted account as signed out, and says when Clerk can't be asked", async () => {
    clerk = { ...(clerk as object), banned: true };
    expect(await whoami(settings, await appToken(), { profile: true })).toEqual({ ok: false, error: "signed_out" });
    clerk = 404;
    expect(await whoami(settings, await appToken(), { profile: true })).toEqual({ ok: false, error: "signed_out" });
    clerk = 500;
    expect(await whoami(settings, await appToken(), { profile: true })).toEqual({ ok: false, error: "unavailable" });
    clerk = "down";
    expect(await whoami(settings, await appToken(), { profile: true })).toEqual({ ok: false, error: "unavailable" });
  });

  it("is exported as the Identity entrypoint, which answers the same", async () => {
    const identity = new entry.Identity({} as ExecutionContext, settings);
    expect(await identity.whoami(await appToken())).toEqual({ ok: true, signed: { issuer: "https://clerk.yoke.test", user: "user_me" } });
    expect(await identity.whoami("nope")).toEqual({ ok: false, error: "signed_out" });
  });
});
