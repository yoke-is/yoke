import { env, runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { MEMORY_UNITS_PER_SECOND } from "../src/sparkleBudget";
import { SIGNUP_UNITS } from "../src/credits";
const operation = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const other = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
let used: number, cap: number;
let requests: { method: string; body: Record<string, unknown>; path: string; idempotency: string | null }[];
let oldBackend: boolean, failClose: boolean, failPurge: boolean;
let keyStatus: number;
let organization: string;
beforeEach(() => {
  used = 187; cap = 0; requests = []; oldBackend = false; failClose = false; failPurge = false; keyStatus = 200; organization = "org_member";
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    expect(new Request(input, init).redirect).toBe("manual");
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    requests.push({ method, path, body, idempotency: new Headers(init?.headers).get("idempotency-key") });
    expect(path).toMatch(/^\/public\/v1\/partner\/members\/user_(?:test|other)(?:\/keys)?$/);
    if (method === "PUT" || method === "POST") expect(new Headers(init?.headers).get("idempotency-key")).toBeTruthy();
    if (method === "PUT") {
      if (body.total_seconds === 0 && failClose) throw new Error("private upstream detail");
      cap = body.total_seconds;
      return Response.json(oldBackend ? { monthly_minutes: 300 } : { total_seconds: cap, used_seconds: used, organization_id: organization });
    }
    if (method === "DELETE") {
      if (!path.endsWith("/keys") && failPurge) return new Response(null, { status: 503 });
      return new Response(null, { status: 204 });
    }
    if (keyStatus !== 200) return new Response("private upstream detail", { status: keyStatus });
    return Response.json({ raw_key: "spk_test_fake_device", api_key: { id: "key_device" } });
  });
});
afterEach(() => vi.restoreAllMocks());
/** A new person's account, opened with the sign-up grant as a sign-in from the main instance opens it. */
const account = async () => {
  const stub = env.CREDITS.get(env.CREDITS.newUniqueId());
  await stub.open(true);
  return stub;
};
/** Run one reconciliation now, under the test's control. An alarm due now would also fire by
 * itself, racing the test's next change to the provider count; one due later never does. */
