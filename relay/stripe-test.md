# Isolated Stripe test checkout

This adapter is off on normal and self-hosted relays. No production variable or binding is added. It requires a restricted `rk_test_` key, endpoint signing secret, explicit HTTPS test origin and issuer, configured merchant namespace, and a dedicated `STRIPE_TEST_CREDITS` binding. Test balances never fund the existing paid-service ledger. The local harness uses a different Durable Object class; do not point this binding at a paid account namespace.

Known limit: a refund or dispute before the first grant is caught only when its signed event arrives; live mode requires Charge reads before enablement.

The three pinned test Prices retain `tax_behavior=unspecified`; this is an accepted test-mode limitation, not a choice of inclusive or exclusive tax. Automatic Tax remains mandatory. A changed catalog fails closed. Live payments are unsupported, including with a live key or signed live event.

## Public contract

Authenticated app OAuth tokens pass through the relay’s existing `verifyToken`. The buyer and issuer are never read from JSON. `GET /api/credits/packs`, `POST /api/credits/checkout` (`pack`, ULID `attempt` only), and `GET /api/credits/orders/{order}` implement the design shapes. The order ID derives from issuer, merchant, buyer and attempt; conflicting reuse fails. The immutable order is stored before Stripe is called, a Session before responding. An unresolved order older than 23 hours cannot blindly create another Session after Stripe’s idempotency retention window.

`GET /api/credits/return` is a fixed, no-store, inert browser page. It grants nothing. Browser success query strings are not evidence of payment. A lost browser or HTTP response does not prevent signed settlement or authenticated recovery.

`POST /api/stripe/webhook` verifies the raw bounded body with the official Stripe SDK’s SubtleCrypto provider, timestamp tolerance and pinned API version. It retrieves the current Checkout Session, line item and PaymentIntent and verifies them against the immutable order. Success grants once per PaymentIntent; event IDs and delivery order do not determine credit grants.

Supported signed events: `checkout.session.completed`, `payment_intent.succeeded`, `charge.refunded`, `charge.dispute.created`. A dispute event contains a Dispute, not a Charge; its PaymentIntent reference locates the stored order. No Charge API read occurs. Full refunds and full disputes use a stable `loss_pi_…` aggregate revocation marker shared across both event types, not a fabricated Stripe Refund ID. A full refund or full dispute received first permanently prevents a later grant. A partial paid loss records the verified grant and holds it for operator review. Partial refunds/disputes and spent full refunds remain durably held for explicit audited test-operator resolution; no partial-refund formula, debt or offset of later purchases is invented.

A supported event is acknowledged only after durable work commits. An unavailable ledger/Stripe response returns retryable failure. The creation kill switch does not disable existing settlement. No event starts a new card charge. Records contain IDs, fixed catalog facts and bounded ledger receipts, not card details, email, full events or checkout URLs.

## Local-only harness and operator

`wrangler.stripe-test.toml` has no production routes or paid-service keys. It uses `src/stripeTestWorker.ts`, which exports `StripeTestCreditAccount` and the private `StripeTestOperator` RPC entrypoint. This is separate from the normal deployment entrypoint. There is no public operator HTTP route.

Supply secrets with `yoke-op run`; never print keys or store them in checked-in config. The test origin, issuer, merchant and Clerk public verification configuration must agree. The `CREDIT_PURCHASES_MODE=test` gate enables new checkout only; its removal keeps existing settlement available. Configure the normal Worker rate limiter for test checkout before enabling creation.

Only account-level service-binding operators configured in `STRIPE_TEST_OPERATORS` can use the operator entrypoint. `preview` takes buyer, order, hold, delta_units, operator and `acknowledge_event_window=true`. It returns safe current Session/PaymentIntent status, ledger facts and the exact immutable adjustment preview. The operator checks the Stripe test Dashboard for refund/dispute facts unavailable to this key. `apply` takes that exact plan plus a fresh ULID resolution and the same operator; the ledger atomically records the decision and clears only the selected hold. Reusing a resolution returns the receipt; stale plans are refused. This tool is test-only and defines no live refund policy.

No deploy or live-charge authorization follows from this file. Live enablement needs Charge reads, tax verification, retention and operating policy, and a separate explicit authorization.
