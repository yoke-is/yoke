# Buy Yoke credits with Stripe

Date: 2026-12-29. Design only; no checkout, deployment, Stripe configuration or
money movement is performed by this document. Initial implementation is test-mode
only. Live payments remain off until DROdio explicitly authorizes them.

## Outcome and settled decisions

A signed-in person buys a one-off pack in Stripe's browser checkout. Once Stripe
confirms payment, their own Yoke credit account receives the pack exactly once,
even if they close the browser or a response is lost. Settings shows the updated
balance without turning AI Enabled on if the person left it off.

The request is `msg-01MAMTKRG342J6PH9SPS0EZ2HK`. The 2026-12-29 Reading on the
design task records DROdio's test setup (`msg-01MB0AGSDZJDW83PCMC7WAN3N6`) and
settles the earlier questions:

| Decision | Answer |
| --- | --- |
| Packs | 1,000 credits for USD 10; 2,500 for USD 25; 5,000 for USD 50 |
| Checkout | Stripe-hosted page in the person's browser; one payment, no subscription |
| Payer and recipient | Signed-in buyer; credits belong to that person across their devices, not a project, organization or agent |
| Merchant | DROdio's existing Stripe account; no Connect or payout system |
| Tax | Stripe Tax enabled on each session; preserve the existing configured Price tax behavior |
| Refund initiation | Merchant uses Stripe's dashboard; Yoke has no refund or card-management UI |
| Expiry | Purchased credits never expire |
| Release | Test mode first; separate explicit DROdio yes before live payments |

This supersedes the task's original instruction to ask the same questions round by
round: its latest Reading already answers them. It does not change feature prices,
the sign-up grant, free sharing, cash redemption, gifting or account transfers.

## What exists and what is missing

Source baseline: main `bebd2df786282e86a50d8e2b78fd29142b364752`.

- `relay/src/credits.ts:10` defines 1,000,000 units per credit and the 100-credit
  sign-up grant. Its SQLite journal has unique operation IDs and a nonnegative
  balance (`:60`). `debit` (`:608`) is atomic and retry-safe; there is no purchase
  grant or Stripe route. Extend this ledger, not a second balance database.
- `relay/src/creditAccount.ts:72` opens the account for a verified Clerk subject;
  the same person's devices share it. Preserve its sign-up and mailbox rules.
- `relay/src/index.ts:243` routes the authenticated balance read. The production
  routing already reserves `/api/credits*` (`relay/wrangler.toml:183`). New
  browser-return and webhook paths must be routed explicitly too.
- `src/aiSettings.ts:27` is the existing Settings Credits section, with balance,
  Refresh balance and AI Enabled. `src-tauri/src/ai.rs:67` reads the server balance
  with the app's OAuth token. Neither buys credits. This design adds controls
  there rather than inventing a separate screen.
- Stripe setup is reported complete in the setup task: one test product and
  three one-time Prices with credit metadata; a restricted test key in the Yoke
  1Password vault; Tax on with the reported SaaS business-use code. No webhook
  was created. Price IDs, effective tax behavior and actual key permissions
  still need verification during test setup; no secret was read for this design.

536 open PRs were inventoried before design; none changes this new file or adds a
Stripe purchase path. Read related PRs: #2666 changes Memory to credits-only,
#3272 explains verified-email refusals, #978 changes the default relay, #2576 is
project ownership transfer, #3630 matches sessions to commits, and #3628 preserves
who may settle an agent's ask. None replaces this work. Reuse #3272's error when
it lands, keep purchases on the app's actual relay and issuer, and leave Memory,
project ownership and question resolution to their existing work.

## Test-only execution decision (2027-01-02)

The test-mode server proceeds without Charge reads. Grants are idempotent per
PaymentIntent; signed `charge.refunded` and `charge.dispute.created` payloads
revoke or hold the purchase. Known limit: a refund or dispute before the first
grant is caught only when its own event arrives. Charge read access remains a
live-mode prerequisite. The test Prices keep Stripe’s `unspecified` tax behavior
as a known test-only limitation; Automatic Tax stays on. This supersedes the
current-Charge-read and tax-default setup requirements below for test mode only.
The task’s recorded operator decision authorizes this boundary. No live mode or
deployment is enabled by it.

## Purchase flow and client contract

All new routes below are proposed contracts, not existing endpoints. Account
routes require the desktop's Clerk OAuth bearer token verified by `verifyToken`;
never infer a buyer from browser email, Stripe customer email, an organization
claim or a client-supplied user ID. Use only the configured issuer/relay pair.
Responses are no-store. A buyer cannot read another buyer's order, even knowing
its ID. No project membership is required to buy personal credits.

