import { env, runInDurableObject } from "cloudflare:test";
import { importPKCS8, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import worker, { type Env } from "../src/index";
import { signupMarker } from "../src/creditAccount";
import { LOG_SCHEMA, logTables } from "../src/projectLog";
import logSource from "../src/projectLog.ts?raw";

const partner = "spk_test_fake_partner";
const secret = "sk_test_fake_clerk_secret";
let settings: Env;
let bearer: string;
let sparkleStatus = 204;
let clerkStatus = 200;
let cfStatus = 200;
let clerkReadable = true;
let mailDomain = "example.test";
let clerkBanned = false;
const seen: { url: string; method: string; headers: Headers }[] = [];

beforeEach(async () => {
  settings = { ...env, SPARKLE_PARTNER_KEY: partner, CLERK_SECRET_KEY: secret, CLERK_API_URL: "https://api.clerk.test", ROOMS_RL: { limit: async () => ({ success: true }) } } as Env;
  sparkleStatus = 204;
  clerkStatus = 200;
  cfStatus = 200;
  clerkReadable = true;
  mailDomain = "example.test";
  clerkBanned = false;
  seen.length = 0;
  // Durable Object storage outlives a test here; each starts with no previews.
  const me = env.CREDITS.get(env.CREDITS.idFromName("user_me"));
  // Independent cases share this fake subject; deletion markers remain permanent in service.
  await runInDurableObject(me, (_, state) => { state.storage.sql.exec("DELETE FROM purchase_state"); });
  await me.clearDeploys();
  await me.setDeployBlocked(false);
  // Started with the sign-up grant, as every route but deletion starts it, so deletion reads Clerk
  // for the mailboxes to claim whichever test runs first.
  await me.open(true);
  bearer = await new SignJWT({ client_id: env.CLERK_AUDIENCE })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
    .setSubject("user_me").setIssuer(env.CLERK_ISSUER).setExpirationTime("1h")
    .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input));
    seen.push({ url: url.href, method: init?.method ?? "GET", headers: new Headers(init?.headers) });
    // Cloudflare's API is the deploy code's own client; the checks below are for Sparkle and Clerk.
    if (url.origin === "https://cf.test") return cfStatus === 200 ? Response.json({ success: true, result: null }) : new Response(null, { status: cfStatus });
    // Clerk's read of the person (`profile`, as every route reads it), for the mailboxes their
    // sign-up grant is marked against.
    if (url.origin === "https://api.clerk.test" && (init?.method ?? "GET") === "GET" && url.pathname.startsWith("/v1/users/")) {
      const id = decodeURIComponent(url.pathname.slice("/v1/users/".length));
      if (!clerkReadable) return new Response(null, { status: 503 });
      return clerkStatus === 404 ? new Response(null, { status: 404 }) : Response.json({
        id, primary_email_address_id: "e1", banned: clerkBanned,
        email_addresses: [{ id: "e1", email_address: `${id}@${mailDomain}`, verification: { status: "verified" } }],
      });
    }
    expect(new Request(input, init).redirect).toBe("manual");
    const status = url.origin === "https://sparkle.test" ? sparkleStatus : url.origin === "https://api.clerk.test" ? clerkStatus : 599;
    // Upstream bodies carry both secrets, so a leak shows up in the response text.
    return new Response(status === 204 ? null : `${partner} ${secret}`, { status });
  });
});
afterEach(() => vi.restoreAllMocks());

const listed = (auth = bearer) => worker.fetch(new Request("https://relay.test/api/account/projects?user=user_victim", { headers: { authorization: `Bearer ${auth}` } }), settings);

/** Deletes the account as an app does, naming every project it was told goes with it, or `erases`. */
async function call(auth = bearer, method = "DELETE", erases?: unknown) {
  const shown = erases ?? (method === "DELETE" ? (await (await listed(auth)).json<{ projects?: { project: string }[] }>()).projects?.map((p) => p.project) : undefined);
  // The query names someone else: the route must ignore it and act on the token's subject.
  return worker.fetch(new Request("https://relay.test/api/account?user=user_victim", {
    method, headers: { authorization: `Bearer ${auth}` }, ...(shown !== undefined && method !== "GET" && { body: JSON.stringify({ erases: shown }) }),
  }), settings);
}