const reconcileNow = async (stub: Awaited<ReturnType<typeof account>>) => {
  await runInDurableObject(stub, async (_instance, state) => { await state.storage.setAlarm(Date.now() + 3_600_000); });
  expect(await runDurableObjectAlarm(stub)).toBe(true);
};
it("charges measured seconds at 3 credits/minute and settles retries once", async () => {
  expect(MEMORY_UNITS_PER_SECOND).toBe(50_000);
  const stub = await account();
  expect(await stub.authorizeMemory("user_test", operation)).toMatchObject({ seconds: 2000, operation, raw_key: "spk_test_fake_device" });
  expect(cap).toBe(2187);
  expect((await stub.account()).balance_units).toBe(0);
  expect(requests.find((r) => r.method === "POST")?.body).toMatchObject({ scopes: ["conversation:view", "conversation:create", "conversation:edit", "custom_moment:view"] });
  used += 60;
  const receipt = await stub.settleMemory(operation);
  expect(receipt).toEqual({ ok: true, balance_units: SIGNUP_UNITS - 60 * MEMORY_UNITS_PER_SECOND });
  expect(cap).toBe(0);
  expect(requests.slice(-2).map((r) => r.method)).toEqual(["PUT", "DELETE"]);
  expect(await stub.settleMemory(operation)).toEqual(receipt);
  expect((await stub.account()).entries).toHaveLength(3);
  expect(await stub.authorizeMemory("user_test", operation)).toEqual({ error: "operation_closed" });
});
it("shares one reservation across devices and sends nothing with no credits", async () => {
  const stub = await account();
  const results = await Promise.all([stub.authorizeMemory("user_test", operation), stub.authorizeMemory("user_test", other)]);
  expect(results.filter((r) => "raw_key" in r)).toHaveLength(1);
  expect(results).toContainEqual({ error: "memory_busy" });
  await stub.settleMemory(operation);
  await stub.debit({ operation: "empty", amount_units: (await stub.account()).balance_units, feature: "test" });
  requests = [];
  expect(await stub.authorizeMemory("user_test", other)).toEqual({ error: "insufficient_credits" });
  expect(requests).toEqual([]);
});
it("fails closed on old protocols and recovers without issuing a key", async () => {
  const stub = await account(); oldBackend = true;
  expect(await stub.authorizeMemory("user_test", operation)).toEqual({ error: "memory_unavailable" });
  expect(requests.some((r) => r.method === "POST")).toBe(false);
  expect((await stub.account()).balance_units).toBe(0);
  // No funded key was issued; an older provider cannot wedge the empty reservation.
  await runDurableObjectAlarm(stub);
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS);
});
it("retains holds on ambiguous close and durably retries before refunding", async () => {
  const stub = await account(); await stub.authorizeMemory("user_test", operation);
  used += 17; failClose = true;
  expect(await stub.settleMemory(operation)).toEqual({ error: "memory_unavailable" });
  expect((await stub.account()).balance_units).toBe(0);
  await runInDurableObject(stub, async (_instance, state) => {
    const journal = await state.storage.get("memory_lease");
    expect(JSON.stringify(journal)).not.toContain("spk_");
    expect(journal).toMatchObject({ state: "closing", baseline: 187 });
  });
  failClose = false; await runDurableObjectAlarm(stub);
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS - 17 * MEMORY_UNITS_PER_SECOND);
});
it("returns late upstream rollbacks instead of keeping overcharged credit", async () => {
  const stub = await account();
  await stub.authorizeMemory("user_test", operation);
  used += 17;
  await stub.settleMemory(operation);
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS - 17 * MEMORY_UNITS_PER_SECOND);
  used -= 13;
  await runDurableObjectAlarm(stub);
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS - 4 * MEMORY_UNITS_PER_SECOND);
  await runDurableObjectAlarm(stub);
  expect((await stub.account()).entries.filter((e) => e.feature === "memory_refund")).toHaveLength(1);
});
it("keeps historical charges when a person deletes the member and starts a new organization", async () => {
  const stub = await account();
  await stub.authorizeMemory("user_test", operation);
  used += 60;
  await stub.settleMemory(operation);
  const chargedBalance = (await stub.account()).balance_units;
  expect(await stub.purgeMemory("user_test")).toEqual({ ok: true });
  used = 0;
  await stub.authorizeMemory("user_test", other);
  await stub.settleMemory(other);
  expect((await stub.account()).balance_units).toBe(chargedBalance);
});

