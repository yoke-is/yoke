import Stripe from "stripe";
import { verifyToken, type ClerkEnv } from "./clerk";
import { creditAccount, noVerifiedEmail, StartLimited } from "./creditAccount";
import type { CreditAccount, CreditEnv } from "./credits";
import { jsonWithin, textWithin } from "./body";

export const STRIPE_VERSION = "2026-12-16.endive";
export const PACKS = [
  { id: "credits_1000", credits: 1000, amount_minor: 1000, price: "price_1UruXWKBCAnWXTBGaTEtcFib" },
  { id: "credits_2500", credits: 2500, amount_minor: 2500, price: "price_1UruXWKBCAnWXTBGwIkG0DLa" },
  { id: "credits_5000", credits: 5000, amount_minor: 5000, price: "price_1UruXWKBCAnWXTBGlEG4jwrQ" },
] as const;
const CATALOG = "stripe_test_v1", ULID = /^[0-7][0-9A-HJKMNP-TV-Z]{25}$/;
export interface StripeCreditEnv extends CreditEnv, ClerkEnv {
  STRIPE_TEST_KEY?: string;
  STRIPE_WEBHOOK_SECRET?: string;
  STRIPE_TEST_ORIGIN?: string;
  STRIPE_TEST_ISSUER?: string;
  STRIPE_TEST_MERCHANT?: string;
  /** Must be a separate binding, never the paid-service ledger. */
  STRIPE_TEST_CREDITS?: DurableObjectNamespace<CreditAccount>;
  ROOMS_RL?: { limit(options: { key: string }): Promise<{ success: boolean }> };
}
type Config = { origin: string; issuer: string; merchant: string; client: Stripe };
type Ledger = ReturnType<DurableObjectNamespace<CreditAccount>["get"]>;
type Order = NonNullable<Awaited<ReturnType<Ledger["purchaseOrder"]>>>;
class BillingError extends Error {
  constructor(readonly code: string, readonly status = 503) { super(code); }
}
const reply = (data: unknown, status = 200) => Response.json(data, { status, headers: { "cache-control": "no-store" } });
const ref = (v: string | { id: string } | null | undefined): string | undefined => typeof v === "string" ? v : v?.id;
function fail(code = "confirmation_unavailable", status = 503): never { throw new BillingError(code, status); }
function check<T extends { ok: boolean; error?: string }>(result: T): T {
  if (!result.ok) fail(result.error, result.error === "operation_conflict" ? 409 : 503);
  return result;
}

/** No production defaults or shared paid ledger can enable test purchases. */
function config(env: StripeCreditEnv): Config | null {
  const origin = env.STRIPE_TEST_ORIGIN, issuer = env.STRIPE_TEST_ISSUER, merchant = env.STRIPE_TEST_MERCHANT;
  if (!origin || !issuer || !merchant || !/^acct_[A-Za-z0-9]+$/.test(merchant)
    || !env.STRIPE_TEST_KEY?.startsWith("rk_test_") || !env.STRIPE_WEBHOOK_SECRET?.startsWith("whsec_")
    || !env.STRIPE_TEST_CREDITS || env.CLERK_ISSUER !== issuer || env.CLERK_ALT_ISSUER) return null;
  try {
    const u = new URL(origin), i = new URL(issuer);
    if (u.origin !== origin || i.origin !== issuer || i.protocol !== "https:"
      || u.protocol !== "https:" && !(u.protocol === "http:" && ["localhost", "127.0.0.1"].includes(u.hostname))
      || ["yoke.is", "relay-staging.yoke.is"].includes(u.hostname)) return null;
  } catch { return null; }
  return { origin, issuer, merchant, client: new Stripe(env.STRIPE_TEST_KEY, {
    apiVersion: STRIPE_VERSION, httpClient: Stripe.createFetchHttpClient(), timeout: 8_000, maxNetworkRetries: 0,
  }) };
}
function ledger(env: StripeCreditEnv, c: Config, buyer: string): Ledger {
  return env.STRIPE_TEST_CREDITS!.get(env.STRIPE_TEST_CREDITS!.idFromName(`${c.issuer}|${c.merchant}|test|${buyer}`));
}
async function eligible(env: StripeCreditEnv, c: Config, token: { user: string; issuer: string }) {
  const isolated = { ...env, CREDITS: {
    idFromName: (name: string) => env.STRIPE_TEST_CREDITS!.idFromName(`${c.issuer}|${c.merchant}|test|${name}`),
    get: (id: DurableObjectId) => env.STRIPE_TEST_CREDITS!.get(id),
  } } as unknown as CreditEnv;
  return creditAccount(isolated, token);
}