`GET /api/credits/packs` advertises availability and a server-owned allowlist. An
example complete enabled response (the tax behavior here is illustrative):

```json
{"mode":"test","available":true,"packs":[{"id":"credits_1000","credits":1000,"currency":"usd","amount_minor":1000,"tax_behavior":"exclusive"},{"id":"credits_2500","credits":2500,"currency":"usd","amount_minor":2500,"tax_behavior":"exclusive"},{"id":"credits_5000","credits":5000,"currency":"usd","amount_minor":5000,"tax_behavior":"exclusive"}],"reason":null}
```

Disabled/self-hosted response has the same fields:

```json
{"mode":"off","available":false,"packs":[],"reason":"purchases_unavailable"}
```

`POST /api/credits/checkout` takes only a pack and a random ULID attempt ID:

```json
{"pack":"credits_1000","attempt":"01ARZ3NDEKTSV4RRFFQ69G5FAV"}
```

It returns the server order ID and a Stripe-hosted checkout URL:

```json
{"order":"01ARZ3NDEKTSV4RRFFQ69G5FAV","mode":"test","checkout_url":"https://checkout.stripe.com/c/pay/example"}
```

The server binds the attempt to this buyer, mode, pack, immutable catalog version
and Stripe account before calling Stripe. Repeating the same request resumes the
same attempt/session, including after a lost HTTP response. Conflicting reuse is
409. A new explicit purchase gets a new attempt. Disable double presses; do not
silently create a new session when an old response is uncertain.

Use Stripe Checkout `mode=payment`, quantity one and the allowlisted existing
Price ID, `automatic_tax[enabled]=true`, billing address collection, no adjustable
quantity, promotion codes or client-provided amount. Initially accept cards only;
wallets using that card method are fine. No stored-card/off-session charging.
Stripe's idempotency key derives from buyer, environment and attempt. Persist the
order before the request, and the returned session before responding. After
Stripe's idempotency retention window, an unresolved attempt goes to support
reconciliation rather than a blind second create. Never accept an arbitrary return
URL. Success/cancel URLs are fixed HTTPS routes on this relay; browser return does
not grant credits. The server writes the verified buyer's Clerk user ID and order
reference into both Session and PaymentIntent metadata; Stripe receives that user
ID. Metadata example: `{"yoke_buyer":"user_example","yoke_order":"01ARZ3NDEKTSV4RRFFQ69G5FAV"}`.
A signed webhook uses the pair only to locate the buyer's ledger and stored order,
never as payment or grant authority; all stored-order checks still apply.

`GET /api/credits/orders/{order}` returns the requesting buyer's measured state:

```json
{"order":"01ARZ3NDEKTSV4RRFFQ69G5FAV","mode":"test","pack":"credits_1000","credits":1000,"state":"credited","credited_units":1000000000,"reversed_units":0,"problem":null}
```

States: `creating`, `checkout`, `pending`, `credited`, `expired`, `refunded`,
`review`. `credited_units`/`reversed_units` describe committed journal entries;
zero while uncommitted. `problem` is null or one of `payment_pending`,
`confirmation_unavailable`, `payment_failed`, `refund_pending`, `billing_hold`,
`account_closed`, `order_expired`; never Stripe's raw response. Return 404 for
unknown/other-buyer orders. A cancelled browser visit leaves the session resumable; only Stripe-confirmed expiry is `expired`. Returning
from an older checkout cannot overwrite a newer one in the window.

Errors use the existing `{"error":"code"}` shape: malformed input 400,
unauthenticated 401, unsupported pack 400, `operation_conflict` 409,
`verified_email_required` 409 when that account rule applies, rate-limited 429,
unavailable 503.
Check configuration and account eligibility before opening checkout. Unknown or
failed eligibility checks do not start a payment. Limit creation per buyer and
bound all bodies and upstream waits. No arbitrary Stripe proxy is exposed.

## Exactly-once fulfillment and records

Use the existing per-person CreditAccount Durable Object as the owner of purchase
records and journal changes. Keep only order/session/PaymentIntent/refund IDs,
mode and merchant namespace, catalog snapshot, amount/currency, credited and
reversed units, status, timestamps and minimal bounded failure codes. No card
number, address, email, full Stripe event or checkout URL in the credit journal,
chat, agent tickets or analytics. Stripe keeps the payment details and receipts.
Orders are queried by the authenticated account. The signed event's buyer ID
selects the existing CreditAccount by Clerk user ID, and its order reference
selects the record within it. This lookup does not initialize/reopen an account;
unknown, closed or mismatched orders receive no grant. Refund/dispute events use
the same pair from their retrieved PaymentIntent, followed by the same checks.

