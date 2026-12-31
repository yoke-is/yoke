import { env } from "cloudflare:test";
import { importPKCS8, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";
import { mailbox, signupMarker } from "../src/creditAccount";
import { SIGNUP_UNITS } from "../src/credits";

// Each person's verified addresses, as Clerk answers for them; a user missing here is unknown.
let addresses: Record<string, string[]>;
let clerkUp: boolean;
let reads: string[];
// A person's next read held open until its promise settles; it then answers with their addresses as
// they are by then, as Clerk would for a read that started earlier.
let holds: Record<string, Promise<void>>;
let states: Record<string, { banned?: boolean; locked?: boolean }>;

beforeEach(() => {
  addresses = {};
  clerkUp = true;
  reads = [];
  holds = {};
  states = {};
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
    const url = new URL(String(input));
    if (url.origin !== "https://api.clerk.test" || !url.pathname.startsWith("/v1/users/")) return new Response(null, { status: 599 });
    const id = decodeURIComponent(url.pathname.slice("/v1/users/".length));
    reads.push(id);
    const hold = holds[id];
    delete holds[id];
    await hold;
    if (!clerkUp) return new Response(null, { status: 503 });
    const mine = addresses[id];
    if (!mine) return new Response(null, { status: 404 });
    return Response.json({
      id, primary_email_address_id: "e0", ...states[id],
      email_addresses: mine.map((a, i) => ({ id: `e${i}`, email_address: a, verification: { status: "verified" } })),
    });
  });
});
afterEach(() => vi.restoreAllMocks());

async function ask(user: string, path: string, body?: unknown, settings: Env = env as unknown as Env) {
  const bearer = await new SignJWT({ client_id: env.CLERK_AUDIENCE })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt" }).setSubject(user)
    .setIssuer(env.CLERK_ISSUER).setExpirationTime("1h")
    .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
  const text = JSON.stringify(body);
  return worker.fetch(new Request(`https://relay.test/api/${path}`, {
    headers: { authorization: `Bearer ${bearer}`, ...(text ? { "content-length": String(text.length) } : {}) },
    ...(text ? { method: "POST", body: text } : {}),
  }), settings);
}

async function balance(user: string, settings?: Env) {
  const response = await ask(user, "credits", undefined, settings);
  return response.status === 200 ? (await response.json<{ balance_units: number }>()).balance_units : response.status;
}