/** Stable order/hold/resolution identities survive lost responses without storing raw payloads. */
export async function billingId(...parts: string[]): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify(parts))));
  let value = 0n;
  for (const byte of bytes.slice(0, 16)) value = (value << 8n) | BigInt(byte);
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  let out = "";
  for (let i = 0; i < 26; i++) { out = alphabet[Number(value & 31n)] + out; value >>= 5n; }
  return out;
}
async function catalog(c: Config) {
  for (const pack of PACKS) {
    const p = await c.client.prices.retrieve(pack.price);
    if (p.livemode || !p.active || p.type !== "one_time" || p.currency !== "usd" || p.unit_amount !== pack.amount_minor
      || p.tax_behavior !== "unspecified" || p.metadata.credits !== String(pack.credits) || ref(p.product) !== "prod_Vthxe46FvBZSjt") fail("purchases_unavailable");
  }
}
function namespace(order: Order, c: Config, buyer: string) {
  if (order.closed) fail("account_closed", 409);
  if (order.buyer !== buyer || order.issuer !== c.issuer || order.merchant !== c.merchant || order.mode !== "test" || order.catalog !== CATALOG) fail("operation_conflict", 409);
}
async function sessionFor(c: Config, pi: Stripe.PaymentIntent): Promise<Stripe.Checkout.Session> {
  const sessions = await c.client.checkout.sessions.list({ payment_intent: pi.id, limit: 2 });
  if (sessions.data.length !== 1 || sessions.has_more) fail();
  return sessions.data[0];
}
async function verified(c: Config, account: Ledger, buyer: string, session: Stripe.Checkout.Session) {
  const orderId = session.metadata?.yoke_order;
  if (!orderId || !ULID.test(orderId) || session.metadata?.yoke_buyer !== buyer || session.livemode || session.mode !== "payment") fail("operation_conflict", 409);
  const order = await account.purchaseOrder(orderId);
  if (!order) fail("unknown_order", 409);
  namespace(order, c, buyer);
  const pack = PACKS.find(p => p.id === order.pack);
  const intent = ref(session.payment_intent);
  if (!pack || order.price !== pack.price || order.credit_units !== pack.credits * 1_000_000 || order.amount_minor !== pack.amount_minor || !intent) fail("operation_conflict", 409);
  const [pi, lines] = await Promise.all([c.client.paymentIntents.retrieve(intent), c.client.checkout.sessions.listLineItems(session.id, { limit: 2 })]);
  if (pi.livemode || pi.metadata.yoke_buyer !== buyer || pi.metadata.yoke_order !== orderId || pi.currency !== "usd"
    || session.currency !== "usd" || session.amount_subtotal !== pack.amount_minor || session.total_details?.amount_discount !== 0
    || !session.automatic_tax.enabled || lines.has_more || lines.data.length !== 1 || lines.data[0].quantity !== 1
    || lines.data[0].price?.id !== pack.price || session.amount_total !== pi.amount || pi.amount < pack.amount_minor
    || order.session && order.session !== session.id || order.payment_intent && order.payment_intent !== pi.id) fail("operation_conflict", 409);
  check(await account.recordPurchaseSession({ order: orderId, session: session.id, payment_intent: pi.id }));
  return { order, pi };
}
async function grant(c: Config, account: Ledger, buyer: string, session: Stripe.Checkout.Session) {
  const { order, pi } = await verified(c, account, buyer, session);
  if (session.payment_status !== "paid" || pi.status !== "succeeded" || pi.amount_received !== pi.amount || session.automatic_tax.status !== "complete") return;
  const result = await account.applyPurchase({ order: order.order, session: session.id, payment_intent: pi.id, mode: "test", catalog: order.catalog,
    pack: order.pack, amount_minor: order.amount_minor, currency: "usd", credit_units: order.credit_units });
  // A loss delivered first has already revoked this payment. Success cannot reopen it.
  if (!result.ok && result.error === "order_refunded") return;
  check(result);
}

/** Close the isolated ledger before deletion proceeds, even with creation switched off. */
export async function closeStripeTestAccount(env: StripeCreditEnv, person: { user: string; issuer: string }): Promise<void> {
  if (!env.STRIPE_TEST_CREDITS) return;
  const issuer = env.STRIPE_TEST_ISSUER, merchant = env.STRIPE_TEST_MERCHANT;
  if (!issuer || !merchant || person.issuer !== issuer) throw new BillingError("purchases_unavailable");
  const id = env.STRIPE_TEST_CREDITS.idFromName(`${issuer}|${merchant}|test|${person.user}`);
  await env.STRIPE_TEST_CREDITS.get(id).closeCreditAccount();
}

