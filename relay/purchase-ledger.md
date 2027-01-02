# Internal purchase ledger contract

These are CreditAccount RPCs for the trusted billing server, not HTTP endpoints.
There is no Stripe client, public grant route or checkout in this chunk. No new
order can be created unless `CREDIT_PURCHASES_MODE` is exactly `test`; it is absent
from the deployed configuration. Existing test orders can recover with that gate
off. Live mode is refused. None of these calls charge or refund money.

The caller first resolves the authenticated person's normal credit account. An
order never initializes it. The caller must select that existing account from the
verified buyer and issuer and check configured merchant, mode and catalog before
calling. The ledger cannot verify a Stripe event or an authenticated HTTP user.
Only the later server adapter may supply retrieved, verified payment facts.

All amounts are safe integers: credit units are millionths of a credit; minor
amounts are USD cents. Units and minor amounts are positive when creating an order.
The configured catalog fixes price, units and tax behavior, rather than accepting
client values. Examples below use isolated test accounts only.

## Order and payment

`createPurchaseOrder` pins these exact immutable fields:

```json
{"order":"01ARZ3NDEKTSV4RRFFQ69G5FAV","buyer":"user_example","issuer":"https://clerk.example.test","merchant":"acct_example","mode":"test","catalog":"packs_v1","pack":"credits_1000","price":"price_example","tax_behavior":"exclusive","amount_minor":1000,"currency":"usd","credit_units":1000000000}
```

It returns `{"ok":true,"duplicate":false}`. Same facts replay with `duplicate:true`;
a changed field conflicts. Extra fields are refused. No email, address, checkout
URL, payment body, support prose or raw event is accepted.

`recordPurchaseSession` pins the Session and, when available, PaymentIntent:

```json
{"order":"01ARZ3NDEKTSV4RRFFQ69G5FAV","session":"cs_test_example","payment_intent":"pi_example"}
```

`payment_intent` is optional for this call only. Success is `{"ok":true}`. A bind
grants nothing. A reference cannot change or be bound to another order in the same
merchant/mode. `applyPurchase` can bind verified references and grant atomically:

```json
{"order":"01ARZ3NDEKTSV4RRFFQ69G5FAV","session":"cs_test_example","payment_intent":"pi_example","mode":"test","catalog":"packs_v1","pack":"credits_1000","amount_minor":1000,"currency":"usd","credit_units":1000000000}
```

```json
{"ok":true,"operation":"purchase:acct_example:test:cs_test_example","credited_units":1000000000,"duplicate":false}
```

Retry returns that original operation and units with `duplicate:true`, including
after refund. Conflicting facts are refused before any write. Receipt, immutable
order and the existing journal change commit together. Safe-integer headroom
includes outstanding Memory and speech refunds, not only current balance.
New grants return retryable `billing_recovery_pending` while any full refund awaits
its first settlement/shortfall decision; receipt replay remains available.

`purchaseOrder(order)` returns null when unknown, otherwise the immutable fields,
`session` and `payment_intent` (null before binding), `credited_units`,
`reversed_units`, `revision`, `closed`, `state` and active `holds` (up to 100).
State is `creating`, `checkout`, `credited`, `review` or `refunded`. It is a ledger
state, not authoritative current Stripe status. Reads and permanent closure remain
available with the order-creation gate off. Do not expose another buyer's record.

## Full refund and review

Only a verified full, succeeded refund reaches `reversePurchase`:

```json
{"order":"01ARZ3NDEKTSV4RRFFQ69G5FAV","session":"cs_test_example","payment_intent":"pi_example","refund":"re_example","mode":"test"}
```

```json
{"ok":true,"operation":"purchase-refund:acct_example:test:cs_test_example","reversed_units":1000000000,"duplicate":false}
```

The automatic hold is durable before reservations are closed. Recovery must finish
before reversal. A refund before completion writes a zero-unit receipt and prevents
a later grant. A shortfall stays held across retries, including after another
purchase; a retry never offsets the new purchase. The original grant is untouched.
A different refund identity for the same full reversal conflicts: the server must
reconcile current Stripe state before choosing its stable full-refund identity.

`holdPurchase` handles a partial refund, dispute or known spent refund:

```json
{"order":"01ARZ3NDEKTSV4RRFFQ69G5FAV","hold":"01ARZ3NDEKTSV4RRFFQ69G5FAW","reason":"dispute"}
```

