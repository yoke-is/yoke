import { env, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { importPKCS8, SignJWT } from "jose";
import Stripe from "stripe";
import { StripeTestOperator } from "../src/stripeOperator";
import { CreditAccount } from "../src/credits";
import worker, { type Env } from "../src/index";
import { billingId, closeStripeTestAccount, PACKS, STRIPE_VERSION } from "../src/stripeCredits";

const origin = "https://stripe-isolated.test", merchant = "acct_testmerchant", attempt = "01ARZ3NDEKTSV4RRFFQ69G5FAV";
let buyer: string, sequence = 0;
const secret = "whsec_only_a_synthetic_test_secret";
let settings: Env, bearer: string, account: ReturnType<typeof env.CREDITS.get>;
let session: any, pi: any, requests: { path: string; method: string; body: URLSearchParams; headers: Headers }[], upstream = 200;
const sdk = new Stripe("rk_test_synthetic");
beforeEach(async () => {
  buyer = `user_stripe_test_${++sequence}`;
  settings = { ...env, STRIPE_TEST_KEY: "rk_test_synthetic", STRIPE_WEBHOOK_SECRET: secret, STRIPE_TEST_ORIGIN: origin,
    STRIPE_TEST_ISSUER: env.CLERK_ISSUER, STRIPE_TEST_MERCHANT: merchant, STRIPE_TEST_CREDITS: env.CREDITS,
    CREDIT_PURCHASES_MODE: "test", ROOMS_RL: { limit: async () => ({ success: true }) } } as unknown as Env;
  account = env.CREDITS.get(env.CREDITS.idFromName(`${env.CLERK_ISSUER}|${merchant}|test|${buyer}`));
  await account.open(false, true);
  bearer = await new SignJWT({ client_id: env.CLERK_AUDIENCE }).setProtectedHeader({ alg: "RS256", typ: "at+jwt" }).setSubject(buyer)
    .setIssuer(env.CLERK_ISSUER).setExpirationTime("1h").sign(await importPKCS8(env.TEST_JWT_PRIVATE, "RS256"));
  requests = []; upstream = 200;
  const order = await billingId(env.CLERK_ISSUER, merchant, buyer, attempt);
  pi = { id: "pi_testpayment", object: "payment_intent", livemode: false, amount: 1000, amount_received: 1000, currency: "usd", status: "succeeded", metadata: { yoke_order: order, yoke_buyer: buyer } };
  session = { id: "cs_test_payment", object: "checkout.session", mode: "payment", livemode: false, currency: "usd", amount_subtotal: 1000, amount_total: 1000,
    payment_status: "paid", payment_intent: pi.id, metadata: pi.metadata, automatic_tax: { enabled: true, status: "complete" }, total_details: { amount_discount: 0 }, url: "https://checkout.stripe.com/c/pay/synthetic" };
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init), url = new URL(req.url);
    expect(url.origin).toBe("https://api.stripe.com");
    const seen = { path: url.pathname, method: req.method, headers: req.headers, body: new URLSearchParams(await req.text()) }; requests.push(seen);
    if (upstream !== 200) return Response.json({ error: { message: "synthetic upstream failure" } }, { status: upstream });
    if (url.pathname.startsWith("/v1/prices/")) {
      const pack = PACKS.find(p => url.pathname.endsWith(p.price))!;
      return Response.json({ object: "price", id: pack.price, livemode: false, active: true, type: "one_time", currency: "usd", unit_amount: pack.amount_minor,
        tax_behavior: "unspecified", metadata: { credits: String(pack.credits) }, product: "prod_Vthxe46FvBZSjt" });
    }
    if (url.pathname === "/v1/checkout/sessions" && req.method === "POST") {
      return Response.json(session);
    }
    if (url.pathname.endsWith("/line_items")) return Response.json({ data: [{ quantity: 1, price: { id: PACKS[0].price } }], has_more: false });
    if (url.pathname === "/v1/checkout/sessions" && req.method === "GET") return Response.json({ data: [session], has_more: false });
    if (url.pathname.startsWith("/v1/checkout/sessions/")) return Response.json(session);
    if (url.pathname.startsWith("/v1/payment_intents/")) return Response.json(pi);
    throw new Error("unexpected Stripe request: " + url.pathname);
  });
});
afterEach(() => vi.restoreAllMocks());
async function call(path: string, method = "GET", body?: unknown, auth = bearer) {
  return worker.fetch(new Request(origin + path, { method, headers: { authorization: `Bearer ${auth}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), settings);
}
async function create() {
  const res = await call("/api/credits/checkout", "POST", { pack: "credits_1000", attempt });
  expect(res.status).toBe(200); return await res.json() as any;
}
async function event(type = "checkout.session.completed", object = session, changes = {}) {
  const payload = JSON.stringify({ id: "evt_test", object: "event", type, api_version: STRIPE_VERSION, livemode: false,
    created: Math.floor(Date.now() / 1000), data: { object }, ...changes });
  const header = await sdk.webhooks.generateTestHeaderStringAsync({ payload, secret, cryptoProvider: Stripe.createSubtleCryptoProvider() });
  return worker.fetch(new Request(origin + "/api/stripe/webhook", { method: "POST", headers: { "stripe-signature": header }, body: payload }), settings);
}

it("binds an authenticated attempt before Stripe and creates only one session across completed-response retries", async () => {
  const first = await create(), second = await create();
  expect(first).toEqual(second);
  const creates = requests.filter(r => r.method === "POST"); expect(creates).toHaveLength(1);
  expect(creates[0].body.get("automatic_tax[enabled]")).toBe("true");
  expect(creates[0].body.get("line_items[0][price]")).toBe(PACKS[0].price);
  expect(creates[0].body.get("payment_intent_data[metadata][yoke_buyer]")).toBe(buyer);
  expect(creates[0].body.get("success_url")).toBe(origin + "/api/credits/return");
  expect(creates[0].headers.get("idempotency-key")).toBe("yoke-test-" + first.order);
  expect((await call("/api/credits/checkout", "POST", { pack: "credits_2500", attempt })).status).toBe(409);
  expect((await account.purchaseOrder(first.order))!.tax_behavior).toBe("unspecified");
});
it("signed completion and intent success grant once without browser return, across a restart and concurrent replay", async () => {
  await create();
  expect((await event()).status).toBe(200);
  await runInDurableObject(account, async (_instance, state) => {
    const recovered = new CreditAccount(state, env);
    const receipt = await recovered.applyPurchase({ order: session.metadata.yoke_order, session: session.id, payment_intent: pi.id, mode: "test", catalog: "stripe_test_v1", pack: "credits_1000", amount_minor: 1000, currency: "usd", credit_units: 1_000_000_000 });
    expect(receipt).toMatchObject({ ok: true, duplicate: true });
  });
  const replays = await Promise.all(Array.from({ length: 8 }, (_, i) => i % 2 ? event("payment_intent.succeeded", pi) : event()));
  expect(replays.map(r => r.status)).toEqual(Array(8).fill(200));
  const snap = await account.account();
  expect(snap.balance_units).toBe(1_000_000_000);
  expect(snap.entries.filter(e => e.feature === "purchase")).toHaveLength(1);
  expect(snap.entries.find(e => e.feature === "purchase")!.operation).toBe("purchase:acct_testmerchant:test:pi_testpayment");
});
it("full refund before success prevents a later grant, and duplicate full refunds never double-debit", async () => {
  await create();
  const charge = { id: "ch_testpayment", object: "charge", payment_intent: pi.id, amount: 1000, amount_refunded: 1000, livemode: false, currency: "usd" };
  expect((await event("charge.refunded", charge)).status).toBe(200);
  expect((await event()).status).toBe(200);
  expect((await event("charge.refunded", charge)).status).toBe(200);
  expect((await account.account()).balance_units).toBe(0);
});
it("a full refund after grant reverses exactly once and cannot take a later purchase", async () => {
  await create(); await event();
  const charge = { id: "ch_testpayment", object: "charge", payment_intent: pi.id, amount_refunded: 1000, livemode: false, currency: "usd" };
  expect((await event("charge.refunded", charge)).status).toBe(200);
  expect((await event("charge.refunded", charge)).status).toBe(200);
  const snap = await account.account(); expect(snap.balance_units).toBe(0);
  expect(snap.entries.filter(e => e.feature === "purchase_refund")).toHaveLength(1);
});
it("a dispute payload uses its PaymentIntent, revokes once and keeps an audited recovery hold", async () => {
  await create(); await event();
  const dispute = { id: "dp_testpayment", object: "dispute", payment_intent: pi.id, charge: "ch_testpayment", amount: 1000, livemode: false, currency: "usd" };
  expect((await event("charge.dispute.created", dispute)).status).toBe(200);
  expect((await account.account()).balance_units).toBe(0);
  expect((await account.account()).problem).toBe("billing_hold");
  expect((await event()).status).toBe(200);
  expect((await event("charge.dispute.created", dispute)).status).toBe(200);
  expect((await account.account()).balance_units).toBe(0);
});
it("partial or spent refunds stay held; they do not invent a partial refund policy", async () => {
  const { order } = await create(); await event();
  expect((await event("charge.refunded", { id: "ch_testpayment", object: "charge", payment_intent: pi.id, amount_refunded: 200, currency: "usd", livemode: false })).status).toBe(200);
  expect((await account.account()).problem).toBe("billing_hold");
  expect((await account.account()).balance_units).toBe(1_000_000_000);
  expect((await account.purchaseOrder(order))!.holds[0].reason).toBe("partial_refund");
});
it("wrong signatures, live/mismatched merchant or API version never grant", async () => {
  await create();
  const bad = await worker.fetch(new Request(origin + "/api/stripe/webhook", { method: "POST", body: "{}", headers: { "stripe-signature": "bad" } }), settings);
  expect(bad.status).toBe(400);
  for (const changed of [{ livemode: true }, { account: "acct_other" }, { api_version: "old" }]) expect((await event(undefined, undefined, changed)).status).toBe(400);
  expect((await account.account()).balance_units).toBe(0);
});
it("missing config, arbitrary buyer/amount/return URL, other issuer and closed accounts fail safely", async () => {
  expect((await call("/api/credits/checkout", "POST", { pack: "credits_1000", attempt, buyer: "user_other" })).status).toBe(400);
  expect((await call("/api/credits/packs", "GET", undefined, "not-a-token")).status).toBe(401);
  settings.STRIPE_TEST_KEY = "sk_live_forbidden";
  expect((await call("/api/credits/packs")).status).toBe(503);
  settings.STRIPE_TEST_KEY = "rk_test_synthetic";
  await account.closeCreditAccount();
  expect((await call("/api/credits/checkout", "POST", { pack: "credits_1000", attempt })).status).toBe(409);
  expect(requests.filter(r => r.method === "POST")).toHaveLength(0);
});
it("returns retryable failure until fulfillment commits, never exposes Stripe errors or stores payloads", async () => {
  const { order } = await create(); upstream = 403;
  expect((await event()).status).toBe(503);
  expect((await account.purchaseOrder(order))!.credited_units).toBe(0);
  upstream = 200; expect((await event()).status).toBe(200);
  await runInDurableObject(account, async (_instance, state) => {
    const text = JSON.stringify(state.storage.sql.exec("SELECT facts FROM purchase_orders").toArray());
    expect(text).not.toContain("checkout.stripe.com"); expect(text).not.toContain("rk_test"); expect(text).not.toContain("billing_details");
  });
});
it("kill switch stops creation but signed settlement and the fixed browser return keep working", async () => {
  await create(); settings.CREDIT_PURCHASES_MODE = undefined;
  expect((await call("/api/credits/checkout", "POST", { pack: "credits_1000", attempt })).status).toBe(503);
  expect((await event()).status).toBe(200);
  const page = await call("/api/credits/return?success=true");
  expect(page.status).toBe(200); expect(await page.text()).toContain("Return to Yoke");
  expect(page.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
});

it("isolated balances reflect purchases while the paid ledger stays unchanged; deletion closes both recovery and stale-token creation", async () => {
  await create(); await event();
  expect((await (await call("/api/credits")).json() as any).balance_units).toBe(1_000_000_000);
  const paid = env.CREDITS.get(env.CREDITS.idFromName(buyer));
  expect(await paid.started()).toBe(false);
  await closeStripeTestAccount(settings, { user: buyer, issuer: env.CLERK_ISSUER });
  expect((await event()).status).toBe(409);
  expect((await call("/api/credits")).status).toBe(409);
  expect((await call("/api/credits/checkout", "POST", { pack: "credits_1000", attempt })).status).toBe(409);
  expect(await account.closed()).toBe(true);
});

it("private test operator previews, audits and replays an explicit adjustment; unauthorized or stale decisions fail", async () => {
  const { order } = await create(); await event();
  await event("charge.refunded", { id: "ch_testpayment", object: "charge", payment_intent: pi.id, amount_refunded: 200, currency: "usd", livemode: false });
  const row = (await account.purchaseOrder(order))!;
  const input = { buyer, order, operator: "operator_test", acknowledge_event_window: true as const, hold: row.holds[0].hold, delta_units: -200_000_000 };
  const e = { ...settings, STRIPE_TEST_OPERATORS: "operator_test" };
  const operator = new StripeTestOperator({} as ExecutionContext, e);
  await expect(operator.preview({ ...input, operator: "not_allowed" })).rejects.toThrow("operator_unavailable");
  const preview = await operator.preview(input);
  expect(preview.preview.ok).toBe(true);
  if (!preview.preview.ok) throw new Error("preview unexpectedly refused");
  const plan = { ...preview.preview.plan, resolution: await billingId("operator", order), operator: input.operator };
  const applied = await operator.apply({ ...input, plan }); expect(applied).toMatchObject({ ok: true, adjusted_units: -200_000_000 });
  expect(await operator.apply({ ...input, plan })).toMatchObject({ ok: true, duplicate: true });
  expect((await account.account()).balance_units).toBe(800_000_000);
  expect(await account.purchaseResolution(plan.resolution)).not.toBeNull();
  expect((await account.purchaseOrder(order))!.holds).toHaveLength(0);
  expect((await call("/api/credits/resolve", "POST", plan)).status).toBe(404);
});

it("cart, buyer, mode, tax and payment facts must agree before any grant", async () => {
  await create();
  const snapshots = [() => { session.amount_subtotal = 999; }, () => { pi.metadata = { ...pi.metadata, yoke_buyer: "user_other" }; },
    () => { pi.livemode = true; }, () => { session.mode = "subscription"; }];
  const originalSession = structuredClone(session), originalPi = structuredClone(pi);
  for (const change of snapshots) {
    session = structuredClone(originalSession); pi = structuredClone(originalPi); change();
    expect((await event()).status).toBeGreaterThanOrEqual(400);
    expect((await account.account()).balance_units).toBe(0);
  }
  session = structuredClone(originalSession); pi = structuredClone(originalPi);
  session.automatic_tax.status = "requires_location_inputs";
  expect((await event()).status).toBe(200); expect((await account.account()).balance_units).toBe(0);
  session = structuredClone(originalSession); pi.status = "processing";
  expect((await event()).status).toBe(200); expect((await account.account()).balance_units).toBe(0);
});
it("unrelated signed account events are acknowledged without creating an order", async () => {
  pi.metadata = {};
  expect((await event("payment_intent.succeeded", pi)).status).toBe(200);
  expect(requests.some(r => r.path === "/v1/checkout/sessions")).toBe(false);
  expect(await account.started()).toBe(true);
  expect((await account.account()).balance_units).toBe(0);
});

it("an unpaid session without a PaymentIntent remains readable and expiry never grants", async () => {
  session.payment_intent = null; session.payment_status = "unpaid"; session.status = "open";
  const { order } = await create();
  const pending = await call(`/api/credits/orders/${order}`);
  expect(pending.status).toBe(200); expect(await pending.json()).toMatchObject({ state: "pending", problem: "payment_pending", credited_units: 0 });
  expect((await event()).status).toBe(200);
  session.status = "expired";
  expect(await (await call(`/api/credits/orders/${order}`)).json()).toMatchObject({ state: "expired", problem: "order_expired" });
  expect((await account.account()).balance_units).toBe(0);
});

it("a later partial refund opens a new hold after the first was settled", async () => {
  const { order } = await create(); await event();
  const charge = { id: "ch_testpayment", object: "charge", payment_intent: pi.id, amount_refunded: 200, currency: "usd", livemode: false };
  expect((await event("charge.refunded", charge)).status).toBe(200);
  const hold = (await account.purchaseOrder(order))!.holds[0].hold;
  const preview = await account.previewPurchaseResolution(hold, -200_000_000);
  if (!preview.ok) throw new Error("preview refused");
  expect(await account.resolvePurchase({ ...preview.plan, resolution: await billingId("settle", order), operator: "operator_test" })).toMatchObject({ ok: true });
  expect((await event("charge.refunded", { ...charge, amount_refunded: 500 })).status).toBe(200);
  expect((await account.account()).problem).toBe("billing_hold");
  expect((await account.purchaseOrder(order))!.holds[0].hold).not.toBe(hold);
  expect((await event("charge.refunded", { ...charge, amount_refunded: 500 })).status).toBe(200);
  expect((await account.purchaseOrder(order))!.holds).toHaveLength(1);
});
it("a partial refund delivered before success preserves credited facts for review", async () => {
  const { order } = await create();
  expect((await event("charge.refunded", { id: "ch_testpayment", object: "charge", payment_intent: pi.id, amount_refunded: 200, currency: "usd", livemode: false })).status).toBe(200);
  expect((await account.purchaseOrder(order))!.credited_units).toBe(1_000_000_000);
  const response = await call(`/api/credits/orders/${order}`);
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ state: "review", problem: "billing_hold" });
});
it("operator preview refuses another order's hold for the same buyer", async () => {
  const { order } = await create(); await event();
  const other = await billingId("other", order), hold = await billingId("other-hold", order);
  const facts = (await account.purchaseOrder(order))!;
  expect(await account.createPurchaseOrder({ order: other, buyer, issuer: facts.issuer, merchant, mode: "test", catalog: facts.catalog, pack: facts.pack, price: facts.price, tax_behavior: "unspecified", amount_minor: 1000, currency: "usd", credit_units: facts.credit_units })).toMatchObject({ ok: true });
  expect(await account.holdPurchase({ order: other, hold, reason: "partial_refund" })).toMatchObject({ ok: true });
  const operator = new StripeTestOperator({} as ExecutionContext, { ...settings, STRIPE_TEST_OPERATORS: "operator_test" });
  await expect(operator.preview({ buyer, order, operator: "operator_test", acknowledge_event_window: true, hold, delta_units: 0 })).rejects.toThrow("operator_unavailable");
});
it("signed unrelated refunds and disputes without a PaymentIntent are acknowledged", async () => {
  for (const type of ["charge.refunded", "charge.dispute.created"]) expect((await event(type, { id: "unrelated", payment_intent: null })).status).toBe(200);
  expect(requests).toHaveLength(0);
});
it("a lost Session response retries the same Stripe idempotency key", async () => {
  const original = vi.mocked(fetch).getMockImplementation()!;
  let lost = true;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
    const req = new Request(input, init);
    const response = await original(req);
    if (lost && req.method === "POST" && new URL(req.url).pathname === "/v1/checkout/sessions") { lost = false; throw new Error("lost response"); }
    return response;
  });
  expect((await call("/api/credits/checkout", "POST", { pack: "credits_1000", attempt })).status).toBe(503);
  await create();
  const creates = requests.filter(r => r.method === "POST");
  expect(creates).toHaveLength(2);
  expect(creates[0].headers.get("idempotency-key")).toBe(creates[1].headers.get("idempotency-key"));
});
it("an unbound order older than 23 hours never creates a second Session", async () => {
  upstream = 503;
  expect((await call("/api/credits/checkout", "POST", { pack: "credits_1000", attempt })).status).toBe(503);
  upstream = 200;
  await create();
  await runInDurableObject(account, async (_instance, state) => {
    state.storage.sql.exec("UPDATE purchase_orders SET session = NULL, intent = NULL, created = ?", Date.now() - 24 * 60 * 60_000);
  });
  const count = requests.filter(r => r.method === "POST").length;
  expect((await call("/api/credits/checkout", "POST", { pack: "credits_1000", attempt })).status).toBe(503);
  expect(requests.filter(r => r.method === "POST")).toHaveLength(count);
});

it("operator apply binds both a new adjustment and its replay to the selected order", async () => {
  const { order } = await create(); await event();
  await event("charge.refunded", { id: "ch_testpayment", object: "charge", payment_intent: pi.id, amount_refunded: 200, currency: "usd", livemode: false });
  const facts = (await account.purchaseOrder(order))!, hold = facts.holds[0].hold;
  const input = { buyer, order, operator: "operator_test", acknowledge_event_window: true as const };
  const operator = new StripeTestOperator({} as ExecutionContext, { ...settings, STRIPE_TEST_OPERATORS: "operator_test" });
  const preview = await operator.preview({ ...input, hold, delta_units: -200_000_000 });
  if (!preview.preview.ok) throw new Error("preview refused");
  const plan = { ...preview.preview.plan, resolution: await billingId("cross-order", order), operator: input.operator };
  const originalSession = structuredClone(session), originalPi = structuredClone(pi), other = await billingId("other-bound", order);
  expect(await account.createPurchaseOrder({ order: other, buyer, issuer: facts.issuer, merchant, mode: "test", catalog: facts.catalog, pack: facts.pack, price: facts.price, tax_behavior: "unspecified", amount_minor: 1000, currency: "usd", credit_units: facts.credit_units })).toMatchObject({ ok: true });
  session = { ...session, id: "cs_test_other", metadata: { ...session.metadata, yoke_order: other }, payment_intent: "pi_other" };
  pi = { ...pi, id: "pi_other", metadata: session.metadata };
  expect(await account.recordPurchaseSession({ order: other, session: session.id, payment_intent: pi.id })).toMatchObject({ ok: true });
  await expect(operator.apply({ ...input, order: other, plan })).rejects.toThrow("operator_unavailable");
  session = originalSession; pi = originalPi;
  expect(await operator.apply({ ...input, plan })).toMatchObject({ ok: true });
  expect(await operator.apply({ ...input, plan })).toMatchObject({ ok: true, duplicate: true });
  session = { ...session, id: "cs_test_other", metadata: { ...session.metadata, yoke_order: other }, payment_intent: "pi_other" };
  pi = { ...pi, id: "pi_other", metadata: session.metadata };
  await expect(operator.apply({ ...input, order: other, plan })).rejects.toThrow("operator_unavailable");
});