/** Only authenticated app calls create orders; browser returns never mutate the ledger. */
export async function stripeCredits(request: Request, env: StripeCreditEnv): Promise<Response> {
  try {
    const url = new URL(request.url), c = config(env);
    if (!["/api/credits", "/api/stripe/webhook", "/api/credits/return", "/api/credits/packs", "/api/credits/checkout"].includes(url.pathname)
      && !/^\/api\/credits\/orders\/[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(url.pathname)) return reply({ error: "not_found" }, 404);
    if (!c || url.origin !== c.origin) return reply({ mode: "off", available: false, packs: [], reason: "purchases_unavailable" }, 503);
    if (url.pathname === "/api/stripe/webhook") return await webhook(request, env, c);
    if (url.pathname === "/api/credits/return") {
      if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405);
      return new Response("<!doctype html><html lang=\"en\"><meta charset=\"utf-8\"><meta name=\"viewport\" content=\"width=device-width\"><title>Yoke test checkout</title><body><main><h1>Return to Yoke</h1><p>This was a test checkout. Yoke confirms credits with Stripe, even if you close this page.</p><p>You can close this tab.</p></main></body></html>", {
        headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'", "referrer-policy": "no-referrer" },
      });
    }
    const token = await verifyToken(request.headers.get("authorization")?.match(/^Bearer (.+)$/)?.[1], env);
    if (!token || token.issuer !== c.issuer) return reply({ error: "unauthorized" }, 401);
    if (url.pathname === "/api/credits") {
      if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405);
      return reply(await (await eligible(env, c, token)).account());
    }
    if (url.pathname === "/api/credits/packs") {
      if (request.method !== "GET") return reply({ error: "method_not_allowed" }, 405);
      if (env.CREDIT_PURCHASES_MODE !== "test") return reply({ mode: "off", available: false, packs: [], reason: "purchases_unavailable" });
      await catalog(c);
      return reply({ mode: "test", available: true, packs: PACKS.map(p => ({ id: p.id, credits: p.credits, amount_minor: p.amount_minor, currency: "usd", tax_behavior: "unspecified" })), reason: null });
    }
    const account = ledger(env, c, token.user);
    if (url.pathname === "/api/credits/checkout") {
      if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405);
      if (env.CREDIT_PURCHASES_MODE !== "test" || !env.ROOMS_RL) fail("purchases_unavailable");
      const read = await jsonWithin<{ pack?: string; attempt?: string }>(request);
      if (read instanceof Response) return read;
      const b = read.body, pack = PACKS.find(p => p.id === b?.pack);
      if (!b || Object.keys(b).some(k => !["pack", "attempt"].includes(k)) || !pack || typeof b.attempt !== "string" || !ULID.test(b.attempt)) return reply({ error: "invalid_purchase" }, 400);
      if (!(await env.ROOMS_RL.limit({ key: `stripe-checkout:${c.issuer}:${token.user}` })).success) return reply({ error: "rate_limited" }, 429);
      await catalog(c);
      // Normal eligibility checks, but only in the dedicated, namespaced test ledger.
      await eligible(env, c, token);
      const orderId = await billingId(c.issuer, c.merchant, token.user, b.attempt);
      check(await account.createPurchaseOrder({ order: orderId, buyer: token.user, issuer: c.issuer, merchant: c.merchant, mode: "test", catalog: CATALOG,
        pack: pack.id, price: pack.price, tax_behavior: "unspecified", amount_minor: pack.amount_minor, currency: "usd", credit_units: pack.credits * 1_000_000 }));
      const order = (await account.purchaseOrder(orderId))!;
      // Stripe retains creation idempotency for at least 24h. Never blindly create again past it.
      if (!order.session && Date.now() - order.created_at > 23 * 60 * 60_000) fail("confirmation_unavailable");
      const metadata = { yoke_buyer: token.user, yoke_order: orderId };
      const session = order.session ? await c.client.checkout.sessions.retrieve(order.session) : await c.client.checkout.sessions.create({
        mode: "payment", allowed_payment_method_types: ["card"], line_items: [{ price: pack.price, quantity: 1 }], automatic_tax: { enabled: true }, billing_address_collection: "required",
        success_url: `${c.origin}/api/credits/return`, cancel_url: `${c.origin}/api/credits/return`, metadata, payment_intent_data: { metadata },
      }, { idempotencyKey: `yoke-test-${orderId}` });
      if (session.livemode || !session.id.startsWith("cs_test_") || session.metadata?.yoke_order !== orderId || session.metadata.yoke_buyer !== token.user
        || !session.url || new URL(session.url).origin !== "https://checkout.stripe.com") fail();
      check(await account.recordPurchaseSession({ order: orderId, session: session.id, ...(ref(session.payment_intent) ? { payment_intent: ref(session.payment_intent)! } : {}) }));
      return reply({ order: orderId, mode: "test", checkout_url: session.url });
    }
    const match = /^\/api\/credits\/orders\/([0-7][0-9A-HJKMNP-TV-Z]{25})$/.exec(url.pathname);
    if (match && request.method === "GET") {
      let order = await account.purchaseOrder(match[1]);
      if (!order || order.buyer !== token.user) return reply({ error: "not_found" }, 404);
      namespace(order, c, token.user);
      const session = order.session ? await c.client.checkout.sessions.retrieve(order.session) : null;
      if (session && ref(session.payment_intent)) await grant(c, account, token.user, session);
      order = (await account.purchaseOrder(match[1]))!;
      const state = order.state === "checkout" && session?.status === "expired" ? "expired"
        : order.state === "checkout" && session?.payment_status !== "paid" ? "pending" : order.state;
      return reply({ order: order.order, mode: "test", pack: order.pack, credits: order.credit_units / 1_000_000, state,
        credited_units: order.credited_units, reversed_units: order.reversed_units, problem: order.holds.length ? "billing_hold" : state === "expired" ? "order_expired" : state === "pending" ? "payment_pending" : null });
    }
    return reply({ error: "not_found" }, 404);
  } catch (error) {
    const known = noVerifiedEmail(error);
    if (known) return known;
    if (error instanceof StartLimited) return reply({ error: "rate_limited" }, 429);
    return reply({ error: error instanceof BillingError ? error.code : "confirmation_unavailable" }, error instanceof BillingError ? error.status : 503);
  }
}

