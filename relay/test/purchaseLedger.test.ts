import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CreditAccount, SIGNUP_UNITS } from "../src/credits";
import { MEMORY_UNITS_PER_SECOND } from "../src/sparkleBudget";
import worker from "../src/index";
import { RENEW_RETRY_MS } from "../src/deployMeter";

// RPC shapes are kept structural here so the same acceptance tests can run against a relay
// that has not implemented the purchase methods yet.
type NewMethods = {
  account(): Promise<Awaited<ReturnType<ReturnType<typeof env.CREDITS.get>["account"]>> & { problem?: string }>;
  createPurchaseOrder(input: unknown): Promise<any>;
  recordPurchaseSession(input: unknown): Promise<any>;
  purchaseOrder(order: string): Promise<any>;
  applyPurchase(input: unknown): Promise<any>;
  reversePurchase(input: unknown): Promise<any>;
  holdPurchase(input: unknown): Promise<any>;
  previewPurchaseResolution(hold: string, delta: number): Promise<any>;
  resolvePurchase(input: unknown): Promise<any>;
  purchaseResolution(id: string): Promise<any>;
  closeCreditAccount(): Promise<void>;
  closed(): Promise<boolean>;
};
type Account = Omit<ReturnType<typeof env.CREDITS.get>, keyof NewMethods> & NewMethods;
const api = (stub: unknown) => stub as Account;
const id = (n: number) => `01ARZ3NDEKTSV4RRFFQ69G5F${String(n).padStart(2, "0")}`;
const UNITS = 1_000_000_000;
const order = (n = 1) => ({ order: id(n), buyer: "user_test", issuer: env.CLERK_ISSUER, merchant: "acct_testmerchant", mode: "test",
  catalog: "packs_v1", pack: "credits_1000", price: "price_pack1000", tax_behavior: "exclusive", amount_minor: 1000, currency: "usd", credit_units: UNITS });
const purchase = (n = 1) => ({ order: id(n), session: `cs_test_order${n}`, payment_intent: `pi_order${n}`, mode: "test",
  catalog: "packs_v1", pack: "credits_1000", amount_minor: 1000, currency: "usd", credit_units: UNITS });
const refund = (n = 1) => ({ order: id(n), session: `cs_test_order${n}`, payment_intent: `pi_order${n}`, refund: `re_order${n}`, mode: "test" });
const hold = (n = 1, h = 11, reason = "dispute") => ({ order: id(n), hold: id(h), reason });
async function account(grant = false) {
  const p = api(env.CREDITS.get(env.CREDITS.newUniqueId()));
  await p.open(grant);
  return p;
}
async function prepared(n = 1, grant = false) {
  const p = await account(grant);
  expect(await p.createPurchaseOrder(order(n))).toEqual({ ok: true, duplicate: false });
  return p;
}
async function resolve(p: Account, h: string, delta = 0, resolution = 21) {
  const preview = await p.previewPurchaseResolution(h, delta);
  expect(preview.ok).toBe(true);
  const input = { ...preview.plan, resolution: id(resolution), operator: "test_operator" };
  return { input, receipt: await p.resolvePurchase(input) };
}

let used = 100, failClose = false;
let upstream: string[];
beforeEach(() => {
  used = 100; failClose = false; upstream = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const url = new URL(String(input)), method = init?.method ?? "GET";
    if (url.origin !== "https://sparkle.test") throw new Error("unexpected test request");
    upstream.push(method);
    if (method === "PUT") {
      const body = JSON.parse(String(init?.body));
      if (body.total_seconds === 0 && failClose) return new Response(null, { status: 503 });
      return Response.json({ total_seconds: body.total_seconds, used_seconds: used, organization_id: "org_test" });
    }
    if (method === "DELETE") return new Response(null, { status: 204 });
    return Response.json({ raw_key: "spk_test_fake_device", api_key: { id: "key_device" } });
  });
});
afterEach(() => vi.restoreAllMocks());