New internal ledger operation `applyPurchase` accepts verified server facts only:

```json
{"order":"01ARZ3NDEKTSV4RRFFQ69G5FAV","session":"cs_test_example","payment_intent":"pi_example","mode":"test","catalog":"packs_v1","pack":"credits_1000","amount_minor":1000,"currency":"usd","credit_units":1000000000}
```

An example successful result is deliberately independent of a later balance read:

```json
{"ok":true,"operation":"purchase:test:cs_test_example","credited_units":1000000000,"duplicate":false}
```

Retry returns the same operation and units with `duplicate:true`; conflicting
facts return `{"ok":false,"error":"operation_conflict"}`. In one SQLite
transaction, verify the stored order, validate safe-integer arithmetic, append
`feature=purchase`, and mark the order credited. Namespace keys by Stripe account
and mode as well as session (the short example above assumes the configured single
merchant). Never use Stripe event ID alone as a purchase ID: different events can
refer to the same payment. Purchase credits are independent of sign-up eligibility;
opening checkout first resolves the normal account initialization.
The literal order-creation, reversal, hold and audited resolution contracts are
defined in [the internal purchase ledger contract](../../../relay/purchase-ledger.md),
which lands before their server consumer.

`POST /api/stripe/webhook` authenticates the unmodified bounded body with Stripe's
official SDK and the endpoint signing secret, including timestamp tolerance.
This deliberately public route accepts no Clerk token as an alternative proof.
Only the configured merchant/mode and pinned API version are supported. Reject
bad signatures; safely acknowledge unrelated valid events without saving their
payloads. For `checkout.session.completed` and
`checkout.session.async_payment_succeeded`, retrieve the current Session with its
line item and PaymentIntent. Require paid status, payment mode, expected merchant,
mode, currency, Price, quantity, fixed subtotal, automatic-tax completion, and
agreement with the durable order's buyer/catalog. No grant for `unpaid` or
`no_payment_required`. Taxes do not buy extra credits. Async failure/expiry updates
a noncredited order only; it never undoes a paid result from a later current read.

For supported events, commit handling (including any journal change or duplicate
receipt) before 2xx; if it cannot commit, return retryable 5xx so Stripe resends.
Do not queue purchase retries on CreditAccount's alarm: Memory owns it. The
operator tool reconciles unresolved payments after Stripe's finite retry window.
Lost responses, concurrent deliveries, eviction and delivery in a different
order must converge to one grant. Stripe event ordering is not an authority.
When recovering a paid session, reconcile current refund/dispute state too: a
refund delivered before its completion must not be followed by spendable credits.
No event causes a new card charge.

## Refunds, disputes and account deletion

Dashboard refunds move money; webhook reconciliation updates credits. Initially
automate full, succeeded refunds only. Mark pending refunds as pending without
claiming a completed reversal; failed/cancelled refunds restore no credits unless
a prior hold/reversal actually happened. Handle `refund.created`, `refund.updated`
and `refund.failed`, plus `charge.dispute.created`, `charge.dispute.updated` and
`charge.dispute.closed`, retrieving current Stripe facts. A full successful refund
revokes that purchase's units once in a journal transaction. Never edit or remove
the original purchase entry.

A partial refund, dispute, or full refund whose units have already been spent
requires billing review. Place a durable metered-spending hold before further
Memory, speech or preview charges; preserve saved content, account sign-in and free
project use. Refuse those charges with `billing_hold`, never `insufficient_credits`:
preview renewal must retry and leave the existing site up. The balance read adds
`problem:"billing_hold"` (null/absent normally); Settings reports the hold and AI
inactive without changing AI Enabled. Close and reconcile existing Memory/speech
reservations through their existing protocols before deciding what remains. Do not
set a negative balance, silently forgive an inconsistency, collect debt, offset future purchases or choose a partial-refund
formula. These money policies are not settled by “refunds from the dashboard.”

The same server chunk must include a restricted operator reconciliation tool and
its audit record: it reads current Stripe and journal facts, previews any explicit
credit adjustment, applies it once with an immutable operator resolution ID, and
clears the hold only once those facts reconcile. It has no public HTTP grant or
hold-clear endpoint. A retry cannot double-adjust. A failed/pending dispute or
refund can be re-read and its temporary hold cleared without inventing a credit.
A support case never waits for a future implementation to regain account use.
Until DROdio settles spent/partial-refund policy, such test cases are resolved only
in isolated test accounts; live release must record the operational policy and who
can run the tool. The design makes no new promise about refund eligibility.