async function webhook(request: Request, env: StripeCreditEnv, c: Config): Promise<Response> {
  if (request.method !== "POST") return reply({ error: "method_not_allowed" }, 405);
  const raw = await textWithin(request, 256 * 1024);
  if (raw instanceof Response) return raw;
  let event: Stripe.Event;
  try {
    event = await c.client.webhooks.constructEventAsync(raw.text ?? "", request.headers.get("stripe-signature") ?? "", env.STRIPE_WEBHOOK_SECRET!, 300, Stripe.createSubtleCryptoProvider());
  } catch { return reply({ error: "invalid_signature" }, 400); }
  if (event.livemode || event.api_version !== STRIPE_VERSION || event.account && event.account !== c.merchant) return reply({ error: "wrong_payment_environment" }, 400);
  const type = event.type;
  if (!["checkout.session.completed", "payment_intent.succeeded", "charge.refunded", "charge.dispute.created"].includes(type)) return reply({ received: true });
  let pi: Stripe.PaymentIntent, session: Stripe.Checkout.Session;
  const obj = event.data.object as Stripe.Checkout.Session | Stripe.PaymentIntent | Stripe.Charge | Stripe.Dispute;
  if (type === "checkout.session.completed") {
    session = await c.client.checkout.sessions.retrieve(obj.id);
    if (!session.metadata?.yoke_buyer || !session.metadata.yoke_order) return reply({ received: true });
    const intent = ref(session.payment_intent);
    if (!intent && session.payment_status !== "paid") return reply({ received: true });
    if (!intent) fail();
    pi = await c.client.paymentIntents.retrieve(intent);
  } else {
    const intent = type === "payment_intent.succeeded" ? obj.id : ref((obj as Stripe.Charge | Stripe.Dispute).payment_intent);
    if (!intent) return reply({ received: true });
    pi = await c.client.paymentIntents.retrieve(intent);
    if (!pi.metadata.yoke_buyer || !pi.metadata.yoke_order) return reply({ received: true });
    session = await sessionFor(c, pi);
  }
  if (pi.livemode) return reply({ error: "wrong_payment_environment" }, 400);
  const buyer = pi.metadata.yoke_buyer;
  if (!buyer || !/^user_[A-Za-z0-9_]{1,100}$/.test(buyer)) return reply({ received: true });
  const account = ledger(env, c, buyer);
  const { order } = await verified(c, account, buyer, session);
  if (type === "checkout.session.completed" || type === "payment_intent.succeeded") {
    await grant(c, account, buyer, session);
  } else {
    const loss = obj as Stripe.Charge | Stripe.Dispute;
    const dispute = type === "charge.dispute.created";
    const amount = dispute ? (loss as Stripe.Dispute).amount : (loss as Stripe.Charge).amount_refunded;
    if (loss.livemode || loss.currency !== "usd" || !Number.isSafeInteger(amount) || amount <= 0 || amount > pi.amount) fail("operation_conflict", 409);
    const hold = await billingId(c.merchant, pi.id, dispute ? "dispute" : `partial_refund:${amount}`);
    if (amount !== pi.amount) await grant(c, account, buyer, session);
    if (dispute || amount !== pi.amount) check(await account.holdPurchase({ order: order.order, hold, reason: dispute ? "dispute" : "partial_refund" }));
    if (amount === pi.amount) {
      const result = await account.reversePurchase({ order: order.order, session: session.id, payment_intent: pi.id, mode: "test", refund: `loss_${pi.id}` });
      // A spent payment stays durably held for the audited operator, never debits a later purchase.
      if (!result.ok && result.error !== "billing_hold") check(result);
    }
  }
  return reply({ received: true });
}