describe("purchase journal", () => {
  it("keeps test checkout disabled and exposes no public credit-write route", async () => {
    for (const path of ["/api/credits/checkout", "/api/stripe/webhook", "/api/credits/apply-purchase"]) {
      const response = await worker.fetch(new Request(`https://relay.test${path}`, { method: "POST", body: "{}" }), env);
      expect(response.status).toBe(path === "/api/credits/apply-purchase" ? 404 : 503);
    }
    expect((await worker.fetch(new Request("https://relay.test/api/credits", { method: "POST", body: "{}" }), env)).status).toBe(405);
  });
  it("applies a verified test purchase exactly once across concurrent retries and restart", async () => {
    const p = await prepared();
    const receipts = await Promise.all(Array.from({ length: 12 }, () => p.applyPurchase(purchase())));
    expect(receipts.filter((r) => r.ok && !r.duplicate)).toHaveLength(1);
    expect(receipts.every((r) => r.ok && r.credited_units === UNITS)).toBe(true);
    expect((await p.account()).balance_units).toBe(UNITS);
    await runInDurableObject(p, async (_, state) => {
      const restarted = api(new CreditAccount(state, env));
      expect(await restarted.applyPurchase(purchase())).toEqual({ ...receipts[0], duplicate: true });
      expect(state.storage.sql.exec("SELECT count(*) n FROM entries WHERE feature = 'purchase'").one().n).toBe(1);
    });
    const row = await p.purchaseOrder(id(1));
    expect(row).toMatchObject({ credited_units: UNITS, reversed_units: 0, state: "credited", session: "cs_test_order1" });
  });

  it("stores one full reversal and never changes the original purchase receipt", async () => {
    const p = await prepared();
    const receipt = await p.applyPurchase(purchase());
    const refunds = await Promise.all(Array.from({ length: 8 }, () => p.reversePurchase(refund())));
    expect(refunds.filter((r) => r.ok && !r.duplicate)).toHaveLength(1);
    expect(refunds.every((r) => r.ok && r.reversed_units === UNITS)).toBe(true);
    expect(await p.applyPurchase(purchase())).toEqual({ ...receipt, duplicate: true });
    expect((await p.account()).balance_units).toBe(0);
    expect((await p.purchaseOrder(id(1))).state).toBe("refunded");
    await runInDurableObject(p, async (_, state) => {
      expect(await api(new CreditAccount(state, env)).reversePurchase(refund())).toEqual({ ...refunds[0], duplicate: true });
      expect(state.storage.sql.exec("SELECT count(*) n FROM entries WHERE feature = 'purchase_refund'").one().n).toBe(1);
    });
  });

  it("pins order facts and session/payment-intent ownership without granting on a bind", async () => {
    const p = await prepared();
    expect(await p.createPurchaseOrder(order())).toEqual({ ok: true, duplicate: true });
    for (const change of [{ buyer: "user_other" }, { issuer: "https://other.test" }, { merchant: "acct_other" }, { price: "price_other" }, { credit_units: 2 * UNITS }, { tax_behavior: "inclusive" }]) {
      expect(await p.createPurchaseOrder({ ...order(), ...change })).toEqual({ ok: false, error: "operation_conflict" });
    }
    expect(await p.recordPurchaseSession({ order: id(1), session: "cs_test_order1" })).toEqual({ ok: true });
    expect((await p.account()).balance_units).toBe(0);
    expect(await p.recordPurchaseSession({ order: id(1), session: "cs_test_other" })).toEqual({ ok: false, error: "operation_conflict" });
    await p.createPurchaseOrder(order(2));
    expect(await p.applyPurchase({ ...purchase(2), session: "cs_test_order1" })).toEqual({ ok: false, error: "operation_conflict" });
    expect((await p.applyPurchase(purchase())).ok).toBe(true);
    expect(await p.applyPurchase({ ...purchase(2), payment_intent: "pi_order1" })).toEqual({ ok: false, error: "operation_conflict" });
    expect((await p.account()).balance_units).toBe(UNITS);
  });

  it("refuses mismatching payment facts, live mode, extra data and unsafe amounts", async () => {
    const p = await prepared();
    for (const change of [{ credit_units: 2 * UNITS }, { amount_minor: 1 }, { currency: "eur" }, { pack: "different" }, { catalog: "packs_v2" }]) {
      expect(await p.applyPurchase({ ...purchase(), ...change })).toEqual({ ok: false, error: "operation_conflict" });
    }
    for (const change of [{ mode: "live" }, { session: "cs_live_example" }, { event: "evt_not_payment_proof" }, { credit_units: NaN }, { credit_units: Number.MAX_SAFE_INTEGER + 1 }, { credit_units: -1 }, { credit_units: 0.5 }]) {
      expect(await p.applyPurchase({ ...purchase(), ...change })).toEqual({ ok: false, error: "invalid_purchase" });
    }
    expect((await p.account()).balance_units).toBe(0);
    expect((await p.purchaseOrder(id(1))).session).toBeNull();
  });

  it("does not initialize an account from a webhook or unknown order", async () => {
    const p = api(env.CREDITS.get(env.CREDITS.newUniqueId()));
    expect(await p.applyPurchase(purchase())).toEqual({ ok: false, error: "account_unopened" });
    expect(await p.createPurchaseOrder(order())).toEqual({ ok: false, error: "account_unopened" });
    expect(await p.purchaseOrder(id(1))).toBeNull();
    expect(await p.started()).toBe(false);
    await p.open(false);
    expect(await p.applyPurchase(purchase())).toEqual({ ok: false, error: "unknown_order" });
  });

  it("keeps checkout off by default while recovery of an existing test order still works", async () => {
    const p = await account();
    await runInDurableObject(p, async (instance) => {
      const worker = instance as unknown as { budgetEnv: { CREDIT_PURCHASES_MODE?: string } };
      worker.budgetEnv = { ...worker.budgetEnv, CREDIT_PURCHASES_MODE: undefined };
      expect(await api(instance).createPurchaseOrder(order())).toEqual({ ok: false, error: "purchases_unavailable" });
      worker.budgetEnv.CREDIT_PURCHASES_MODE = "test";
      expect((await api(instance).createPurchaseOrder(order())).ok).toBe(true);
      worker.budgetEnv.CREDIT_PURCHASES_MODE = undefined;
      expect((await api(instance).applyPurchase(purchase())).ok).toBe(true);
    });
  });

  it("does not grant after a full refund arrived before the payment completion", async () => {
    const p = await prepared();
    expect(await p.reversePurchase(refund())).toMatchObject({ ok: true, reversed_units: 0 });
    expect(await p.applyPurchase(purchase())).toEqual({ ok: false, error: "order_refunded" });
    expect((await p.account()).balance_units).toBe(0);
    expect((await p.purchaseOrder(id(1))).state).toBe("refunded");
  });

  it("serializes grants, reversal and concurrent spends without a negative or inconsistent journal", async () => {
    const p = await prepared();
    await Promise.all([p.applyPurchase(purchase()), ...Array.from({ length: 12 }, (_, n) => p.debit({ operation: `usage:${n}`, amount_units: UNITS / 4, feature: "test" }))]);
    const result = await p.reversePurchase(refund());
    expect(result.ok || result.error === "billing_hold").toBe(true);
    const snapshot = await p.account();
    expect(snapshot.entries.reduce((n: number, e: { delta_units: number }) => n + e.delta_units, 0)).toBe(snapshot.balance_units);
    expect(snapshot.entries.every((e: { balance_units: number }) => e.balance_units >= 0 && Number.isSafeInteger(e.balance_units))).toBe(true);
    expect(snapshot.entries.filter((e: { feature: string }) => e.feature === "purchase")).toHaveLength(1);
  });

  it("rolls back a journal grant if recording its receipt fails", async () => {
    const p = await prepared();
    await runInDurableObject(p, (_, state) => {
      state.storage.sql.exec("CREATE TRIGGER fail_purchase_receipt BEFORE UPDATE OF grant_receipt ON purchase_orders BEGIN SELECT RAISE(ABORT, 'test storage failure'); END");
    });
    expect(await p.applyPurchase(purchase())).toEqual({ ok: false, error: "billing_unavailable" });
    expect((await p.account()).balance_units).toBe(0);
    expect((await p.purchaseOrder(id(1))).credited_units).toBe(0);
    await runInDurableObject(p, (_, state) => { state.storage.sql.exec("DROP TRIGGER fail_purchase_receipt"); });
    expect((await p.applyPurchase(purchase())).ok).toBe(true);
  });

  it("reserves the financial receipt namespaces from ordinary debits", async () => {
    const p = await account(true);
    for (const operation of ["purchase:acct_test:test:cs_test_x", "purchase-refund:acct_test:test:cs_test_x", "purchase-resolve:acct_test:test:x"]) {
      expect(await p.debit({ operation, amount_units: 1, feature: "purchase" })).toEqual({ ok: false, error: "invalid_charge" });
    }
    expect((await p.account()).balance_units).toBe(SIGNUP_UNITS);
  });
});