describe("DELETE /api/account", () => {
  it("keeps a permanent credit closure when a deleted person's token or purchase is retried", async () => {
    const account = env.CREDITS.get(env.CREDITS.idFromName("user_me"));
    const facts = { order: "01ARZ3NDEKTSV4RRFFQ69G5F01", buyer: "user_me", issuer: env.CLERK_ISSUER,
      merchant: "acct_testmerchant", mode: "test" as const, catalog: "packs_v1", pack: "credits_1000", price: "price_test",
      tax_behavior: "exclusive" as const, amount_minor: 1000, currency: "usd" as const, credit_units: 1_000_000_000 };
    expect((await account.createPurchaseOrder(facts)).ok).toBe(true);
    expect((await call()).status).toBe(204);
    const stale = await worker.fetch(new Request("https://relay.test/api/credits", { headers: { authorization: `Bearer ${bearer}` } }), settings);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toEqual({ error: "account_closed" });
    expect(await account.applyPurchase({ order: facts.order, session: "cs_test_deleted", payment_intent: "pi_deleted", mode: "test",
      catalog: facts.catalog, pack: facts.pack, amount_minor: facts.amount_minor, currency: facts.currency, credit_units: facts.credit_units })).toEqual({ ok: false, error: "account_closed" });
    const balance = (await account.account()).balance_units;
    await account.open(true);
    expect((await account.account()).balance_units).toBe(balance);
    expect(await account.signupState()).toBe("closed");
  });

  it("does not start deletion when its permanent credit marker cannot be saved", async () => {
    const account = env.CREDITS.get(env.CREDITS.idFromName("user_me"));
    await runInDurableObject(account, (_, state) => {
      state.storage.sql.exec("CREATE TRIGGER fail_account_close BEFORE INSERT ON purchase_state BEGIN SELECT RAISE(ABORT, 'test storage failure'); END");
    });
    try {
      const response = await call();
      expect(response.status).toBe(502);
      expect(await response.json()).toEqual({ error: "account_deletion_failed" });
      expect(seen).toEqual([]);
      expect(await account.closed()).toBe(false);
    } finally {
      await runInDurableObject(account, (_, state) => { state.storage.sql.exec("DROP TRIGGER fail_account_close"); });
    }
  });

  const withPreviews = async () => {
    settings = { ...settings, CLOUDFLARE_ACCOUNT_ID: "acct", CLOUDFLARE_DEPLOY_TOKEN: "cf_token", CLOUDFLARE_API_URL: "https://cf.test/client/v4" } as Env;
    const account = env.CREDITS.get(env.CREDITS.idFromName("user_me"));
    for (const p of ["site-a", "site-b"]) expect((await account.reserveDeploy(p, "2026-12-15")).ok).toBe(true);
    return account;
  };

  it("takes the person's previews down and forgets their deploy state before deleting their Clerk user", async () => {
    const account = await withPreviews();
    expect((await call()).status).toBe(204);
    const order = seen.map((r) => `${r.method} ${new URL(r.url).origin}`);
    expect(order).toEqual(["DELETE https://sparkle.test", "DELETE https://cf.test", "DELETE https://cf.test", "GET https://api.clerk.test", "DELETE https://api.clerk.test"]);
    expect(await account.liveDeploys()).toEqual([]);
    expect(await runInDurableObject(account, (_, state) => state.storage.get("deploys_today")), "the day's count is forgotten").toBeUndefined();
    expect(await account.reserveDeploy("site-c", "2026-12-15"), "deploys stay blocked after deletion").toEqual({ ok: false, error: "blocked" });
  });

  it("revokes the person's node keys before deleting their Clerk user", async () => {
    const hub = env.NODES.get(env.NODES.idFromName("user_me"));
    await hub.challenge();
    await runInDurableObject(hub, (_, state) => void state.storage.sql.exec("INSERT INTO nodes (id, key, machine, name, paired) VALUES ('n-0000000000000001', 'k', 'mac-000000000001', 'Mac', 1)"));
    expect((await call()).status).toBe(204);
    expect((await hub.list()).map((n) => n.revoked?.reason)).toEqual(["account_deleted"]);
  });

  const owner = async (address: string) => runInDurableObject(
    env.CREDITS.get(env.CREDITS.idFromName(await signupMarker(env, address))),
    (_, state) => state.storage.get<string>("signup_owner"),
  );

  it("claims the mailboxes of a ledger granted before grants were claimed, so a new account there gets none", async () => {
    mailDomain = "claimed.test";
    expect(await owner("user_me@claimed.test")).toBeUndefined();
    expect((await call()).status).toBe(204);
    expect(await owner("user_me@claimed.test")).toBe("user_me");
  });

  it("claims them for a banned or locked person too", async () => {
    mailDomain = "banned.test";
    clerkBanned = true;
    expect((await call()).status).toBe(204);
    expect(await owner("user_me@banned.test")).toBe("user_me");
  });

  it("claims nothing for a ledger that had no sign-up grant, and doesn't ask Clerk for it", async () => {
    await env.CREDITS.get(env.CREDITS.idFromName("user_ungranted")).open(false);
    const ungranted = await new SignJWT({ client_id: env.CLERK_AUDIENCE })
      .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
      .setSubject("user_ungranted").setIssuer(env.CLERK_ISSUER).setExpirationTime("1h")
      .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
    expect((await call(ungranted)).status).toBe(204);
    expect(await owner("user_ungranted@example.test")).toBeUndefined();
    expect(seen.filter((r) => r.url.startsWith("https://api.clerk.test")).map((r) => r.method)).toEqual(["DELETE"]);
  });

  it("still deletes the account when the relay has no key to name their mailboxes' records by, and says so", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    settings = { ...settings, SIGNUP_MAILBOX_KEY: undefined } as Env;
    expect((await call()).status).toBe(204);
    expect(seen.filter((r) => r.url.startsWith("https://api.clerk.test")).map((r) => r.method)).toEqual(["DELETE"]);
    expect(logged).toHaveBeenCalledWith("account deletion: SIGNUP_MAILBOX_KEY is not set, so no sign-up mark is kept for its mailboxes");
  });

  it("keeps the Clerk user when Clerk can't say which mailboxes are theirs", async () => {
    clerkReadable = false;
    expect(await (await call()).text()).toBe('{"error":"account_deletion_failed"}');
    expect(seen.filter((r) => r.url.startsWith("https://api.clerk.test")).map((r) => r.method)).toEqual(["GET"]);
  });

  it("keeps the Clerk user when previews are live but deploys aren't configured", async () => {
    await withPreviews();
    settings = { ...settings, CLOUDFLARE_DEPLOY_TOKEN: undefined } as Env;
    expect(await (await call()).text()).toBe('{"error":"previews_takedown_failed"}');
    expect(seen.some((r) => r.url.startsWith("https://api.clerk.test"))).toBe(false);
  });

  it("calls no Cloudflare API for a person with no previews, and still deletes them", async () => {
    expect((await call()).status).toBe(204);
    expect(seen.some((r) => r.url.startsWith("https://cf.test"))).toBe(false);
    expect(seen.at(-1)!.url).toBe("https://api.clerk.test/v1/users/user_me");
  });

  it("keeps the Clerk user when a preview can't be taken down, so a retry finishes", async () => {
    const account = await withPreviews();
    cfStatus = 500;
    const response = await call();
    expect(response.status).toBe(502);
    expect(await response.text()).toBe('{"error":"previews_takedown_failed"}');
    expect(seen.some((r) => r.url.startsWith("https://api.clerk.test"))).toBe(false);
    expect(await account.liveDeploys()).toEqual(["site-a", "site-b"]);
    cfStatus = 200;
    expect((await call()).status).toBe(204);
  });

  it("erases what hosted apps keep for the person, and stops before Clerk when an app can't", async () => {
    const account = env.CREDITS.get(env.CREDITS.idFromName("user_me"));
    const app = `ydp-${"e".repeat(20)}`, meter = env.DEPLOY_METERS.get(env.DEPLOY_METERS.idFromName(app));
    await account.noteAppData(app);
    await runInDurableObject(meter, (_, state) => state.storage.put({ "app_index:user_me": {}, "app_value:user_me:words": "1", "app_value:user_other:words": "2" }));
    const meters = env.DEPLOY_METERS;
    settings.DEPLOY_METERS = { idFromName: (name: string) => meters.idFromName(name), get: () => ({ eraseAppData: async () => { throw new Error("down"); } }) } as unknown as Env["DEPLOY_METERS"];
    const refused = await call();
    expect([refused.status, await refused.json()]).toEqual([502, { error: "app_data_failed" }]);
    expect(seen.some((r) => r.url.startsWith("https://api.clerk.test"))).toBe(false);
    expect(await account.appDataNames()).toEqual([app]);
    settings.DEPLOY_METERS = meters;
    expect((await call()).status).toBe(204);
    expect(await runInDurableObject(meter, async (_, state) => [...(await state.storage.list({ prefix: "app_" })).keys()])).toEqual(["app_value:user_other:words"]);
    expect(await account.appDataNames()).toEqual([]);
    expect(await account.noteAppData(app)).toBe(false);
  });

  it("purges the verified person's Memory before deleting their Clerk user", async () => {
    const response = await call();
    expect(response.status).toBe(204);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(seen.map((r) => [r.method, r.url])).toEqual([
      ["DELETE", "https://sparkle.test/public/v1/partner/members/user_me"],
      ["GET", "https://api.clerk.test/v1/users/user_me"],
      ["DELETE", "https://api.clerk.test/v1/users/user_me"],
    ]);
    expect(seen[0].headers.get("x-api-key")).toBe(partner);
    expect(seen[1].headers.get("authorization")).toBe(`Bearer ${secret}`);
    expect(seen[2].headers.get("authorization")).toBe(`Bearer ${secret}`);
  });

  it("refuses forged tokens, other methods and exhausted quotas without calling anyone", async () => {
    expect((await call("forged")).status).toBe(401);
    expect((await call(bearer, "POST")).status).toBe(405);
    settings.ROOMS_RL = { limit: async () => ({ success: false }) };
    expect((await call()).status).toBe(429);
    expect(seen).toHaveLength(0);
  });

  it("is unavailable without the Clerk secret", async () => {
    settings.CLERK_SECRET_KEY = undefined;
    const response = await call();
    expect(response.status).toBe(503);
    expect(await response.text()).toBe('{"error":"account_deletion_unavailable"}');
    expect(seen).toHaveLength(0);
  });

  describe("without the Sparkle partner key", () => {
    const operation = "01JZZZZZZZZZZZZZZZZZZZZZZZ";
    /** A signed-in person of the test's own, since a credit ledger outlives a test here. */
    const personOf = async (user: string) => {
      const token = await new SignJWT({ client_id: env.CLERK_AUDIENCE })
        .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
        .setSubject(user).setIssuer(env.CLERK_ISSUER).setExpirationTime("1h")
        .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
      // Opened with the signup grant, as creditAccount.ts does; an account nothing opened has no credits.
      const credits = env.CREDITS.get(env.CREDITS.idFromName(user));
      await credits.open(true);
      return { token, credits, nodes: env.NODES.get(env.NODES.idFromName(user)) };
    };
    const pair = async (nodes: ReturnType<typeof env.NODES.get>) => {
      await nodes.challenge();
      await runInDurableObject(nodes, (_, state) => void state.storage.sql.exec("INSERT INTO nodes (id, key, machine, name, paired) VALUES ('n-0000000000000001', 'k', 'mac-000000000001', 'Mac', 1)"));
    };
    beforeEach(() => { settings.SPARKLE_PARTNER_KEY = undefined; });

    it("deletes a person whose Memory was never funded, and asks Sparkle nothing", async () => {
      const { token, credits, nodes } = await personOf("user_never_funded");
      // Other credit spending isn't Memory: the signup grant and a read-aloud charge are in the ledger.
      expect((await credits.debit({ operation: "speech:1", amount_units: 1, feature: "read_aloud" })).ok).toBe(true);
      await pair(nodes);
      expect((await call(token)).status).toBe(204);
      // Clerk is read for the mailboxes their sign-up grant is marked against, then deletes them.
      expect(seen.map((r) => `${r.method} ${r.url}`)).toEqual(["GET https://api.clerk.test/v1/users/user_never_funded", "DELETE https://api.clerk.test/v1/users/user_never_funded"]);
      expect(await owner("user_never_funded@example.test")).toBe("user_never_funded");
      expect((await nodes.list()).map((n) => n.revoked?.reason), "the rest is still deleted").toEqual(["account_deleted"]);
    });

    it("refuses when the credit ledger can't be read, before deleting anything", async () => {
      const { token, nodes } = await personOf("user_unread_ledger");
      await pair(nodes);
      settings.CREDITS = { idFromName: () => "id", get: () => ({ memoryEverFunded: async () => { throw new Error("unavailable"); } }) } as never;
      const response = await call(token);
      expect(response.status).toBe(503);
      expect(await response.text()).toBe('{"error":"account_deletion_unavailable"}');
      expect(seen).toHaveLength(0);
      expect((await nodes.list()).map((n) => n.revoked), "nothing was deleted").toEqual([undefined]);
    });

    it("refuses a person whose Memory was ever funded, before deleting anything", async () => {
      const { token, credits, nodes } = await personOf("user_funded");
      await pair(nodes);
      // Sparkle fails, so the authorization stops after its hold: a member may exist there already.
      sparkleStatus = 500;
      expect(await credits.authorizeMemory("user_funded", operation, 20)).toEqual({ error: "memory_unavailable" });
      seen.length = 0;
      const response = await call(token);
      expect(response.status).toBe(503);
      expect(await response.text()).toBe('{"error":"account_deletion_unavailable"}');
      expect(seen).toHaveLength(0);
      expect((await nodes.list()).map((n) => n.revoked), "nothing was deleted").toEqual([undefined]);
    });
  });

  it.each([500, 307])("leaves the Clerk user alone when the Memory purge returns HTTP %i, and redacts the upstream body", async (status) => {
    sparkleStatus = status;
    const response = await call();
    expect(response.status).toBe(502);
    expect(await response.text()).toBe('{"error":"memory_purge_failed"}');
    expect(seen.some((r) => r.url.startsWith("https://api.clerk.test"))).toBe(false);
  });

  it.each([500, 307])("can retry Clerk HTTP %i and treats an already deleted user as done", async (status) => {
    clerkStatus = status;
    const first = await call();
    expect(first.status).toBe(502);
    expect(await first.text()).toBe('{"error":"account_deletion_failed"}');
    clerkStatus = 404;
    expect((await call()).status).toBe(204);
    expect(seen.map((r) => new URL(r.url).origin)).toEqual([
      "https://sparkle.test", "https://api.clerk.test", "https://api.clerk.test", "https://sparkle.test", "https://api.clerk.test", "https://api.clerk.test",
    ]);
  });

  it("treats a Sparkle member that is already gone as purged, first time or on a retry", async () => {
    sparkleStatus = 404;
    expect((await call()).status).toBe(204);
    expect(seen.map((r) => new URL(r.url).origin)).toEqual(["https://sparkle.test", "https://api.clerk.test", "https://api.clerk.test"]);
    // A retry after Clerk failed finds the member it already removed.
    seen.length = 0;
    sparkleStatus = 204;
    clerkStatus = 500;
    expect((await call()).status).toBe(502);
    sparkleStatus = 404;
    clerkStatus = 200;
    expect((await call()).status).toBe(204);
    expect(seen.map((r) => new URL(r.url).origin)).toEqual([
      "https://sparkle.test", "https://api.clerk.test", "https://api.clerk.test", "https://sparkle.test", "https://api.clerk.test", "https://api.clerk.test",
    ]);
  });

  describe("shared item links", () => {
    const directory = () => env.DIRECTORY.get(env.DIRECTORY.idFromName("user_me"));
    // A room of the person's: listed in their directory (`claim`) and set up (`init`), or not.
    const owned = async ({ claim = true, init = true } = {}) => {
      const room = crypto.randomUUID().replaceAll("-", "");
      const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
      const setUp = () => stub.init("org_me", "user_me", { role: "org:admin", name: "Me", email: "me@example.com", issuer: env.CLERK_ISSUER }, "project", room, true);
      if (claim) expect(await directory().claimRoom(room, "org_me", "project", 1_000)).toBe(true);
      if (init) await setUp();
      const at = (id: string) => `https://relay.test/shares/${id.repeat(32)}`;
      const publish = (id: string) => stub.fetch(at(id), {
        method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify({ visibility: "anyone", level: "floor", sealed: "A".repeat(40) }),
      });
      const read = (id: string) => stub.fetch(at(id)).then((r) => r.status);
      return { room, stub, setUp, at, publish, read };
    };
    // The deletion marker outlives a test here, like the rest of Durable Object storage.
    beforeEach(() => runInDurableObject(directory(), (_, state) => state.storage.delete("account_deleted")));

    /** Puts a task and a message in the project's log, as its creator. */
    const logged = async (r: Awaited<ReturnType<typeof owned>>) => {
      const write = (path: string, body: Record<string, unknown>) => r.stub.fetch(`https://relay.test/project${path}`, {
        method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify({ id: crypto.randomUUID(), ...body }),
      }).then((res) => res.status);
      expect(await write("/import", { tasks: [{ id: "t-1", title: "the secret plan" }] })).toBe(200);
      expect(await write("/messages", { text: "between us" })).toBe(201);
      return () => r.stub.fetch("https://relay.test/project/tasks", { headers: { authorization: `Bearer ${bearer}` } }).then((res) => res.status);
    };
    /** Every table the room has. */
    const all = (r: { stub: DurableObjectStub }) => runInDurableObject(r.stub, (_, state) =>
      state.storage.sql.exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_cf\\_%' ESCAPE '\\' AND name != 'sqlite_sequence'").toArray().map((t) => t.name).sort());
    /** The log's tables the room has. */
    const tables = async (r: { stub: DurableObjectStub }) => (await all(r)).filter((t) => logTables().includes(t));

    const keyTables = ["room_keys", "epochs", "device_chain", "chain_revocations", "chain_domains"] as const;
    const keyCounts = (r: { stub: DurableObjectStub }) => runInDurableObject(r.stub, (_, state) =>
      keyTables.map((table) => state.storage.sql.exec<{ n: number }>(`SELECT count(*) AS n FROM ${table}`).one().n));
    const seedKeys = async (r: { stub: DurableObjectStub }, member = "user_me") => {
      await runInDurableObject(r.stub, (_, state) => {
        // Optional metadata schema from PR #2786; current rooms need not have it.
        state.storage.sql.exec("CREATE TABLE IF NOT EXISTS chain_domains (member TEXT PRIMARY KEY, domain TEXT NOT NULL)");
        state.storage.sql.exec("INSERT INTO chain_domains VALUES (?, 'example.com')", member);
        state.storage.sql.exec("INSERT INTO room_keys VALUES (0, ?, 'device', 'wrapped', 'signer', 'signature', 0, 1)", member);
        state.storage.sql.exec("INSERT INTO epochs VALUES (0, 'announcement', 0)");
        state.storage.sql.exec("INSERT INTO device_chain VALUES (?, 'device', 'statement', 'signature', 'signer', NULL, 0, 1)", member);
        state.storage.sql.exec("INSERT INTO chain_revocations VALUES (?, 'device', 'revocation', 0)", member);
      });
      expect(await keyCounts(r), "the room holds every kind of key data").toEqual([1, 1, 1, 1, 1]);
    };
    const keyRead = (r: { stub: DurableObjectStub }, path: string) => r.stub.fetch(`https://relay.test${path}`, {
      headers: { authorization: `Bearer ${bearer}` },
    });

    it("erase every room key table when its owner deletes their account", async () => {
      const r = await owned();
      await seedKeys(r);
      for (const path of ["/keys", "/epochs", "/chain"]) expect((await keyRead(r, path)).status).toBe(200);
      expect((await call()).status).toBe(204);
      expect(await keyCounts(r)).toEqual([0, 0, 0, 0, 0]);
      for (const path of ["/keys", "/epochs", "/chain"]) {
        const res = await keyRead(r, path);
        expect(res.status, path).toBe(404);
        expect(await res.json()).toEqual({ error: "not_found" });
      }
    });

    it("erase room key data lazily when the deleted owner's directory never listed the room", async () => {
      const r = await owned({ claim: false });
      await seedKeys(r);
      expect((await call()).status).toBe(204);
      expect(await keyCounts(r), "the deletion did not reach the unlisted room yet").toEqual([1, 1, 1, 1, 1]);
      expect((await keyRead(r, "/keys")).status).toBe(404);
      expect(await keyCounts(r)).toEqual([0, 0, 0, 0, 0]);
    });

    it.each(["/keys", "/epochs", "/chain"])("erase leftover room key data on %s in a room closed before cleanup existed", async (path) => {
      const r = await owned();
      await seedKeys(r);
      await runInDurableObject(r.stub, (_, state) => void state.storage.sql.exec("INSERT INTO meta VALUES ('shares_closed', '1')"));
      const res = await keyRead(r, path);
      expect(res.status).toBe(404);
      expect(await res.json()).toEqual({ error: "not_found" });
      expect(await keyCounts(r)).toEqual([0, 0, 0, 0, 0]);
    });

    it("delete a video's chunks at once, in a room the directory doesn't list too", async () => {
      const r = await owned({ claim: false });
      const at = `https://relay.test/videos/${"d".repeat(32)}`;
      const headers = { authorization: `Bearer ${bearer}` };
      const sent = (sub: string, method: string, body: BodyInit) => r.stub.fetch(at + sub, { method, headers, body }).then((res) => res.status);
      expect(await sent("", "POST", JSON.stringify({ visibility: "anyone", sealed: "A".repeat(40), bytes: 5 }))).toBe(201);
      expect(await sent("/chunks/0", "PUT", new Uint8Array(33))).toBe(204);
      const stored = async () => (await env.VIDEOS.list({ prefix: `videos/${r.stub.id}/` })).objects.length;
      expect(await stored()).toBe(1);
      expect((await directory().rooms()).some(({ room }) => room === r.room), "the directory doesn't list it").toBe(false);
      expect((await call()).status).toBe(204);
      expect(await stored()).toBe(0);
      expect(await directory().videoRooms()).toEqual([]);
    });

    it("erase the project's server log before the Clerk user is deleted, and it isn't made again", async () => {
      const r = await owned();
      // The room's own tables, before the log makes any.
      const room = await all(r);
      const read = await logged(r);
      expect(await read()).toBe(200);
      expect(await tables(r)).toEqual(logTables().sort());
      expect((await call()).status).toBe(204);
      expect(await tables(r)).toEqual([]);
      // The room's own tables stay, for everyone else in it.
      expect(await all(r)).toEqual(room);
      // The deleted person's access token can still be within its lifetime.
      expect(await read()).toBe(404);
      expect(await tables(r)).toEqual([]);
    });

    it("don't make the log again for a write already under way when the account goes", async () => {
      const r = await owned();
      const read = await logged(r);
      let send!: ReadableStreamDefaultController<Uint8Array>;
      const body = new ReadableStream<Uint8Array>({ start: (c) => { send = c; } });
      const writing = r.stub.fetch("https://relay.test/project/messages", {
        method: "POST", headers: { authorization: `Bearer ${bearer}` }, body, duplex: "half",
      } as RequestInit);
      // The write is past its first check and waits for its body.
      send.enqueue(new TextEncoder().encode(JSON.stringify({ id: crypto.randomUUID(), text: "said too late" })));
      expect((await call()).status).toBe(204);
      send.close();
      expect((await writing).status).toBe(404);
      expect(await read()).toBe(404);
      expect(await tables(r)).toEqual([]);
    });

    it("erase the server log of a room the directory doesn't list, the first time it is asked for", async () => {
      // Written straight to the room, with no id for it to list itself by.
      const r = await owned({ claim: false });
      const read = await logged(r);
      expect((await call()).status).toBe(204);
      expect(await read()).toBe(404);
      expect(await tables(r)).toEqual([]);
    });

    it("are named with how many people lose each, and nothing goes until every one is confirmed", async () => {
      const r = await owned(), quiet = await owned();
      const read = await logged(r);
      await runInDurableObject(r.stub, (_, state) => {
        for (const [id, admitted] of [["user_a", 1], ["user_b", 1], ["user_waiting", 0]] as const)
          state.storage.sql.exec("INSERT INTO members (id, admitted, created) VALUES (?, ?, 0)", id, admitted);
      });
      const { projects } = await (await listed()).json<{ projects: { project: string; people: number }[] }>();
      expect(projects.find((p) => p.project === r.room)).toEqual({ project: r.room, name: null, people: 2 });
      expect(projects.some((p) => p.project === quiet.room), "a project with no log loses nothing").toBe(false);
      seen.length = 0;
      const others = projects.map((p) => p.project).filter((p) => p !== r.room);
      for (const erases of [{}, "all", others]) {
        const res = await call(bearer, "DELETE", erases);
        expect([res.status, await res.json()]).toEqual([409, { error: "projects_not_confirmed" }]);
      }
      expect(seen, "refused before Memory, previews or Clerk").toEqual([]);
      expect(await read()).toBe(200);
      expect((await call(bearer, "DELETE", [...others, r.room])).status).toBe(204);
      expect(await read()).toBe(404);
    });

    it("are named when the log is from before it kept requests", async () => {
      const r = await owned();
      await runInDurableObject(r.stub, (_, state) => {
        state.storage.sql.exec("CREATE TABLE events (seq INTEGER PRIMARY KEY AUTOINCREMENT, at INTEGER NOT NULL, by TEXT NOT NULL, agent TEXT, kind TEXT NOT NULL, ref TEXT NOT NULL, data TEXT NOT NULL)");
        state.storage.sql.exec("INSERT INTO events (at, by, kind, ref, data) VALUES (0, 'user_me', 'task', 't-1', '{}')");
      });
      expect((await (await listed()).json<{ projects: { project: string }[] }>()).projects.map((p) => p.project)).toContain(r.room);
    });

    it("list a room made before quotas once its log is written", async () => {
      const r = await owned({ claim: false });
      const write = (headers: Record<string, string>) => r.stub.fetch("https://relay.test/project/messages", {
        method: "POST", headers: { authorization: `Bearer ${bearer}`, ...headers }, body: JSON.stringify({ id: crypto.randomUUID(), text: "hi" }),
      });
      // A made-up id in the header lists nothing, and doesn't stop the real one.
      await write({ "x-yoke-room": "f".repeat(32) });
      expect((await directory().rooms()).some((x) => x.room === r.room || x.room === "f".repeat(32))).toBe(false);
      const through = await worker.fetch(new Request(`https://relay.test/api/projects/${r.room}/messages`, {
        method: "POST", headers: { authorization: `Bearer ${bearer}`, "x-yoke-room": "f".repeat(32) }, body: JSON.stringify({ id: crypto.randomUUID(), text: "hi" }),
      }), settings);
      expect(through.status).toBe(201);
      expect((await (await listed()).json<{ projects: { project: string }[] }>()).projects.map((p) => p.project)).toContain(r.room);
    });

    it("list a room made before quotas when its log is only read", async () => {
      const r = await owned({ claim: false });
      // Written with no room header, as before rooms were listed: the log is there, the list doesn't know it.
      expect((await r.stub.fetch("https://relay.test/project/messages", {
        method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify({ id: crypto.randomUUID(), text: "hi" }),
      })).status).toBe(201);
      expect((await directory().rooms()).some((x) => x.room === r.room)).toBe(false);
      const projects = async () => (await (await listed()).json<{ projects: { project: string }[] }>()).projects.map((p) => p.project);
      expect(await projects()).not.toContain(r.room);
      // Someone signed in who isn't let in reads nothing, and their read lists nothing.
      const stranger = await new SignJWT({ client_id: env.CLERK_AUDIENCE })
        .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
        .setSubject("user_stranger").setIssuer(env.CLERK_ISSUER).setExpirationTime("1h")
        .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
      const theirs = await worker.fetch(new Request(`https://relay.test/api/projects/${r.room}/channels`, { headers: { authorization: `Bearer ${stranger}` } }), settings);
      expect(theirs.status).toBe(403);
      expect(await projects()).not.toContain(r.room);
      const read = await worker.fetch(new Request(`https://relay.test/api/projects/${r.room}/channels`, { headers: { authorization: `Bearer ${bearer}` } }), settings);
      expect(read.status).toBe(200);
      expect(await projects()).toContain(r.room);
      expect((await call(bearer, "DELETE", [])).status).toBe(409);
    });

    it("serve a read of a room made before quotas while the list of rooms is down, and list it on a later read", async () => {
      const r = await owned({ claim: false });
      expect((await r.stub.fetch("https://relay.test/project/messages", {
        method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify({ id: crypto.randomUUID(), text: "hi" }),
      })).status).toBe(201);
      const read = () => worker.fetch(new Request(`https://relay.test/api/projects/${r.room}/channels`, { headers: { authorization: `Bearer ${bearer}` } }), settings);
      const real = await runInDurableObject(r.stub, (room) => (room as unknown as { env: Env }).env.DIRECTORY);
      await runInDurableObject(r.stub, (room) => {
        (room as unknown as { env: Env }).env = { ...(room as unknown as { env: Env }).env, DIRECTORY: {
          idFromName: (n: string) => real.idFromName(n),
          // The directory answers as ever, but can't take a room into its list.
          get: (id: DurableObjectId) => {
            const directory = real.get(id);
            return new Proxy(directory, {
              get: (stub, key) => {
                if (key === "noteRoom") return async () => { throw new Error("down"); };
                // Not a promise: nothing should take the stub itself for one.
                if (key === "then") return undefined;
                // Every other call goes on to the real directory, made on its own stub.
                return (...args: unknown[]) => (stub as unknown as Record<PropertyKey, (...a: unknown[]) => unknown>)[key](...args);
              },
            });
          },
        } as unknown as Env["DIRECTORY"] };
      });
      expect((await read()).status).toBe(200);
      expect((await directory().rooms()).some((x) => x.room === r.room)).toBe(false);
      await runInDurableObject(r.stub, (room) => {
        (room as unknown as { env: Env }).env = { ...(room as unknown as { env: Env }).env, DIRECTORY: real };
      });
      expect((await read()).status).toBe(200);
      expect((await directory().rooms()).some((x) => x.room === r.room)).toBe(true);
    });

    it("never list a room again once its creator deleted their account, even one whose listing was under way", async () => {
      const room = "c".repeat(32);
      await directory().markDeleted();
      await directory().noteRoom(room, "org_me");
      expect((await directory().rooms()).some((x) => x.room === room)).toBe(false);
    });

    it("stop the deletion when a room can't say what it holds", async () => {
      const real = settings.ROOMS;
      settings = { ...settings, ROOMS: { idFromName: (n: string) => real.idFromName(n), get: () => ({ erasedWith: async () => { throw new Error("down"); } }) } } as unknown as Env;
      await directory().noteRoom("e".repeat(32), "org_me");
      expect((await listed()).status).toBe(503);
      expect((await call(bearer, "DELETE", [])).status).toBe(503);
      expect(seen).toEqual([]);
    });

    it("make every log table in the schema that erasing reads", () => {
      const made = (sql: string) => sql.match(/CREATE\s+(TEMP\s+)?TABLE\s+(IF\s+NOT\s+EXISTS\s+)?["\w]/gi)?.length ?? 0;
      expect(made(logSource)).toBe(made(LOG_SCHEMA));
    });

    it("leave another person's project log as it is", async () => {
      const theirs = crypto.randomUUID().replaceAll("-", "");
      const other = env.ROOMS.get(env.ROOMS.idFromName(theirs));
      await other.init("org_me", "user_other", { role: "org:admin", name: "Other", email: "other@example.com", issuer: env.CLERK_ISSUER }, "project", theirs, true);
      await runInDurableObject(other, (_, state) => void state.storage.sql.exec("CREATE TABLE events (seq INTEGER PRIMARY KEY)"));
      await seedKeys({ stub: other }, "user_other");
      await other.closeItemShares("user_me");
      expect((await call()).status).toBe(204);
      expect(await tables({ stub: other })).toEqual(["events"]);
      expect(await keyCounts({ stub: other })).toEqual([1, 1, 1, 1, 1]);
    });

    it("are turned off before the Clerk user is deleted, and no new one can be made", async () => {
      const r = await owned();
      expect((await r.publish("a")).status).toBe(201);
      expect(await r.read("a")).toBe(200);
      expect((await call()).status).toBe(204);
      expect(await r.read("a"), "an Anyone link stops working").toBe(404);
      // The deleted person's access token can still be within its lifetime.
      expect((await r.publish("b")).status).toBe(404);
      expect(await r.read("b")).toBe(404);
      // A revoke from the app still gets its answer.
      expect((await r.stub.fetch(r.at("a"), { method: "DELETE", headers: { authorization: `Bearer ${bearer}` } })).status).toBe(204);
    });

    it("leave a moved project's room deletable: its log is gone already, so there is nothing to keep", async () => {
      const r = await owned();
      const remove = () => r.stub.fetch("https://room/", { method: "DELETE", headers: { authorization: `Bearer ${bearer}` } });
      await runInDurableObject(r.stub, (_, state) => void state.storage.sql.exec("INSERT INTO meta (k, v) VALUES ('tasks_on_server', '1')"));
      expect((await remove()).status).toBe(409);
      expect((await call()).status).toBe(204);
      expect((await remove()).status).toBe(204);
    });

    it("stop working in a room made before quotas, which the person's directory doesn't list", async () => {
      const r = await owned({ claim: false });
      expect((await r.publish("a")).status).toBe(201);
      expect((await call()).status).toBe(204);
      expect(await r.read("a")).toBe(404);
    });

    it("stop working in a room whose deletion freed its slot but stopped before erasing it", async () => {
      const r = await owned();
      expect((await r.publish("a")).status).toBe(201);
      await directory().releaseRoom(r.room);
      expect((await call()).status).toBe(204);
      expect(await r.read("a")).toBe(404);
    });

    it("are turned off in every room of the person's, the one kept only for links too, and in no one else's", async () => {
      const own = await owned(), links = await owned();
      const theirs = crypto.randomUUID().replaceAll("-", "");
      const other = env.ROOMS.get(env.ROOMS.idFromName(theirs));
      await other.init("org_me", "user_other", { role: "org:admin", name: "Other", email: "other@example.com", issuer: env.CLERK_ISSUER }, "project", theirs, true);
      await runInDurableObject(other, (_, state) => void state.storage.sql.exec("INSERT INTO item_shares (id, visibility, sealed) VALUES (?, 'anyone', ?)", "a".repeat(32), "A".repeat(40)));
      for (const r of [own, links]) {
        expect((await r.stub.fetch(r.at("a"), {
          method: "POST", headers: { authorization: `Bearer ${bearer}` },
          body: JSON.stringify({ visibility: "anyone", level: "floor", sealed: "A".repeat(40), preview: { name: "Me", text: "hello" } }),
        })).status).toBe(201);
      }
      expect((await call()).status).toBe(204);
      expect([await own.read("a"), await links.read("a")]).toEqual([404, 404]);
      expect((await other.fetch(`https://relay.test/shares/${"a".repeat(32)}`)).status, "another person's link still works").toBe(200);
      for (const r of [own, links]) {
        const left = await runInDurableObject(r.stub, (_, state) => state.storage.sql.exec("SELECT count(*) AS n FROM item_shares WHERE sealed IS NOT NULL").one().n);
        expect(left, "no snapshot stays stored").toBe(0);
        const previews = await runInDurableObject(r.stub, (_, state) => state.storage.sql.exec("SELECT count(*) AS n FROM item_shares WHERE preview IS NOT NULL").one().n);
        expect(previews, "no card preview stays stored").toBe(0);
      }
    });

    it("take no reply and no request to join, in a room the person's directory doesn't list", async () => {
      for (const route of ["reply", "join"]) {
        const r = await owned({ claim: false });
        expect((await r.publish("a")).status).toBe(201);
        await directory().markDeleted();
        const res = await r.stub.fetch(`${r.at("a")}/${route}`, {
          method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: JSON.stringify({ id: "r".repeat(20), sealed: "A".repeat(40) }),
        });
        expect([route, res.status]).toEqual([route, 404]);
        await runInDurableObject(directory(), (_, state) => state.storage.delete("account_deleted"));
      }
    });

    it.each(["reply", "join"])("take no %s when the account is deleted while Clerk is asked who it is from", async (route) => {
      const r = await owned({ claim: false });
      expect((await r.publish("a")).status).toBe(201);
      await runInDurableObject(r.stub, (_, state) => {
        state.storage.sql.exec("INSERT INTO meta (k, v) VALUES ('host_app', '1')");
        if (route === "join") return;
        // Let in already, and known from a Clerk answer too old to trust.
        state.storage.sql.exec("INSERT INTO members (id, admitted, created, role) VALUES ('user_guest', 1, 1, 'collaborator')");
        state.storage.sql.exec("INSERT INTO people (id, role, name, email, checked, issuer) VALUES ('user_guest', 'project:member', 'Guest', 'guest@example.com', 0, ?)", env.CLERK_ISSUER);
      });
      const guest = await new SignJWT({ client_id: env.CLERK_AUDIENCE })
        .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
        .setSubject("user_guest").setIssuer(env.CLERK_ISSUER).setExpirationTime("1h")
        .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
      let asked = 0;
      vi.mocked(globalThis.fetch).mockImplementation(async () => {
        asked++;
        await directory().markDeleted();
        return Response.json({ id: "user_guest", first_name: "Guest" });
      });
      const res = await r.stub.fetch(`${r.at("a")}/${route}`, {
        method: "POST", headers: { authorization: `Bearer ${guest}` }, body: JSON.stringify({ id: "r".repeat(20), sealed: "A".repeat(40) }),
      });
      expect([asked, res.status]).toEqual([1, 404]);
      const kept = await runInDurableObject(r.stub, (_, state) => state.storage.sql.exec("SELECT (SELECT count(*) FROM join_requests) + (SELECT count(*) FROM frames WHERE frame LIKE '%share-reply%') AS n").one().n);
      expect(kept, "nothing is kept for the host").toBe(0);
    });

    it("can't be made in a room claimed before the deletion and set up after it", async () => {
      const r = await owned({ init: false });
      expect((await call()).status).toBe(204);
      await r.setUp();
      expect((await r.publish("a")).status).toBe(404);
    });
  });

  describe("projects the person joined", () => {
    const mine = () => env.DIRECTORY.get(env.DIRECTORY.idFromName("user_me"));
    beforeEach(() => runInDurableObject(mine(), (_, state) => {
      state.storage.delete("account_deleted");
      state.storage.sql.exec("DELETE FROM listed");
    }));

    /** A project someone else made, with its log written, that the person and one other joined. */
    const joined = async ({ noted = true } = {}) => {
      const room = crypto.randomUUID().replaceAll("-", "");
      const stub = env.ROOMS.get(env.ROOMS.idFromName(room));
      await stub.init("org_host", "user_host", { role: "org:admin", name: "Hana Host", email: "hana@example.com", issuer: env.CLERK_ISSUER }, "project", room, true);
      await runInDurableObject(stub, (_, state) => {
        const sql = state.storage.sql;
        sql.exec(LOG_SCHEMA);
        for (const [id, name, email] of [["user_me", "Mona Member", "mona@example.com"], ["user_other", "Otto Other", "otto@example.com"]]) {
          sql.exec("INSERT INTO members (id, admitted, created, role) VALUES (?, 1, 0, 'collaborator')", id);
          sql.exec("INSERT INTO people (id, role, name, email, checked) VALUES (?, 'collaborator', ?, ?, 0)", id, name, email);
          sql.exec("INSERT INTO events (at, by, kind, ref, data) VALUES (0, 'server', 'member', ?, ?)", id, JSON.stringify({ role: "collaborator", name }));
        }
        sql.exec("INSERT INTO events (at, by, kind, ref, data) VALUES (1, 'user_me', 'message', 'general', ?)", JSON.stringify({ id: "m-1", text: "my words stay" }));
        sql.exec("INSERT INTO events (at, by, kind, ref, data) VALUES (2, 'user_host', 'member', 'user_host', ?)", JSON.stringify({ role: "owner", name: "Hana Host" }));
      });
      if (noted) await mine().noteProject(room);
      const rows = <T,>(q: string, ...b: unknown[]) => runInDurableObject(stub, (_, state) => state.storage.sql.exec<T & Record<string, SqlStorageValue>>(q, ...b).toArray());
      return { room, stub, rows };
    };

    it("take the person out of each room they joined, before their Clerk user goes", async () => {
      const r = await joined();
      expect((await call()).status).toBe(204);
      expect(await r.rows("SELECT id FROM members ORDER BY id")).toEqual([{ id: "user_other" }]);
      expect(await r.rows("SELECT id, name FROM people ORDER BY id")).toEqual([
        { id: "user_host", name: "Hana Host" }, { id: "user_other", name: "Otto Other" },
      ]);
    });

    it("leave no name of theirs in the log's member events, and keep everyone else's", async () => {
      const r = await joined();
      expect((await call()).status).toBe(204);
      const events = await r.rows<{ ref: string; data: string }>("SELECT ref, data FROM events WHERE kind = 'member' ORDER BY seq");
      const named = events.map((e) => [e.ref, JSON.parse(e.data).name ?? null]);
      expect(named.filter(([ref]) => ref === "user_me").map(([, name]) => name)).toEqual([null, null]);
      expect(named.filter(([ref]) => ref !== "user_me")).toEqual([["user_other", "Otto Other"], ["user_host", "Hana Host"]]);
      expect(JSON.stringify(events)).not.toContain("Mona");
    });

    it("drop what the room keeps of them even with no membership left, such as after a removal", async () => {
      const r = await joined();
      await runInDurableObject(r.stub, (_, state) => void state.storage.sql.exec("DELETE FROM members WHERE id = 'user_me'"));
      expect((await call()).status).toBe(204);
      expect(await r.rows("SELECT id FROM people ORDER BY id")).toEqual([{ id: "user_host" }, { id: "user_other" }]);
    });

    it("tell the room the person left, by id alone, so the host's app drops them too", async () => {
      const r = await joined();
      expect((await call()).status).toBe(204);
      const frames = await r.rows<{ frame: string }>("SELECT frame FROM frames ORDER BY seq");
      expect(frames.map((f) => JSON.parse(f.frame))).toEqual([{ v: 1, from: "relay", type: "member", body: "", member: "user_me", left: true, seq: 1 }]);
    });

    it("drop their own request to join, and their invites waiting even with no membership left", async () => {
      const r = await joined();
      await runInDurableObject(r.stub, (_, state) => {
        const sql = state.storage.sql;
        sql.exec("DELETE FROM members WHERE id = 'user_me'");
        sql.exec("UPDATE people SET addresses = '[\"mona@example.com\"]' WHERE id = 'user_me'");
        sql.exec("INSERT INTO address_invites (address, id, role, created) VALUES ('mona@example.com', 'inv-1', 'viewer', 0), ('otto@example.com', 'inv-2', 'viewer', 0)");
        sql.exec("INSERT INTO join_requests (id, name, email, share, created) VALUES ('user_me', 'Mona Member', 'mona@example.com', 's1', 0), ('user_other', 'Otto Other', 'otto@example.com', 's1', 0)");
      });
      expect((await call()).status).toBe(204);
      expect(await r.rows("SELECT address FROM address_invites")).toEqual([{ address: "otto@example.com" }]);
      expect(await r.rows("SELECT id, name FROM join_requests")).toEqual([{ id: "user_other", name: "Otto Other" }]);
    });

    it("keep the Clerk user and the list when a room fails, and finish on a retry", async () => {
      const good = await joined(), bad = await joined();
      // The room can't take anyone out until its table is back. workerd logs the throw as an uncaught
      // exception, as it does every error a Durable Object's method throws, though the Worker catches it.
      await runInDurableObject(bad.stub, (_, state) => void state.storage.sql.exec("ALTER TABLE members RENAME TO members_away"));
      const res = await call();
      expect([res.status, await res.json()]).toEqual([502, { error: "joined_projects_failed" }]);
      expect(seen.some((x) => x.url.startsWith("https://api.clerk.test")), "Clerk untouched").toBe(false);
      expect((await mine().notedProjects()).map((n) => n.room), "the room done is off the list, the failed one stays").toEqual([bad.room]);
      expect(await good.rows("SELECT id FROM members ORDER BY id")).toEqual([{ id: "user_other" }]);
      await runInDurableObject(bad.stub, (_, state) => void state.storage.sql.exec("ALTER TABLE members_away RENAME TO members"));
      expect((await call()).status).toBe(204);
      expect(await bad.rows("SELECT id FROM members ORDER BY id")).toEqual([{ id: "user_other" }]);
    });

    it("keep what they wrote, as the project's record", async () => {
      const r = await joined();
      expect((await call()).status).toBe(204);
      expect(await r.rows("SELECT by, data FROM events WHERE kind = 'message'")).toEqual([
        { by: "user_me", data: JSON.stringify({ id: "m-1", text: "my words stay" }) },
      ]);
    });

    it("still delete the account when the person joined nothing", async () => {
      const r = await joined({ noted: false });
      expect((await call()).status).toBe(204);
      expect(seen.some((x) => x.url.startsWith("https://api.clerk.test"))).toBe(true);
      // Not in the index, so not reached: the known gap for people who joined before rooms listed them.
      expect(await r.rows("SELECT id FROM members ORDER BY id")).toEqual([{ id: "user_me" }, { id: "user_other" }]);
    });

    it("never take the creator out of their own room, even if it is in their index", async () => {
      const r = await joined({ noted: false });
      const host = env.DIRECTORY.get(env.DIRECTORY.idFromName("user_host"));
      await host.noteProject(r.room);
      await r.stub.forgetJoined("user_host");
      expect(await r.rows("SELECT id FROM people ORDER BY id")).toEqual([{ id: "user_host" }, { id: "user_me" }, { id: "user_other" }]);
      expect((await r.rows<{ data: string }>("SELECT data FROM events WHERE ref = 'user_host'")).map((e) => JSON.parse(e.data).name)).toEqual(["Hana Host"]);
    });
  });

  it("retries a failed purge before touching Clerk", async () => {
    sparkleStatus = 503;
    expect((await call()).status).toBe(502);
    sparkleStatus = 204;
    expect((await call()).status).toBe(204);
    expect(seen.filter((r) => r.url.startsWith("https://api.clerk.test")).map((r) => r.method)).toEqual(["GET", "DELETE"]);
  });
});
