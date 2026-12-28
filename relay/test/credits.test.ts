import { env, runInDurableObject } from "cloudflare:test";
import { exportSPKI, generateKeyPair, importPKCS8, SignJWT } from "jose";
import { beforeAll, describe, expect, it } from "vitest";
import worker, { type Env } from "../src/index";
import { CreditAccount, SIGNUP_UNITS, UNITS_PER_CREDIT } from "../src/credits";
import { signedUp } from "./signedUp";

const unopened = () => env.CREDITS.get(env.CREDITS.newUniqueId());
/** A new person's account, opened with the sign-up grant as a sign-in from the main instance opens it. */
async function account() {
  const stub = unopened();
  await stub.open(true);
  return stub;
}
async function token(user: string) {
  await signedUp(user);
  return new SignJWT({ client_id: env.CLERK_AUDIENCE })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt" }).setSubject(user)
    .setIssuer(env.CLERK_ISSUER).setExpirationTime("1h")
    .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
}
function call(auth: string, suffix = "", method = "GET") {
  return worker.fetch(new Request(`https://relay.test/api/credits${suffix}`, {
    method, headers: { authorization: `Bearer ${auth}` },
  }), env as unknown as Env);
}

describe("durable credit accounts", () => {
  it("grants 100 credits exactly once across concurrent first accesses", async () => {
    const stub = unopened();
    await Promise.all(Array.from({ length: 12 }, () => stub.open(true)));
    const snapshots = await Promise.all(Array.from({ length: 12 }, () => stub.account()));
    for (const s of snapshots) {
      expect(s.balance_units).toBe(100 * UNITS_PER_CREDIT);
      expect(s.entries).toHaveLength(1);
      expect(s.entries[0]).toMatchObject({ operation: "signup", delta_units: SIGNUP_UNITS, balance_units: SIGNUP_UNITS });
    }
    await runInDurableObject(stub, async (_instance, state) => {
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM entries").one().n).toBe(1);
    });
  });

  it("retains fractional charges, receipts, and the grant in durable storage", async () => {
    const stub = await account();
    const charge = { operation: "memory:second:1", amount_units: 50_000, feature: "memory" };
    const receipt = await stub.debit(charge);
    expect(receipt).toMatchObject({ ok: true, entry: { delta_units: -50_000, balance_units: SIGNUP_UNITS - 50_000 } });
    await stub.debit({ ...charge, operation: "memory:second:2" });
    expect(await stub.debit(charge)).toEqual(receipt);
    expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS - 100_000);
    await runInDurableObject(stub, async (_instance, state) => {
      const rows = state.storage.sql.exec<{ delta_units: number }>("SELECT delta_units FROM entries").toArray();
      expect(rows.reduce((n, row) => n + row.delta_units, 0)).toBe(SIGNUP_UNITS - 100_000);
      expect(rows).toHaveLength(3);
      const restarted = new CreditAccount(state, env);
      const snapshot = await restarted.account();
      expect(snapshot.balance_units).toBe(SIGNUP_UNITS - 100_000);
      expect(snapshot.entries).toHaveLength(3);
    });
  });

  it("serializes simultaneous spends and never goes below zero", async () => {
    const stub = await account();
    const results = await Promise.all(Array.from({ length: 20 }, (_, i) => stub.debit({
      operation: `spend:${i}`, amount_units: 30 * UNITS_PER_CREDIT, feature: "memory",
    })));
    expect(results.filter((r) => r.ok)).toHaveLength(3);
    expect(results.filter((r) => !r.ok && r.error === "insufficient_credits")).toHaveLength(17);
    const s = await stub.account();
    expect(s.balance_units).toBe(10 * UNITS_PER_CREDIT);
    expect(s.entries).toHaveLength(4);
    expect(s.entries.every((e) => e.balance_units >= 0)).toBe(true);
    expect(await stub.debit({ operation: "last", amount_units: s.balance_units, feature: "memory" })).toMatchObject({ ok: true, entry: { balance_units: 0 } });
    expect(await stub.debit({ operation: "over", amount_units: 1, feature: "memory" })).toEqual({ ok: false, error: "insufficient_credits", balance_units: 0 });
    expect((await stub.account()).entries).toHaveLength(5);
  });

  it("deduplicates simultaneous retries and refuses conflicting reuse", async () => {
    const stub = await account();
    const c = { operation: "one", amount_units: 1, feature: "memory" };
    const results = await Promise.all(Array.from({ length: 10 }, () => stub.debit(c)));
    for (const r of results) expect(r).toEqual(results[0]);
    expect(await stub.debit({ ...c, amount_units: 2 })).toEqual({ ok: false, error: "operation_conflict" });
    expect(await stub.debit({ ...c, feature: "another" })).toEqual({ ok: false, error: "operation_conflict" });
    expect((await stub.account()).entries).toHaveLength(2);
  });

  it("starts a ledger nothing opened without the grant, and a later open doesn't add it", async () => {
    const stub = unopened();
    expect((await stub.account()).entries).toEqual([expect.objectContaining({ operation: "signup", delta_units: 0, balance_units: 0 })]);
    await stub.open(true);
    expect((await stub.account()).balance_units).toBe(0);
  });

  it("rejects negative, fractional, unsafe or reserved charges without granting or charging", async () => {
    const stub = unopened();
    for (const amount of [0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      expect(await stub.debit({ operation: "bad", amount_units: amount, feature: "memory" })).toEqual({ ok: false, error: "invalid_charge" });
    }
    for (const c of [
      { operation: "signup", amount_units: 1, feature: "memory" },
      { operation: "", amount_units: 1, feature: "memory" },
      { operation: "valid", amount_units: 1, feature: "private free text" },
    ]) expect(await stub.debit(c)).toEqual({ ok: false, error: "invalid_charge" });
    await runInDurableObject(stub, async (_instance, state) => {
      expect(state.storage.sql.exec("SELECT COUNT(*) AS n FROM entries").one().n).toBe(0);
    });
  });

  it("paginates audit history without missing or repeating entries", async () => {
    const stub = await account();
    for (let i = 0; i < 105; i++) await stub.debit({ operation: `page:${i}`, amount_units: 1, feature: "memory" });
    const first = await stub.account();
    const second = await stub.account(first.next_before!);
    expect(first.entries).toHaveLength(100);
    expect(second.entries).toHaveLength(6);
    expect(second.next_before).toBeNull();
    expect(new Set([...first.entries, ...second.entries].map((e) => e.sequence)).size).toBe(106);
    expect(second.entries.at(-1)?.operation).toBe("signup");
    expect(second.balance_units).toBe(first.balance_units);
  });
});