describe("recoverable billing holds", () => {
  it("keeps a paid preview live and retries a held renewal without an insufficient-credit pause", async () => {
    const user = `user_${crypto.randomUUID().replaceAll("-", "")}`;
    const p = api(env.CREDITS.get(env.CREDITS.idFromName(user)));
    await p.open(true);
    await p.createPurchaseOrder({ ...order(), buyer: user }); await p.applyPurchase(purchase());
    await p.reserveDeploy("held-site", "2026-12-30");
    const meter = env.DEPLOY_METERS.get(env.DEPLOY_METERS.newUniqueId());
    expect((await meter.beforeDeploy(user, "held-site", "ydp-heldsite")).ok).toBe(true);
    await p.holdPurchase(hold());
    expect((await meter.beforeDeploy(user, "held-site", "ydp-heldsite")).ok).toBe(true);
    await runInDurableObject(meter, async (_, state) => {
      const kept = await state.storage.get<object>("meter");
      await state.storage.put("meter", { ...kept, paid_until: Date.now() - 1 });
    });
    expect(await meter.beforeDeploy(user, "held-site", "ydp-heldsite")).toEqual({ ok: false, error: "billing_hold" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    await runDurableObjectAlarm(meter);
    expect((await meter.status()).state).toBe("live");
    const alarm = await runInDurableObject(meter, (_, state) => state.storage.getAlarm());
    expect(alarm! - Date.now()).toBeGreaterThan(RENEW_RETRY_MS - 60_000);
    expect(upstream).toEqual([]);
  });

  it.each(["partial_refund", "dispute", "spent_refund"])("resolves %s explicitly, once, with an immutable audit receipt", async (reason) => {
    const p = await prepared();
    await p.applyPurchase(purchase());
    expect(await p.holdPurchase(hold(1, 11, reason))).toMatchObject({ ok: true, active: true });
    expect((await p.account()).problem).toBe("billing_hold");
    expect(await p.debit({ operation: "held", amount_units: 1, feature: "test" })).toEqual({ ok: false, error: "billing_hold" });
    expect(await p.authorizeMemory("user_test", id(30), 1)).toEqual({ error: "billing_hold" });
    expect(await p.reserveSpeech(id(31), "clip", 10, 10, 1)).toBe("billing_hold");
    expect(await p.debit({ operation: "deploy:project:1", amount_units: 1, feature: "deploy_pack" })).toEqual({ ok: false, error: "billing_hold" });
    const { input, receipt } = await resolve(p, id(11), -100);
    expect(receipt).toMatchObject({ ok: true, adjusted_units: -100, duplicate: false });
    expect((await p.account()).problem).toBeUndefined();
    await p.debit({ operation: "later", amount_units: 1, feature: "test" });
    expect(await p.resolvePurchase(input)).toEqual({ ...receipt, duplicate: true });
    expect(await p.resolvePurchase({ ...input, delta_units: -101 })).toEqual({ ok: false, error: "operation_conflict" });
    expect((await p.purchaseResolution(id(21))).facts.operator).toBe("test_operator");
    expect(await p.holdPurchase(hold(1, 11, reason))).toEqual({ ok: true, hold: id(11), active: false, duplicate: true });
    expect((await p.account()).balance_units).toBe(UNITS - 101);
  });

  it("requires a new preview after an order or balance changes, and clearing one hold leaves another", async () => {
    const p = await prepared(); await p.applyPurchase(purchase());
    await p.holdPurchase(hold());
    const preview = await p.previewPurchaseResolution(id(11), 0);
    await p.holdPurchase(hold(1, 12));
    expect(await p.resolvePurchase({ ...preview.plan, resolution: id(21), operator: "test_operator" })).toEqual({ ok: false, error: "stale_resolution" });
    await resolve(p, id(11), 0);
    expect((await p.account()).problem).toBe("billing_hold");
    await resolve(p, id(12), 0, 22);
    expect((await p.account()).problem).toBeUndefined();
  });

  it("does not spend a later purchase to resolve an older shortfall automatically", async () => {
    const p = await prepared(); await p.applyPurchase(purchase());
    await p.debit({ operation: "spent", amount_units: UNITS, feature: "test" });
    expect(await p.reversePurchase(refund())).toEqual({ ok: false, error: "billing_hold" });
    await p.createPurchaseOrder(order(2)); await p.applyPurchase(purchase(2));
    expect((await p.account()).problem).toBe("billing_hold");
    expect((await p.account()).balance_units).toBe(UNITS);
    expect(await p.reversePurchase(refund())).toEqual({ ok: false, error: "billing_hold" });
    const preview = await p.previewPurchaseResolution(`full-refund:${id(1)}`, 0);
    expect(preview.plan.acknowledged_unreversed_units).toBe(UNITS);
    const input = { ...preview.plan, resolution: id(21), operator: "test_operator" };
    expect(await p.resolvePurchase({ ...input, acknowledged_unreversed_units: 0 })).toEqual({ ok: false, error: "stale_resolution" });
    expect((await p.resolvePurchase(input)).ok).toBe(true);
    expect((await p.account()).balance_units).toBe(UNITS);
    expect(await p.reversePurchase(refund())).toMatchObject({ ok: true, reversed_units: 0, duplicate: true });
  });

  it.each(["speech", "Memory"])("refuses a later grant while a refund waits for %s recovery", async (reservation) => {
    const p = await prepared();
    const receipt = await p.applyPurchase(purchase());
    expect(receipt.ok).toBe(true);
    expect((await p.debit({ operation: "spent", amount_units: 900_000_000, feature: "test" })).ok).toBe(true);
    if (reservation === "speech") expect(await p.reserveSpeech(id(30), "clip", 20, 20, 10)).toBeNull();
    else {
      expect(await p.authorizeMemory("user_test", id(30), 20)).toMatchObject({ seconds: 20 });
      used++; failClose = true;
    }
    expect(await p.reversePurchase(refund())).toEqual({ ok: false, error: "billing_recovery_pending" });
    expect((await p.account()).problem).toBe("billing_hold");
    expect((await p.createPurchaseOrder(order(2))).ok).toBe(true);
    expect(await p.applyPurchase(purchase(2))).toEqual({ ok: false, error: "billing_recovery_pending" });
    expect((await p.purchaseOrder(id(2))).credited_units).toBe(0);
    expect(await p.applyPurchase(purchase())).toEqual({ ...receipt, duplicate: true });
    if (reservation === "speech") await p.finishSpeech("clip", true, 20);
    else failClose = false;
    expect(await p.reversePurchase(refund())).toEqual({ ok: false, error: "billing_hold" });
    expect((await p.applyPurchase(purchase(2))).ok).toBe(true);
    expect(await p.reversePurchase(refund())).toEqual({ ok: false, error: "billing_hold" });
    expect((await p.account()).balance_units).toBe(reservation === "speech" ? 1_100_000_000 : 1_099_950_000);
    expect((await p.account()).problem).toBe("billing_hold");
  });

  it("allows a later grant after a full refund settles without a shortfall", async () => {
    const p = await prepared();
    expect((await p.applyPurchase(purchase())).ok).toBe(true);
    expect(await p.reversePurchase(refund())).toMatchObject({ ok: true, reversed_units: UNITS });
    expect((await p.createPurchaseOrder(order(2))).ok).toBe(true);
    expect((await p.applyPurchase(purchase(2))).ok).toBe(true);
    expect((await p.account()).balance_units).toBe(UNITS);
  });

  it("reconciles an active Memory reservation before reversing and retains recovery on provider failure", async () => {
    const p = await prepared(1, true); await p.applyPurchase(purchase());
    await p.authorizeMemory("user_test", id(30), 20);
    used += 4; failClose = true;
    expect(await p.reversePurchase(refund())).toEqual({ ok: false, error: "billing_recovery_pending" });
    expect((await p.account()).problem).toBe("billing_hold");
    expect(await p.authorizeMemory("user_test", id(31), 1)).toEqual({ error: "billing_hold" });
    failClose = false;
    expect(await p.reversePurchase(refund())).toMatchObject({ ok: true, reversed_units: UNITS });
    expect((await p.account()).balance_units).toBe(SIGNUP_UNITS - 4 * MEMORY_UNITS_PER_SECOND);
    expect((await p.account()).problem).toBeUndefined();
    expect(upstream).toContain("DELETE");
  });

  it("lets a speech reservation settle its withheld audio before resolving the hold", async () => {
    const p = await prepared(); await p.applyPurchase(purchase());
    expect(await p.reserveSpeech(id(30), "clip", 20, 20, 10)).toBeNull();
    expect(await p.deliverSpeech("clip", 5)).toBe(true);
    expect(await p.holdPurchase(hold())).toEqual({ ok: false, error: "billing_recovery_pending" });
    expect(await p.deliverSpeech("clip", 1)).toBe(false);
    expect(await p.previewPurchaseResolution(id(11), 0)).toEqual({ ok: false, error: "billing_recovery_pending" });
    await p.finishSpeech("clip", true, 5);
    expect((await p.account()).balance_units).toBe(UNITS);
    expect((await resolve(p, id(11))).receipt.ok).toBe(true);
  });

  it("recovers an abandoned speech reservation without a purchase alarm", async () => {
    const p = await prepared(); await p.applyPurchase(purchase());
    await p.reserveSpeech(id(30), "clip", 20, 20, 10);
    expect(await p.holdPurchase(hold())).toEqual({ ok: false, error: "billing_recovery_pending" });
    await runInDurableObject(p, (_, state) => { state.storage.sql.exec("UPDATE speech_active SET expires = 0"); });
    expect((await resolve(p, id(11))).receipt.ok).toBe(true);
    expect((await p.account()).balance_units).toBe(UNITS);
  });

  it("refuses a grant that could overflow on a later reservation refund", async () => {
    const p = await prepared(1, true);
    await p.authorizeMemory("user_test", id(30), 20);
    await runInDurableObject(p, (_, state) => {
      state.storage.sql.exec("UPDATE entries SET balance_units = ? WHERE sequence = (SELECT max(sequence) FROM entries)", Number.MAX_SAFE_INTEGER - UNITS);
    });
    expect(await p.applyPurchase(purchase())).toEqual({ ok: false, error: "unsafe_balance" });
    expect((await p.purchaseOrder(id(1))).credited_units).toBe(0);
  });

  it("never reopens a deleted account, including a webhook, operator retry or a later sign-up open", async () => {
    const p = await prepared(); await p.applyPurchase(purchase()); await p.holdPurchase(hold());
    const preview = await p.previewPurchaseResolution(id(11), 0);
    await p.closeCreditAccount();
    expect(await p.closed()).toBe(true);
    for (const result of [await p.applyPurchase(purchase()), await p.reversePurchase(refund()), await p.createPurchaseOrder(order(2)),
      await p.resolvePurchase({ ...preview.plan, resolution: id(21), operator: "test_operator" })]) expect(result).toEqual({ ok: false, error: "account_closed" });
    await p.open(true);
    expect(await p.debit({ operation: "after", amount_units: 1, feature: "test" })).toEqual({ ok: false, error: "account_closed" });
    expect((await p.account()).balance_units).toBe(UNITS);
    await runInDurableObject(p, async (_, state) => { expect(await api(new CreditAccount(state, env)).closed()).toBe(true); });
    const empty = api(env.CREDITS.get(env.CREDITS.newUniqueId()));
    await empty.closeCreditAccount(); await empty.open(true);
    expect(await empty.started()).toBe(false);
  });
});