A payment completed while account deletion is in flight cannot recreate that
account. Mark the credit account closed before the deletion sweep, block creation,
expire unpaid sessions where possible and route late paid events to billing review
for dashboard refund. Keep a minimal financial/deduplication tombstone so replay
cannot regrant or transfer money to a new subject with the same email. Publish the
financial record retention rule before live enablement; account deletion never
claims to erase Stripe's records. Use the same close marker on every entry point,
including recovery and operator tooling.

## Settings and browser behavior

Extend existing Settings → Credits on the Mac. Show the authenticated buyer,
balance, three pack choices and “Continue to Stripe”; the amount and tax wording
come from the verified catalog. Explain credits never expire and belong to the
buyer. Show a prominent test-mode notice: no real payment. Hide/disable purchase
when the server is off or unsupported; an older server's 404 does not look like an
empty catalog or a temporary payment. Self-hosted servers do not sell Yoke packs.

A click may sign in, but completing sign-in only returns to pack selection; it
never resumes an old spending click. Guard every awaited continuation by the
current account, window lifetime and purchase attempt. An account switch clears
order state; A's result cannot show in B's window or open A's checkout for B. Only
open an HTTPS Stripe Checkout origin returned by the trusted relay, never an
unvalidated external URL. Closing the panel before checkout returns prevents a
late browser launch. A checkout already opened can still finish on Stripe;
closing Yoke is not a refund or cancellation.

The fixed browser return page belongs to the same Worker chunk as checkout. It
contains no private order details without sign-in and no balance mutation. It says
“Return to Yoke to check your credits,” never “credits added” based on a query
parameter. No new Clerk browser credential contract or custom URL scheme is needed.
Settings polls the buyer's order for a bounded period and reuses Refresh balance
and foreground refresh thereafter. Pending is “Payment is still being confirmed”;
timeout is “We could not confirm it yet. Check your balance before buying again.”
Only a committed receipt produces “1,000 credits added.” Spending remains governed
by AI Enabled. Buying, refunding and viewing credits never turn it on.

Global Stop blocks starting a new checkout in Yoke and suppresses late browser
launches. Stripe may finish a checkout already opened. Webhook accounting must
still settle that payment while the Mac is stopped/offline; Resume refreshes the
balance but does not repeat the purchase. Dashboard refunds remain the way back
from a completed purchase; no automatic refund or fake Undo is offered.

## Configuration, rollout and limits

Default `purchases=off`. The test catalog pins the three actual test Price IDs to
the stated packs; never derive awarded units from mutable Stripe metadata alone.
Resolve the restricted key via its existing 1Password reference through yoke-op,
without printing it. Keys/signing secrets are Worker secrets, not app config or
source. Verify least privilege for Session creation/read, Price/Product read,
PaymentIntent/charge/refund/dispute read and webhook setup; lack of a permission
is reported explicitly, never fixed by replacing it with an unrestricted key.
The existing restricted key's five permissions have not been inspected here.

Test purchases must use an isolated test relay/Clerk pair and credit namespace,
not the live spendable ledger: test credits must never buy real Memory, speech or
previews. Capability checks enforce the configured relay/issuer pair. Do not enable
test checkout on a production balance, even when Stripe's key is a test key. Keep
live keys, Price IDs and webhook endpoint/signing secret separate. No automatic
fallback from test to live, or from the app's relay to another relay.

Before enabling test checkout, verify each existing Price's amount, currency,
credits and effective tax behavior against the setup record. Match that behavior
in pack copy (tax included versus tax added at checkout); if it is unspecified
and has no effective default, stop setup for that missing money decision rather
than choose silently. `automatic_tax` is mandatory. Tax registration and the
reported product classification need merchant verification before live use; this
design does not assert that enabling Stripe Tax completes legal obligations.

The kill switch prevents new sessions and new browser launches, while webhook
settlement and reconciliation for existing paid sessions remain available. Rollback
keeps the ledger, deduplication keys and webhook handler; it cannot uncharge a
card. Refuse live-mode events/config while test-only. A later reviewed release
may add a separately configured live mode only after the explicit live approval,
acceptance evidence, refund policy and record-retention/operator checks.

## Chunks

Build in this order; create blocking tracker edges matching these dependencies.
No runtime change is part of this design PR.