Reason is exactly `partial_refund`, `dispute` or `spent_refund`. Success is
`{"ok":true,"hold":"01ARZ3NDEKTSV4RRFFQ69G5FAW","active":true,"duplicate":false}`.
A replay after resolution returns `active:false,duplicate:true` and does not
reinstate that hold. The server must reuse stable hold IDs for retried events and
make a new ID only for a new review episode. Automatic full-refund holds use
`full-refund:<order>` and appear in the same order read.

Held accounts refuse metered debits, new Memory allowances and speech delivery
with `billing_hold`; balance reads include `problem:"billing_hold"`. Paid previews
remain live while their renewal retries. Saved data and free use are untouched.
Memory closes/reconciles through its existing protocol and owns its retry alarm.
Speech settles delivered/withheld audio through its existing protocol or expires;
no purchase alarm is added. `billing_recovery_pending` means the durable hold is
already in place but settlement must be retried. It never means a completed refund.

## Audited operator resolution

There is no public operator route. The later restricted tool must retrieve current
Stripe facts, present them with this ledger, and get an explicit authorized choice.
It calls `previewPurchaseResolution(hold, delta_units)` after recovery. Negative
adjustments debit, positive ones restore previously reversed units, zero clears
only the selected hold. A debit cannot exceed the balance or the order's unreversed
units; a credit cannot exceed its reversed units. No general-purpose grant exists.

A successful preview is:

```json
{"ok":true,"plan":{"hold":"01ARZ3NDEKTSV4RRFFQ69G5FAW","delta_units":-100,"expected_balance_units":1000000000,"expected_revision":3,"acknowledged_unreversed_units":0}}
```

Send that exact plan plus a fresh immutable resolution ID and opaque operator ID to
`resolvePurchase`:

```json
{"hold":"01ARZ3NDEKTSV4RRFFQ69G5FAW","delta_units":-100,"expected_balance_units":1000000000,"expected_revision":3,"acknowledged_unreversed_units":0,"resolution":"01ARZ3NDEKTSV4RRFFQ69G5FAX","operator":"billing_operator_1"}
```

```json
{"ok":true,"operation":"purchase-resolve:acct_example:test:01ARZ3NDEKTSV4RRFFQ69G5FAX","adjusted_units":-100,"balance_units":999999900,"duplicate":false}
```

A changed balance or order revision returns `stale_resolution`, requiring a new
preview. Exact retry returns the immutable receipt, independent of later balance;
changed reuse conflicts. Resolution stores its plan, operator and receipt in the
same transaction as the journal adjustment and hold clear. `purchaseResolution(id)`
returns `{order,facts,receipt}`, or null when absent. `order` is the stored order ID, so operator receipt replays can be checked against the selected order. Clearing one hold leaves all others.
For an automatic full refund, the preview explicitly names any credited units left
unreversed after this adjustment; the operator must acknowledge that exact number.
Resolving it also finalizes the refund receipt so retries cannot debit later funds.
This is a test-only mechanism, not a settled spent/partial-refund policy. Those
policies and operator authorization must be approved before live enablement.

## Closure and failure contract

`closeCreditAccount()` permanently closes the ledger before the account deletion
sweep. It can close an unopened account and never grants a sign-up balance.
`closed()` and `signupState()` report it. Payment, new order, resolution, Memory,
speech and debit entry points refuse `account_closed`; stale identity tokens do
not reopen it. Read-only financial receipts remain for deduplication/review. The
caller must send late paid events to billing review; it must not grant to another
subject with the same email. This chunk does not claim to erase payment records.

Failures use exactly `{"ok":false,"error":"operation_conflict"}` with one of:
`invalid_purchase`, `operation_conflict`, `unknown_order`, `account_unopened`,
`account_closed`, `purchases_unavailable`, `order_refunded`, `billing_hold`,
`billing_recovery_pending`, `billing_unavailable`, `unsafe_balance`,
`stale_resolution`. Storage failure rolls back its transaction and gives the
bounded retryable `billing_unavailable`, never raw storage/payment data. The server
must not acknowledge a grant/reversal as completed on an error. IDs and text are
bounded ASCII tokens; issuer is an HTTPS origin; only test Sessions and USD work.


## Test-only server adapter additions

`tax_behavior` also accepts `unspecified` for the existing pinned test Prices.
`purchaseOrder` includes `created_at` (epoch milliseconds) so an unresolved create
cannot outlive Stripe’s idempotency retention and charge again. New grant operation
IDs use the PaymentIntent; old immutable receipts still replay unchanged.
`reversePurchase.refund` accepts `loss_pi_…` for an aggregate signed-event revocation
identity, shared by a full refund and dispute of that PaymentIntent. It is not a
Stripe Refund ID. The existing atomic ban, reversal, reservation settlement,
shortfall hold and operator receipt semantics are unchanged.