describe("credit HTTP access", () => {
  it("authenticates reads, isolates people, and ignores caller-selected identities", async () => {
    expect((await call("forged")).status).toBe(401);
    const a = await token("user_credit_a");
    const b = await token("user_credit_b");
    const first = await call(a);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(await first.json()).toMatchObject({ balance_units: SIGNUP_UNITS, units_per_credit: UNITS_PER_CREDIT });
    await env.CREDITS.get(env.CREDITS.idFromName("user_credit_a")).debit({ operation: "a", amount_units: 123, feature: "memory" });
    expect(await (await call(b, "?user=user_credit_a")).json()).toMatchObject({ balance_units: SIGNUP_UNITS });
    expect(await (await call(a)).json()).toMatchObject({ balance_units: SIGNUP_UNITS - 123 });
    for (const method of ["POST", "PUT", "DELETE", "PATCH"]) expect((await call(a, "", method)).status).toBe(405);
    for (const cursor of ["0", "-1", "1.5", "9007199254740992", "oops"]) expect((await call(a, `?before=${cursor}`)).status).toBe(400);
    expect((await call(a, "?before=2")).status).toBe(200);
  });
});

describe("the sign-up grant", () => {
  // The relay's own instance is the test config's; the second stands in for another one it also takes.
  const ALT = { CLERK_ALT_ISSUER: "https://clerk.second.test", CLERK_ALT_AUDIENCE: "yoke-desktop-second" };
  let altKey: CryptoKey;
  let settings: Env;
  beforeAll(async () => {
    const pair = await generateKeyPair("RS256", { extractable: true });
    altKey = pair.privateKey;
    settings = { ...env, ...ALT, CLERK_ALT_JWT_KEY: await exportSPKI(pair.publicKey) } as unknown as Env;
  });
  const altToken = (user: string) => new SignJWT({ client_id: ALT.CLERK_ALT_AUDIENCE })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt" }).setSubject(user)
    .setIssuer(ALT.CLERK_ALT_ISSUER).setExpirationTime("1h").sign(altKey);
  const read = async (auth: string) => {
    const res = await worker.fetch(new Request("https://relay.test/api/credits", { headers: { authorization: `Bearer ${auth}` } }), settings);
    expect(res.status).toBe(200);
    return res.json() as Promise<{ balance_units: number; entries: { operation: string; delta_units: number }[] }>;
  };

  it("gives a new account signed in with the server's main instance 100 credits", async () => {
    const first = await read(await token("user_grant_main"));
    expect(first.balance_units).toBe(100_000_000);
    expect(first.entries).toEqual([expect.objectContaining({ operation: "signup", delta_units: 100_000_000 })]);
  });

  it("gives a new account signed in with the second instance none, and none later either", async () => {
    const first = await read(await altToken("user_grant_second"));
    expect(first.balance_units).toBe(0);
    expect(first.entries).toEqual([expect.objectContaining({ operation: "signup", delta_units: 0 })]);
    expect((await read(await altToken("user_grant_second"))).balance_units).toBe(0);
    const spend = await worker.fetch(new Request("https://relay.test/api/speech/charge", {
      method: "POST",
      headers: { authorization: `Bearer ${await altToken("user_grant_second")}`, "content-type": "application/json" },
      body: JSON.stringify({ operation: "01JZ0000000000000000000000", chars: 10 }),
    }), { ...settings, ROOMS_RL: { limit: async () => ({ success: true }) } } as unknown as Env);
    expect(spend.status).toBe(402);
  });

  it("gives an account first used through another route none when its sign-in is the second instance's", async () => {
    const spend = await worker.fetch(new Request("https://relay.test/api/speech/charge", {
      method: "POST",
      headers: { authorization: `Bearer ${await altToken("user_grant_speech")}`, "content-type": "application/json" },
      body: JSON.stringify({ operation: "01JZ0000000000000000000001", chars: 10 }),
    }), { ...settings, ROOMS_RL: { limit: async () => ({ success: true }) } } as unknown as Env);
    expect(spend.status).toBe(402);
    expect((await read(await altToken("user_grant_speech"))).balance_units).toBe(0);
  });

  it("leaves an existing balance as it is, whichever instance the person signs in with now", async () => {
    const opened = await read(await token("user_grant_existing"));
    expect(opened.balance_units).toBe(100_000_000);
    await env.CREDITS.get(env.CREDITS.idFromName("user_grant_existing")).debit({ operation: "spent", amount_units: 7_000_000, feature: "memory" });
    const later = await read(await altToken("user_grant_existing"));
    expect(later.balance_units).toBe(93_000_000);
    expect(later.entries.map((e) => [e.operation, e.delta_units])).toEqual([["spent", -7_000_000], ["signup", 100_000_000]]);
  });
});