| Chunk | Task | Prerequisites |
| --- | --- | --- |
| 1 | yoke-5olbs.3 | This design task, yoke-5olbs.1 |
| 2 | yoke-5olbs.4 | 1 and completed setup yoke-5olbs.2 |
| 3 | yoke-5olbs.5 | 2 |
| 4 | yoke-5olbs.6 | 2 and 3 |
| 5 | yoke-5olbs.7 | 4 and explicit live approval |

1. **Purchase records and atomic ledger operations.** Extend CreditAccount with
   immutable order facts, purchase grant/full reversal, holds and idempotent
   operator resolution. Provide the internal result contract above. Cover restart,
   conflicting replay, concurrent debit, active reservations and deletion closure.
   This first slice has no enabled checkout and exposes no public credit writes;
   existing balances and usage remain usable. Done when storage tests prove one
   grant/reversal and all holds have a tested resolution in the same slice.
2. **Complete test-only server checkout.** Depends on 1 and the completed Stripe
   setup task. Add catalog/create/status routes, fixed browser returns, signed
   webhook handling, durable recovery, operator tool and off/test capability gates.
   Verify the test Prices, permissions and tax configuration; create the test
   webhook only through authorized secret tooling. Done when an authenticated test
   harness can complete a real test-card checkout, close the browser before return,
   and still observe one credit grant, plus refund/replay/recovery evidence. Keep
   production and unconfigured servers off. There is no unfinished customer-facing
   checkout or hold without its recovery path between this and the app chunk.
3. **Buy from Mac Settings.** Depends on 2's full contract. Extend aiSettings and
   native relay commands, with synthetic mock support. Add the purchase disclosure
   under AGENTS.md's “What leaves the Mac,” including Stripe receiving the buyer ID.
   Done when the signed-in test buyer chooses each pack in Settings, opens Stripe, and sees only server-confirmed
   credit state; AI preference, account-switch, sign-in, Stop and pending/error
   behavior pass. Browser checks at wide/narrow sizes and synthetic screenshots
   cover disabled, test, pending, credited and review states. Existing server/app
   versions must fail as unsupported, without a payment attempt.
4. **Test-mode acceptance and operating notes.** Depends on 2 and 3. Exercise the
   real app, isolated relay and Stripe test webhook for all packs, declined card,
   tax, abandoned checkout, duplicate/delayed/out-of-order events, restart, lost
   responses, full/partial refund, dispute, insufficient balance and deletion.
   Confirm test units cannot fund live services. Record exact reviewed head,
   journal evidence, CI/checks and rollback/reconciliation instructions without
   secrets. Done when those observations are documented and no live setting moved.
5. **Live go/no-go and enablement.** Depends on 4 and a recorded DROdio yes. Settle
   unresolved refund/retention policies, verify merchant tax setup, separate live
   credentials/catalog/webhook and support access. Only this chunk may enable live
   payment after reviewed code and a documented rollback. Test transactions do not
   count as authorization. If approval is absent, this chunk remains blocked;
   earlier test-mode chunks can finish independently.

## Validation and sources

Tests follow the real caller's credential and durable storage, not an email match
or a dev-mock balance. Include forged amount/Price/user/metadata, invalid signature,
wrong merchant/mode/issuer, duplicate events with different IDs, refund-before-grant,
failed API reads, safe-integer limits and each crash boundary. For the app, hold
awaits open against close, account switch, second click, Stop, refresh and sign-in
completion, for both success and failure. Assert no late launch or false receipt.
The test-mode acceptance chunk supplies real provider evidence; passing fixtures
alone does not claim that Stripe integration works.

Official Stripe documentation read 2026-12-29 (contracts must be checked again
against the API/SDK version chosen during implementation):

- [Checkout fulfillment](https://docs.stripe.com/checkout/fulfillment?ui=full-page):
  server-confirmed payment and idempotent fulfillment even without a landing visit.
- [Webhooks](https://docs.stripe.com/webhooks): raw-body signature verification,
  repeated deliveries and unordered events.
- [Tax with hosted Checkout](https://docs.stripe.com/tax/checkout/page) and
  [Price tax behavior](https://docs.stripe.com/tax/products-prices-tax-codes-tax-behavior):
  automatic tax, registrations and existing inclusive/exclusive behavior.
- [Refund events](https://docs.stripe.com/refunds#refund-events): refunds have
  separate pending, succeeded and failed outcomes; dashboard actions require
  webhook reconciliation rather than assuming money returned at creation.