async function expire(stub: Awaited<ReturnType<typeof account>>) {
  await runInDurableObject(stub, async (_instance, state) => {
    const lease = await state.storage.get<{ expires: number }>("memory_lease");
    await state.storage.put("memory_lease", { ...lease, expires: Date.now() - 30_001 });
  });
}
it("sizes the hold from bounded demand and recovers an expired lease", async () => {
  const stub = await account();
  expect(await stub.authorizeMemory("user_test", operation, 20)).toMatchObject({ seconds: 20, expires_in_ms: expect.any(Number) });
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS - 20 * MEMORY_UNITS_PER_SECOND);
  await expire(stub);
  expect(await stub.authorizeMemory("user_test", other, 20)).toEqual({ error: "memory_busy" });
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS);
  expect(await stub.authorizeMemory("user_test", other, 20)).toMatchObject({ seconds: 20 });
});
it("does not mint an unfunded retry key after an out-of-band organization replacement", async () => {
  const stub = await account();
  await stub.authorizeMemory("user_test", operation, 20);
  organization = "org_replacement"; used = 0;
  expect(await stub.authorizeMemory("user_test", operation, 20)).toEqual({ error: "memory_recovery_pending" });
  expect(requests.filter((r) => r.method === "POST")).toHaveLength(1);
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS - 20 * MEMORY_UNITS_PER_SECOND);
  expect(await stub.purgeMemory("user_test")).toEqual({ error: "memory_recovery_pending" });
  await expire(stub); await runDurableObjectAlarm(stub);
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS);
  expect(await stub.authorizeMemory("user_test", other, 20)).toMatchObject({ seconds: 20 });
});
it("contains a provider's over-cap count without overdraft or an endless hold", async () => {
  const stub = await account(); await stub.authorizeMemory("user_test", operation, 20);
  used += 21;
  expect(await stub.settleMemory(operation)).toMatchObject({ pending: true });
  await expire(stub); await runDurableObjectAlarm(stub);
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS - 20 * MEMORY_UNITS_PER_SECOND);
  await runInDurableObject(stub, async (_instance, state) => {
    expect(await state.storage.get("memory_lease")).toMatchObject({ state: "closed", recovery: "usage" });
  });
  used -= 1; await runDurableObjectAlarm(stub);
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS - 20 * MEMORY_UNITS_PER_SECOND);
  used -= 3;
  await stub.authorizeMemory("user_test", other, 1); await stub.settleMemory(other);
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS - 17 * MEMORY_UNITS_PER_SECOND);
  expect(await stub.purgeMemory("user_test")).toEqual({ ok: true });
});
it("blocks new leases during an uncertain purge and completes it from the alarm", async () => {
  const stub = await account(); await stub.authorizeMemory("user_test", operation, 20);
  used += 5; failPurge = true;
  expect(await stub.purgeMemory("user_test")).toEqual({ error: "memory_unavailable" });
  expect(await stub.authorizeMemory("user_test", other, 20)).toEqual({ error: "memory_busy" });
  failPurge = false; await runDurableObjectAlarm(stub); used = 0;
  expect(await stub.authorizeMemory("user_test", other, 20)).toMatchObject({ seconds: 20 });
  await stub.settleMemory(other);
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS - 5 * MEMORY_UNITS_PER_SECOND);
});
it.each([503, 307])("recovers key issuance HTTP %i after opening the funded ceiling", async (status) => {
  const stub = await account(); keyStatus = status;
  expect(await stub.authorizeMemory("user_test", operation, 20)).toEqual({ error: "memory_unavailable" });
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS - 20 * MEMORY_UNITS_PER_SECOND);
  await runDurableObjectAlarm(stub);
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS);
});
it("sizes a new hold after reconciling a late refund", async () => {
  const stub = await account(); await stub.authorizeMemory("user_test", operation, 20);
  used += 10; await stub.settleMemory(operation);
  await stub.debit({ operation: "other-feature", amount_units: (await stub.account()).balance_units - MEMORY_UNITS_PER_SECOND, feature: "test" });
  used -= 10;
  expect(await stub.authorizeMemory("user_test", other, 20)).toMatchObject({ seconds: 11 });
});

it("namespaces key recovery by member even when two people choose the same operation", async () => {
  await (await account()).authorizeMemory("user_test", operation, 20);
  await (await account()).authorizeMemory("user_other", operation, 20);
  const ids = requests.filter((r) => r.method === "POST").map((r) => r.idempotency);
  expect(ids).toHaveLength(2);
  expect(ids[0]).not.toBe(ids[1]);
  expect(ids.every((id) => id && id.length <= 128)).toBe(true);
});
it("re-arms a failed purge after closing an empty lease cleared its alarm", async () => {
  const stub = await account(); oldBackend = true;
  await stub.authorizeMemory("user_test", operation, 20);
  failPurge = true;
  expect(await stub.purgeMemory("user_test")).toEqual({ error: "memory_unavailable" });
  await runInDurableObject(stub, async (_instance, state) => expect(await state.storage.getAlarm()).not.toBeNull());
  failPurge = false;
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS);
});
it("charges late verified usage within its original funding and never refunds written-off excess", async () => {
  const stub = await account(); await stub.authorizeMemory("user_test", operation, 20);
  await stub.settleMemory(operation);
  used += 3; await runDurableObjectAlarm(stub);
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS - 3 * MEMORY_UNITS_PER_SECOND);
  // An extra provider count cannot spend more than the 20 seconds this lease authorized.
  used += 18; await stub.authorizeMemory("user_test", other, 1);
  await stub.settleMemory(other);
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS - 20 * MEMORY_UNITS_PER_SECOND);
  used -= 1; await runDurableObjectAlarm(stub);
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS - 20 * MEMORY_UNITS_PER_SECOND);
  used += 1;
  const third = "01ARZ3NDEKTSV4RRFFQ69G5FAX";
  await stub.authorizeMemory("user_test", third, 1); await stub.settleMemory(third);
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS - 21 * MEMORY_UNITS_PER_SECOND);
});
it("recovers the same funded credential idempotently and refuses changed demand", async () => {
  const stub = await account();
  const first = await stub.authorizeMemory("user_test", operation, 20);
  const retry = await stub.authorizeMemory("user_test", operation, 20);
  expect(retry).toMatchObject({ raw_key: "spk_test_fake_device", seconds: 20 });
  expect(first).toMatchObject({ raw_key: "spk_test_fake_device", seconds: 20 });
  const ids = requests.filter((r) => r.method === "POST").map((r) => r.idempotency);
  expect(ids[0]).toBe(ids[1]);
  expect(await stub.authorizeMemory("user_test", operation, 21)).toEqual({ error: "operation_conflict" });
});

