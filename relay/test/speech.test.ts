import { env } from "cloudflare:test";
import { importPKCS8, SignJWT } from "jose";
import { beforeEach, describe, expect, it } from "vitest";
import worker, { type Env } from "../src/index";
import { SIGNUP_UNITS, UNITS_PER_CREDIT } from "../src/credits";
import { speechCredits } from "../src/speech";
import { signedUp } from "./signedUp";

let settings: Env;
let limited: string[];
let allow: boolean;
let user = 0;
let subject: string;
let bearer: string;
let next = 0;

/** A fresh ULID-shaped operation id per call, so tests never collide. */
const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const ulid = () => {
  let n = next++, tail = "";
  for (let i = 0; i < 4; i++) { tail = CROCKFORD[n % 32] + tail; n = Math.floor(n / 32); }
  return `01ARZ3NDEKTSV4RRFFQ69G${tail}`;
};

beforeEach(async () => {
  limited = [];
  allow = true;
  settings = { ...env, ROOMS_RL: { limit: async ({ key }: { key: string }) => { limited.push(key); return { success: allow }; } } } as Env;
  subject = `user_speech${user++}`;
  await signedUp(subject);
  bearer = await new SignJWT({ client_id: env.CLERK_AUDIENCE })
    .setProtectedHeader({ alg: "RS256", typ: "at+jwt" })
    .setSubject(subject).setIssuer(env.CLERK_ISSUER).setExpirationTime("1h")
    .sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
});

function charge(body: unknown, auth: string | null = bearer, method = "POST") {
  return worker.fetch(new Request("https://relay.test/api/speech/charge", {
    method,
    headers: { ...(auth === null ? {} : { authorization: `Bearer ${auth}` }), "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), settings);
}

const ledger = () => env.CREDITS.get(env.CREDITS.idFromName(subject)).account();

it("prices a reply at one credit per started thousand characters, at least one", () => {
  expect([0, 1, 1000, 1001, 2000, 2001].map(speechCredits)).toEqual([1, 1, 1, 2, 2, 3]);
});

describe("POST /api/speech/charge", () => {
  it("refuses unsigned and forged callers with no-store and touches no ledger", async () => {
    for (const auth of [null, "forged"]) {
      const response = await charge({ operation: ulid(), chars: 10 }, auth);
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("no-store");
    }
    const basic = await worker.fetch(new Request("https://relay.test/api/speech/charge", {
      method: "POST", headers: { authorization: `Basic ${bearer}` }, body: JSON.stringify({ operation: ulid(), chars: 10 }),
    }), settings);
    expect(basic.status).toBe(401);
    expect((await ledger()).entries.every((e) => !e.operation.startsWith("speech:"))).toBe(true);
  });

  it("rejects a body that isn't JSON", async () => {
    const response = await worker.fetch(new Request("https://relay.test/api/speech/charge", {
      method: "POST", headers: { authorization: `Bearer ${bearer}` }, body: "{not json",
    }), settings);
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "invalid_operation" });
  });

  it.each([
    [1, 1], [999, 1], [1000, 1], [1001, 2], [1489, 2], [100_000, 100],
  ])("charges %i characters as %i credits", async (chars, credits) => {
    const response = await charge({ operation: ulid(), chars });
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ ok: true, balance_units: SIGNUP_UNITS - credits * UNITS_PER_CREDIT });
    const { entries } = await ledger();
    expect(entries[0]).toMatchObject({ delta_units: -credits * UNITS_PER_CREDIT, feature: "read_aloud" });
    expect(entries[0].operation).toMatch(/^speech:/);
  });

  it.each([0, -1, 100_001, 1.5, "10", null])("rejects chars %j without charging", async (chars) => {
    const response = await charge({ operation: ulid(), chars });
    expect(response.status).toBe(400);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect((await ledger()).entries.every((e) => !e.operation.startsWith("speech:"))).toBe(true);
  });

  it("rejects an operation that is not a ULID", async () => {
    for (const operation of [undefined, "../x", "01arz3ndektsv4rrffq69g5fav", "speech:01ARZ3NDEKTSV4RRFFQ69G5FAV"]) {
      expect((await charge({ operation, chars: 10 })).status).toBe(400);
    }
  });

  it("returns the first receipt on a retry and charges once", async () => {
    const operation = ulid();
    const first = await (await charge({ operation, chars: 1500 })).json();
    const retry = await charge({ operation, chars: 1500 });
    expect(retry.status).toBe(200);
    expect(await retry.json()).toEqual(first);
    expect((await ledger()).entries.filter((e) => e.operation === `speech:${operation}`)).toHaveLength(1);
  });

  it("refuses a reused operation with a different amount as a conflict", async () => {
    const operation = ulid();
    expect((await charge({ operation, chars: 500 })).status).toBe(200);
    const conflict = await charge({ operation, chars: 2500 });
    expect(conflict.status).toBe(409);
    expect(conflict.headers.get("cache-control")).toBe("no-store");
    expect(await conflict.json()).toEqual({ error: "operation_conflict" });
  });

  it("refuses with 402 at zero and keeps the balance at zero", async () => {
    const account = env.CREDITS.get(env.CREDITS.idFromName(subject));
    await account.debit({ operation: "drain", amount_units: SIGNUP_UNITS, feature: "test" });
    const response = await charge({ operation: ulid(), chars: 1 });
    expect(response.status).toBe(402);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.json()).toEqual({ error: "insufficient_credits" });
    expect((await account.account()).balance_units).toBe(0);
  });

  it("refuses when a reply costs more than what is left", async () => {
    const account = env.CREDITS.get(env.CREDITS.idFromName(subject));
    await account.open(true);
    await account.debit({ operation: "drain", amount_units: SIGNUP_UNITS - UNITS_PER_CREDIT, feature: "test" });
    expect((await charge({ operation: ulid(), chars: 1001 })).status).toBe(402);
    expect((await charge({ operation: ulid(), chars: 1000 })).status).toBe(200);
  });

  it("rate-limits per signed-in person under the speech key", async () => {
    allow = false;
    const response = await charge({ operation: ulid(), chars: 10 });
    expect(response.status).toBe(429);
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(limited).toEqual([`speech:${subject}`]);
    expect((await ledger()).entries.every((e) => !e.operation.startsWith("speech:"))).toBe(true);
  });

  it("charges the token's subject, never a user named in the body", async () => {
    await env.CREDITS.get(env.CREDITS.idFromName("user_victim")).open(true);
    const response = await charge({ operation: ulid(), chars: 10, user: "user_victim", amount_units: 0 });
    expect(response.status).toBe(200);
    expect((await env.CREDITS.get(env.CREDITS.idFromName("user_victim")).account()).balance_units).toBe(SIGNUP_UNITS);
  });

  it("answers only POST", async () => {
    const response = await charge(undefined, bearer, "GET");
    expect(response.status).toBe(405);
    expect(response.headers.get("cache-control")).toBe("no-store");
  });
});
