import { env, runInDurableObject, runDurableObjectAlarm } from "cloudflare:test";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { MEMORY_UNITS_PER_SECOND } from "../src/sparkleBudget";
import { SIGNUP_UNITS } from "../src/credits";
const operation = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
const other = "01ARZ3NDEKTSV4RRFFQ69G5FAW";
let used: number, cap: number;
let requests: { method: string; body: Record<string, unknown>; path: string }[];
let oldBackend: boolean, failClose: boolean;
beforeEach(() => {
  used = 187; cap = 0; requests = []; oldBackend = false; failClose = false;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const path = new URL(String(input)).pathname;
    const method = init?.method ?? "GET";
    const body = init?.body ? JSON.parse(String(init.body)) : {};
    requests.push({ method, path, body });
    expect(path).toMatch(/^\/public\/v1\/partner\/members\/user_test(?:\/keys)?$/);
    if (method === "PUT" || method === "POST") expect(new Headers(init?.headers).get("idempotency-key")).toBeTruthy();
    if (method === "PUT") {
      if (body.total_seconds === 0 && failClose) throw new Error("private upstream detail");
      cap = body.total_seconds;
      return Response.json(oldBackend ? { monthly_minutes: 300 } : { total_seconds: cap, used_seconds: used, organization_id: "org_member" });
    }
    if (method === "DELETE") return new Response(null, { status: 204 });
    return Response.json({ raw_key: "spk_test_fake_device", api_key: { id: "key_device" } });
  });
});
afterEach(() => vi.restoreAllMocks());
const account = () => env.CREDITS.get(env.CREDITS.newUniqueId());
it("charges measured seconds at 3 credits/minute and settles retries once", async () => {
  expect(MEMORY_UNITS_PER_SECOND).toBe(50_000);
  const stub = account();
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
  const stub = account();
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
  const stub = account(); oldBackend = true;
  expect(await stub.authorizeMemory("user_test", operation)).toEqual({ error: "memory_unavailable" });
  expect(requests.some((r) => r.method === "POST")).toBe(false);
  expect((await stub.account()).balance_units).toBe(0);
  oldBackend = false;
  await runDurableObjectAlarm(stub);
  expect((await stub.account()).balance_units).toBe(SIGNUP_UNITS);
});
it("retains holds on ambiguous close and durably retries before refunding", async () => {
  const stub = account(); await stub.authorizeMemory("user_test", operation);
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
  const stub = account();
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
  const stub = account();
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