it("rolls the ledger and lease metadata back together if a durable transaction fails", async () => {
  const stub = await account(); await stub.account();
  await runInDurableObject(stub, async (_instance, state) => {
    await expect(state.storage.transaction(async (tx) => {
      state.storage.sql.exec("INSERT INTO entries (operation, delta_units, balance_units, feature, created_at) VALUES (?, ?, ?, ?, ?)", "rollback-probe", -1, SIGNUP_UNITS - 1, "test", new Date().toISOString());
      await tx.put("rollback_probe", true);
      throw new Error("synthetic rollback");
    })).rejects.toThrow("synthetic rollback");
    expect(await state.storage.get("rollback_probe")).toBeUndefined();
    expect(state.storage.sql.exec("SELECT 1 FROM entries WHERE operation = ?", "rollback-probe").toArray()).toHaveLength(0);
  });
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS);
});
it("never reopens a same-operation lease while opening, closing or expired", async () => {
  for (const phase of ["opening", "closing", "expired"] as const) {
    const stub = await account(); await stub.authorizeMemory("user_test", operation, 20);
    await runInDurableObject(stub, async (_instance, state) => {
      const lease = await state.storage.get<Record<string, unknown>>("memory_lease");
      await state.storage.put("memory_lease", { ...lease, ...(phase === "expired" ? { expires: Date.now() - 1 } : { state: phase }) });
    });
    const keys = requests.filter((r) => r.method === "POST").length;
    expect(await stub.authorizeMemory("user_test", operation, 20)).toEqual({ error: "memory_busy" });
    expect(requests.filter((r) => r.method === "POST")).toHaveLength(keys);
  }
});
it("never turns waived late usage into a refund of money it did not collect", async () => {
  const stub = await account(); await stub.authorizeMemory("user_test", operation, 20); await stub.settleMemory(operation);
  await stub.debit({ operation: "other-spend", amount_units: SIGNUP_UNITS - MEMORY_UNITS_PER_SECOND, feature: "test" });
  used += 3; await runDurableObjectAlarm(stub);
  expect((await stub.account()).balance_units).toBe(0);
  for (let i = 0; i < 3; i++) {
    used -= 1;
    await reconcileNow(stub);
    expect((await stub.account()).balance_units).toBe(i === 2 ? MEMORY_UNITS_PER_SECOND : 0);
  }
});
it("reconciles provider count oscillation at zero balance without reusing ledger ids", async () => {
  const stub = await account(); await stub.authorizeMemory("user_test", operation, 20); await stub.settleMemory(operation);
  await stub.debit({ operation: "empty-balance", amount_units: SIGNUP_UNITS, feature: "test" });
  for (const count of [3, 2, 3]) {
    used = 187 + count;
    await reconcileNow(stub);
  }
  const snapshot = await stub.account();
  expect(snapshot.balance_units).toBe(0);
  expect(snapshot.entries.filter((e) => e.feature === "memory_late")).toHaveLength(2);
  await runInDurableObject(stub, async (_instance, state) => {
    expect(await state.storage.get("memory_meter")).toMatchObject({ waived: 3 * MEMORY_UNITS_PER_SECOND });
    expect(await state.storage.getAlarm()).toBeNull();
  });
});
it("reconciles repeated refund and late provider count oscillation without wedging", async () => {
  const stub = await account(); await stub.authorizeMemory("user_test", operation, 20);
  used += 5; await stub.settleMemory(operation);
  for (const count of [3, 5, 3]) {
    used = 187 + count;
    await reconcileNow(stub);
    expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS - count * MEMORY_UNITS_PER_SECOND);
  }
});