describe("the sign-up grant", () => {
  it("goes once per mailbox: a new account at a mailbox that had one starts at zero", async () => {
    addresses.user_grant_first = ["Ann.Lee+yoke@Gmail.com"];
    expect(await balance("user_grant_first")).toBe(SIGNUP_UNITS);
    // The same mailbox under another spelling, as a new account after the first one was deleted.
    addresses.user_grant_again = ["annlee@googlemail.com"];
    expect(await balance("user_grant_again")).toBe(0);
    // Someone else entirely still gets theirs.
    addresses.user_grant_other = ["bo@example.test"];
    expect(await balance("user_grant_other")).toBe(SIGNUP_UNITS);
  });

  it("is withheld when any one of the account's verified mailboxes had one", async () => {
    addresses.user_grant_work = ["cy@work.test"];
    expect(await balance("user_grant_work")).toBe(SIGNUP_UNITS);
    addresses.user_grant_both = ["cy@home.test", "CY@work.test"];
    expect(await balance("user_grant_both")).toBe(0);
    // A grant withheld marks nothing: the home mailbox never had one, so an account of its own gets it.
    addresses.user_grant_home = ["cy@home.test"];
    expect(await balance("user_grant_home")).toBe(SIGNUP_UNITS);
  });

  it("goes to someone whose only address isn't plain ASCII, once per mailbox however it is written", async () => {
    addresses.user_grant_accent = ["Jos\u00e9+yoke@B\u00fccher.test"];
    expect(await balance("user_grant_accent")).toBe(SIGNUP_UNITS);
    // Capital and decomposed accents, and the domain in its ASCII form, reach the same mailbox.
    addresses.user_grant_accent_again = ["JOSE\u0301@xn--bcher-kva.test"];
    expect(await balance("user_grant_accent_again")).toBe(0);
    addresses.user_grant_plain = ["jose@b\u00fccher.test"];
    expect(await balance("user_grant_plain")).toBe(SIGNUP_UNITS);
  });

  it("isn't given to an account Clerk has banned or locked", async () => {
    for (const [user, state] of [["user_grant_banned", { banned: true }], ["user_grant_locked", { locked: true }]] as const) {
      addresses[user] = [`${user}@example.test`];
      states[user] = state;
      expect(await balance(user)).toBe(503);
    }
  });

  it("is decided once, from Clerk's first answer, and asks Clerk no more", async () => {
    addresses.user_grant_once = ["di@example.test"];
    expect(await balance("user_grant_once")).toBe(SIGNUP_UNITS);
    expect(await balance("user_grant_once")).toBe(SIGNUP_UNITS);
    expect(reads.filter((id) => id === "user_grant_once")).toEqual(["user_grant_once"]);
  });

  it("isn't given while Clerk can't say whose account it is, nor without a verified address, and is decided on a later try", async () => {
    addresses.user_grant_wait = ["ed@example.test"];
    clerkUp = false;
    expect(await balance("user_grant_wait")).toBe(503);
    clerkUp = true;
    addresses.user_grant_wait = [];
    expect(await balance("user_grant_wait")).toBe(409);
    addresses.user_grant_wait = ["ed@example.test"];
    expect(await balance("user_grant_wait")).toBe(SIGNUP_UNITS);
  });

  it("says on every route that a new account needs a verified address, and only then", async () => {
    const user = "user_grant_unverified";
    const unlimited = { limit: async () => ({ success: true }) };
    const settings = {
      ...env, ROOMS_RL: unlimited, SPEECH_RL: unlimited, SPEECH_ENABLED: "true",
      SPEECH_MONTHLY_CHARS: "1000000", SPEECH_UNITS_PER_CHAR: "3200", GOOGLE_TTS_API_KEY: "test-only",
      DEPLOY_ENABLED: "1", DEPLOY_ALLOWED_USERS: user, CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_DEPLOY_TOKEN: "test-only",
      DEPLOY_HOSTING_CHECK_KEY: "local-only-test-key-not-a-real-secret",
    } as unknown as Env;
    const operation = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
    const routes: [path: string, body: unknown, otherwise: [number, string]][] = [
      ["credits", undefined, [503, "credits_unavailable"]],
      ["speech/charge", { operation, chars: 10 }, [502, "credits_unavailable"]],
      ["speech", { operation, voice: "natural-us-c", text: "Two words" }, [502, "speech_unavailable"]],
      ["memory/authorize", { operation, seconds: 20 }, [502, "memory_unavailable"]],
      ["deploys/site", { files: [] }, [502, "cloudflare_failed"]],
    ];
    const answers = () => Promise.all(routes.map(async ([path, body]) => {
      const response = await ask(user, path, body, settings);
      return [path, response.status, (await response.json<{ error: string }>()).error, response.headers.get("cache-control")];
    }));
    const failures = routes.map(([path, , [status, error]]) => [path, status, error, "no-store"]);
    expect(await answers(), "a user Clerk doesn't know").toEqual(failures);
    addresses[user] = [];
    expect(await answers()).toEqual(routes.map(([path]) => [path, 409, "verified_email_required", "no-store"]));
    states[user] = { locked: true };
    expect(await answers(), "a locked user").toEqual(failures);
    states[user] = {};
    clerkUp = false;
    expect(await answers(), "an outage").toEqual(failures);
    clerkUp = true;
    // Nothing was started meanwhile, so verifying an address still gets the grant.
    addresses[user] = ["uma@example.test"];
    expect(await balance(user)).toBe(SIGNUP_UNITS);
  });

  it("goes to the same person's overlapping first requests alike", async () => {
    addresses.user_grant_twice = ["gil@example.test"];
    expect(await Promise.all([balance("user_grant_twice"), balance("user_grant_twice")])).toEqual([SIGNUP_UNITS, SIGNUP_UNITS]);
  });

  // One person's two first requests, the first held at Clerk while the second finishes; their
  // verified addresses change in between, and another account already holds one of them.
  const interleaved = async (user: string, first: string[], second: string[]) => {
    let release!: () => void;
    holds[user] = new Promise<void>((r) => { release = r; });
    addresses[user] = second;
    const held = balance(user);
    await vi.waitFor(() => expect(reads).toContain(user));
    const finished = await balance(user);
    addresses[user] = first;
    release();
    return [await held, finished];
  };

  it("gives a mailbox no second grant when one person's requests race with their addresses changing", async () => {
    addresses.user_grant_x_holder = ["xu@example.test"];
    expect(await balance("user_grant_x_holder")).toBe(SIGNUP_UNITS);
    // The held request reads both mailboxes (one already claimed); the other reads only the free one
    // and gets the grant first.
    expect(await interleaved("user_grant_flip", ["xu@example.test", "yan@example.test"], ["yan@example.test"])).toEqual([SIGNUP_UNITS, SIGNUP_UNITS]);
    // The free mailbox had its grant: a new account there gets none.
    addresses.user_grant_yan_again = ["yan@example.test"];
    expect(await balance("user_grant_yan_again")).toBe(0);
  });

  it("frees a mailbox for later when one person's racing requests end without a grant", async () => {
    addresses.user_grant_v_holder = ["vi@example.test"];
    expect(await balance("user_grant_v_holder")).toBe(SIGNUP_UNITS);
    // The held request reads only the free mailbox; the other reads both and starts the ledger at 0.
    expect(await interleaved("user_grant_flop", ["wes@example.test"], ["vi@example.test", "wes@example.test"])).toEqual([0, 0]);
    // No account had a grant from it, so a new account there gets one.
    addresses.user_grant_wes = ["wes@example.test"];
    expect(await balance("user_grant_wes")).toBe(SIGNUP_UNITS);
  });

  it("goes to one of two new accounts racing for one mailbox", async () => {
    addresses.user_grant_race_a = ["hal+a@example.test"];
    addresses.user_grant_race_b = ["HAL+b@example.test"];
    const both = await Promise.all([balance("user_grant_race_a"), balance("user_grant_race_b")]);
    expect(both.sort((x, y) => Number(x) - Number(y))).toEqual([0, SIGNUP_UNITS]);
  });

  it("still goes to a person whose first try claimed their mailbox and failed before the ledger started", async () => {
    await env.CREDITS.get(env.CREDITS.idFromName(await signupMarker(env, "ida@example.test"))).claimSignup("user_grant_retry");
    addresses.user_grant_retry = ["ida@example.test"];
    expect(await balance("user_grant_retry")).toBe(SIGNUP_UNITS);
  });

  // An account whose ledger had its grant before grants were counted per mailbox.
  const older = (user: string) => env.CREDITS.get(env.CREDITS.idFromName(user)).open(true);

  it("counts an older account's mailboxes the next time it is used, asking Clerk once, and leaves its ledger as it was", async () => {
    await older("user_grant_old");
    addresses.user_grant_old = ["fay@example.test", "fay@home.test"];
    expect(await balance("user_grant_old")).toBe(SIGNUP_UNITS);
    const later = Date.now() + 61 * 60_000;
    const now = vi.spyOn(Date, "now").mockImplementation(() => later);
    expect(await balance("user_grant_old")).toBe(SIGNUP_UNITS);
    now.mockRestore();
    expect(reads).toEqual(["user_grant_old"]);
    for (const [user, address] of [["user_grant_old_tag", "fay+2@example.test"], ["user_grant_old_home", "Fay@home.test"]]) {
      addresses[user] = [address];
      expect(await balance(user)).toBe(0);
    }
  });

  it("leaves an older account's mailbox with whoever was counted first", async () => {
    addresses.user_grant_gwen = ["gwen@example.test"];
    expect(await balance("user_grant_gwen")).toBe(SIGNUP_UNITS);
    await older("user_grant_old_gwen");
    addresses.user_grant_old_gwen = ["gwen+old@example.test"];
    expect(await balance("user_grant_old_gwen")).toBe(SIGNUP_UNITS);
    const mark = env.CREDITS.get(env.CREDITS.idFromName(await signupMarker(env, "gwen@example.test")));
    expect(await mark.claimSignup("user_grant_gwen")).toBe(true);
  });

  it("doesn't count the mailboxes of an older account that had no grant", async () => {
    await env.CREDITS.get(env.CREDITS.idFromName("user_grant_old_none")).open(false);
    addresses.user_grant_old_none = ["hugo@example.test"];
    expect(await balance("user_grant_old_none")).toBe(0);
    expect(reads).toEqual([]);
  });

  it("keeps an older account working while Clerk fails or knows no address, and counts its mailbox an hour later", async () => {
    await older("user_grant_old_down");
    addresses.user_grant_old_down = ["ines@example.test"];
    const now = vi.spyOn(Date, "now");
    const start = Date.now();
    clerkUp = false;
    expect(await balance("user_grant_old_down")).toBe(SIGNUP_UNITS);
    clerkUp = true;
    // Not on every request: the next try waits.
    expect(await balance("user_grant_old_down")).toBe(SIGNUP_UNITS);
    expect(reads).toEqual(["user_grant_old_down"]);
    addresses.user_grant_old_down = [];
    now.mockImplementation(() => start + 61 * 60_000);
    expect(await balance("user_grant_old_down")).toBe(SIGNUP_UNITS);
    addresses.user_grant_old_down = ["ines@example.test"];
    now.mockImplementation(() => start + 122 * 60_000);
    expect(await balance("user_grant_old_down")).toBe(SIGNUP_UNITS);
    expect(reads.length).toBe(3);
    now.mockRestore();
    addresses.user_grant_old_down_again = ["ines+2@example.test"];
    expect(await balance("user_grant_old_down_again")).toBe(0);
  });

  it("doesn't keep an older account waiting for a slow Clerk, and still counts its mailbox when Clerk answers", async () => {
    await older("user_grant_old_slow");
    addresses.user_grant_old_slow = ["jan@example.test"];
    let release!: () => void;
    holds.user_grant_old_slow = new Promise<void>((r) => { release = r; });
    try {
      expect(await balance("user_grant_old_slow")).toBe(SIGNUP_UNITS);
    } finally {
      release();
    }
    const old = env.CREDITS.get(env.CREDITS.idFromName("user_grant_old_slow"));
    await vi.waitFor(async () => expect(await old.signupState()).toBe("settled"));
    addresses.user_grant_old_slow_again = ["jan+2@example.test"];
    expect(await balance("user_grant_old_slow_again")).toBe(0);
  }, 4_000);

  it("asks Clerk about an account that hasn't started only as often as the limit allows", async () => {
    const keys: string[] = [];
    let allow = true;
    const limited = { ...env, ROOMS_RL: { limit: async ({ key }: { key: string }) => (keys.push(key), { success: allow }) } } as unknown as Env;
    addresses.user_grant_limited = [];
    expect(await balance("user_grant_limited", limited)).toBe(409);
    allow = false;
    expect(await balance("user_grant_limited", limited)).toBe(429);
    expect(reads).toEqual(["user_grant_limited"]);
    allow = true;
    addresses.user_grant_limited = ["kai@example.test"];
    expect(await balance("user_grant_limited", limited)).toBe(SIGNUP_UNITS);
    // An account that has started isn't limited, nor counted.
    allow = false;
    expect(await balance("user_grant_limited", limited)).toBe(SIGNUP_UNITS);
    expect(new Set(keys)).toEqual(new Set(["credits-start:user_grant_limited"]));
    expect(keys.length).toBe(3);
  });

  it("is given back only by the account that claimed it", async () => {
    const mark = env.CREDITS.get(env.CREDITS.idFromName(await signupMarker(env, "jo@example.test")));
    expect(await mark.claimSignup("user_grant_jo")).toBe(true);
    await mark.releaseSignup("user_grant_other_jo");
    expect(await mark.claimSignup("user_grant_other_jo")).toBe(false);
    await mark.releaseSignup("user_grant_jo");
    expect(await mark.claimSignup("user_grant_other_jo")).toBe(true);
  });

  it("names each mailbox's record by a hash, never the address", async () => {
    // HMAC-SHA-256 of "ab@gmail.com" under the tests' SIGNUP_MAILBOX_KEY, from
    // `printf %s ab@gmail.com | openssl dgst -sha256 -hmac test-signup-mailbox-key`.
    const ab = "signup-mailbox:d941ec5f5bfa4cc55d4f92ab2a05bc2fe5b3735cf4e81b7d1621458d4586b143";
    expect(await signupMarker(env, "A.B+c@GMail.com")).toBe(ab);
    expect(await signupMarker(env, "ab@googlemail.com")).toBe(ab);
  });

  it("isn't given without the relay's mailbox key, which the log names, and is decided once it is set", async () => {
    addresses.user_grant_nokey = ["kim@example.test"];
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const keyless = { ...env, SIGNUP_MAILBOX_KEY: undefined } as unknown as Env;
    expect(await balance("user_grant_nokey", keyless)).toBe(503);
    expect(logged).toHaveBeenCalledWith("sign-up grant refused: SIGNUP_MAILBOX_KEY is not set");
    expect(reads).toEqual([]);
    expect(await env.CREDITS.get(env.CREDITS.idFromName("user_grant_nokey")).started()).toBe(false);
    expect(await balance("user_grant_nokey")).toBe(SIGNUP_UNITS);
  });

  it("counts mailboxes as they deliver", () => {
    expect(mailbox("A.B+c@GMail.com")).toBe("ab@gmail.com");
    expect(mailbox("a.b@googlemail.com")).toBe("ab@gmail.com");
    expect(mailbox("A.B+c@Example.test")).toBe("a.b@example.test");
    expect(mailbox("J\u030c@example.test")).toBe(mailbox("\u01f0@example.test"));
    expect(mailbox("a.b@gmail.com.")).toBe("ab@gmail.com");
  });
});
