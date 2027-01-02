import { WorkerEntrypoint } from "cloudflare:workers";
import Stripe from "stripe";
import { STRIPE_VERSION, type StripeCreditEnv } from "./stripeCredits";
import type { PurchaseResolution } from "./purchaseLedger";

export interface StripeOperatorEnv extends StripeCreditEnv {
  /** Operators able to invoke this private service binding, never a public HTTP route. */
  STRIPE_TEST_OPERATORS?: string;
}
type Request = { buyer: string; order: string; operator: string; acknowledge_event_window: true };

/** Only the isolated harness exports this entrypoint. Account-level service-binding access is
 * the authorization boundary; a Clerk bearer token cannot call it through the public relay. */
export class StripeTestOperator extends WorkerEntrypoint<StripeOperatorEnv> {
  async #account(input: Request) {
    const e = this.env;
    if (!input || input.acknowledge_event_window !== true || !/^[a-zA-Z0-9_-]{1,80}$/.test(input.operator)
      || !(e.STRIPE_TEST_OPERATORS ?? "").split(/\s+/).includes(input.operator) || !/^user_[A-Za-z0-9_]{1,100}$/.test(input.buyer)
      || !e.STRIPE_TEST_KEY?.startsWith("rk_test_") || !e.STRIPE_TEST_CREDITS || !e.STRIPE_TEST_ISSUER || !e.STRIPE_TEST_MERCHANT
      || e.CLERK_ISSUER !== e.STRIPE_TEST_ISSUER) throw new Error("operator_unavailable");
    const account = e.STRIPE_TEST_CREDITS.get(e.STRIPE_TEST_CREDITS.idFromName(`${e.STRIPE_TEST_ISSUER}|${e.STRIPE_TEST_MERCHANT}|test|${input.buyer}`));
    const order = await account.purchaseOrder(input.order);
    if (!order || order.closed || order.buyer !== input.buyer || order.issuer !== e.STRIPE_TEST_ISSUER || order.merchant !== e.STRIPE_TEST_MERCHANT || order.mode !== "test"
      || !order.session || !order.payment_intent) throw new Error("operator_unavailable");
    const stripe = new Stripe(e.STRIPE_TEST_KEY, { apiVersion: STRIPE_VERSION, httpClient: Stripe.createFetchHttpClient(), maxNetworkRetries: 0, timeout: 8_000 });
    const [session, pi] = await Promise.all([stripe.checkout.sessions.retrieve(order.session), stripe.paymentIntents.retrieve(order.payment_intent)]);
    if (session.livemode || pi.livemode || session.metadata?.yoke_buyer !== input.buyer || pi.metadata.yoke_buyer !== input.buyer
      || session.metadata.yoke_order !== order.order || pi.metadata.yoke_order !== order.order) throw new Error("operator_unavailable");
    return { account, order, payment: { status: pi.status, checkout_paid: session.payment_status === "paid" } };
  }
  async preview(input: Request & { hold: string; delta_units: number }) {
    const { account, order, payment } = await this.#account(input);
    if (!order.holds.some(h => h.hold === input.hold)) throw new Error("operator_unavailable");
    const preview = await account.previewPurchaseResolution(input.hold, input.delta_units);
    return { preview, payment, ledger: { credited_units: order.credited_units, reversed_units: order.reversed_units, holds: order.holds },
      known_limit: "Refund/dispute state is learned from signed events; no Charge read. An operator must verify the test Dashboard before deciding an adjustment." };
  }
  async apply(input: Request & { plan: PurchaseResolution }) {
    const { account, order } = await this.#account(input);
    const prior = await account.purchaseResolution(input.plan.resolution);
    if (prior ? prior.order !== order.order : !order.holds.some(h => h.hold === input.plan.hold)) throw new Error("operator_unavailable");
    if (input.plan.operator !== input.operator) throw new Error("operator_unavailable");
    return account.resolvePurchase(input.plan);
  }
}
